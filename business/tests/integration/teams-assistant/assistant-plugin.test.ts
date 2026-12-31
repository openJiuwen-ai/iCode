// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { uiApiCapabilityComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { packTeamsAssistant } from '../../../domain/teams-assistant/pack.js'
import { checkedCliContributions } from '../../../../framework/shared/plugin-validation/cli-contribution.js'
import { scopedPluginCliInventory, scopedPluginCliValues } from '../../../../framework/shared/plugin-validation/cli-scope.js'
import { taskKernelCliCommand, taskKernelCliContributions } from '../../../domain/team-collaboration/src/client/task-kernel-cli.js'
import { resolveTaskAssistantScope } from '../../../domain/team-collaboration/src/client/assistant-scope.js'
import { taskAssistantSessionScope } from '../../../domain/team-collaboration/src/shared/assistant-scope.js'
import { createHash, randomUUID } from 'node:crypto'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { checkedWorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime'

caseTest('task capability resolves only its fixed authorized native receipt and exposes necessary read dependencies', { category: 'unit', reason: 'The real task scope resolver and production invocation parser run against controlled read-only Owner receipts; tests identity, project/task/node, version and native fences without claiming a real launch or model regression.' }, async () => {
  const businessUrl = 'https://service.example/', serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }, owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  const invocation = checkedWorkInvocationContext({ contractVersion: 1, componentId: 'team-collaboration', scope: { projectId: 'project', taskId: 'task', nodeId: 'node' }, authority: { subject: identity.subject, serviceBindingId }, source: { sessionId: 'native', cwd: '/private/task', owner }, locator: { componentId: 'team-collaboration', requestId: 'original' } })
  const manifest = { contractVersion: 1, packageId: 'original', version: 'fixed', cliCapability: taskAssistantSessionScope(invocation.scope), inlineContext: { version: 'fixed', value: { projectId: 'project', taskId: 'task', nodeId: 'node' } }, materials: [] }
  let receipt: any = { contractVersion: 1, requestId: 'original', authority: { subject: 'alice', serviceBinding: businessUrl, deviceId: 'local' }, start: 'started', context: 'loaded', native: { sessionId: 'native', cwd: '/private/task' }, owner, manifest, manifestSha256: 'a'.repeat(64) }
  const calls: string[] = []
  const call: CallClientPlugin = async (componentId, raw) => {
    const input = raw as any; calls.push(`${componentId}:${input.action}`)
    if (componentId === 'account-access' && input.action === 'request-identity') return identity
    if (componentId === 'account-access' && input.action === 'invoke-bound' && input.input.action === 'task.continuation.get') return { plan: { manifest } }
    if (componentId === 'agent-management' && input.action === 'context.get') return receipt
    throw new Error('Scope lookup attempted an undeclared action')
  }
  const config = { businessUrl, device: { nodeId: 'local', bind: async () => { throw new Error('Scope lookup cannot bind a device') } } }
  const resolved = await resolveTaskAssistantScope({ invocation }, call, config)
  assert.equal(resolved.revision, receipt.manifestSha256)
  assert.deepEqual(resolved.commands.find(command => command.commandId === 'task-configuration-read')!.actions, ['task.configuration.effective', 'task.configuration.application.get'])
  assert.deepEqual(resolved.commands.find(command => command.commandId === 'task-configuration-write')!.actions, ['task.configuration.project.adopt'])
  assert.ok(resolved.commands.some(command => command.componentId === 'project-management' && command.commandId === 'project-members-search'))
  assert.ok(resolved.commands.some(command => command.componentId === 'project-management' && command.commandId === 'project-update'))
  assert.ok(resolved.commands.some(command => command.componentId === 'team-groups' && command.commandId === 'team-add-member'))
  assert.ok(resolved.commands.some(command => command.componentId === 'team-collaboration' && command.commandId === 'task-material-deliver'))
  assert.ok(resolved.commands.some(command => command.componentId === 'team-collaboration' && command.commandId === 'task-relation-add'))
  assert.ok(resolved.commands.every(command => command.componentId !== 'enterprise-connections'))
  assert.ok(resolved.commands.find(command => command.commandId === 'unified-task-write')!.actions!.includes('task.owner.transfer'))
  assert.ok(resolved.commands.find(command => command.commandId === 'unified-task-write')!.actions!.includes('progress.append'))
  assert.equal(resolved.commands.find(command => command.commandId === 'unified-task-write')!.actions!.includes('task.progress.append'), false)
  assert.ok(calls.every(action => /request-identity|invoke-bound|context.get/.test(action)))
  for (const altered of [
    { ...invocation, scope: { ...invocation.scope, projectId: 'another' } },
    { ...invocation, scope: { ...invocation.scope, taskId: 'another' } },
    { ...invocation, scope: { ...invocation.scope, nodeId: 'another' } },
    { ...invocation, authority: { ...invocation.authority, subject: 'bob' } },
    { ...invocation, source: { ...invocation.source, sessionId: 'another' } },
    { ...invocation, source: { ...invocation.source, cwd: '/another' } },
  ]) await assert.rejects(resolveTaskAssistantScope({ invocation: altered }, call, config), /differs|changed/)
  await assert.rejects(resolveTaskAssistantScope({ invocation, commands: [] }, call, config), /reference/)
  receipt = { ...receipt, start: 'unknown' }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)
  receipt = { ...receipt, start: 'started', manifest: { ...manifest, cliCapability: undefined } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs|no bound/)
})

caseTest('task capability resolves forked native sessions with verified import mapping and rejects tampered mapping', {
  category: 'unit',
  reason: 'Verifies resolveTaskAssistantScope accepts task.session.fork sessions whose local context manifest was derived via withTaskSessionImportMapping from the server continuation plan and durable session-management fork receipt, while still rejecting tampered mappings or mismatched native sessions.',
}, async () => {
  const { withTaskSessionImportMapping } = await import('../../../domain/team-collaboration/src/client/task-session-mapping.js')
  const businessUrl = 'https://service.example/'
  const serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  const invocation = checkedWorkInvocationContext({
    contractVersion: 1,
    componentId: 'team-collaboration',
    scope: { projectId: 'project', taskId: 'task', nodeId: 'node' },
    authority: { subject: identity.subject, serviceBindingId },
    source: { sessionId: 'forked-native', cwd: '/recipient/repo', owner },
    locator: { componentId: 'team-collaboration', requestId: 'fork-req' },
  })
  const basePlan = {
    projectId: 'project',
    directory: { bindingId: 'primary', expectedRevision: 1 },
    owner,
    configuration: { role: 'Code', model: 'model-1' },
    manifest: {
      contractVersion: 1 as const,
      packageId: 'fork-req',
      version: 'server-base-version',
      cliCapability: taskAssistantSessionScope(invocation.scope),
      inlineContext: { version: 'server-inline', value: { projectId: 'project', taskId: 'task', nodeId: 'node', opening: '继续节点工作' } },
      materials: [],
    },
  }
  const mapping = [{ sourceRoot: '/member/repo', targetRoot: '/recipient/repo' }]
  const mappedPlan = withTaskSessionImportMapping(basePlan as any, mapping)
  let forkReceipt: any = {
    requestId: 'fork-req',
    projectId: 'project',
    stage: 'loaded',
    historyLoaded: true,
    native: { sessionId: 'forked-native', cwd: '/recipient/repo' },
    nativeImport: { mapping },
  }
  let receipt: any = {
    contractVersion: 1,
    requestId: 'fork-req',
    authority: { subject: 'alice', serviceBinding: businessUrl, deviceId: 'local' },
    start: 'started',
    context: 'loaded',
    native: { sessionId: 'forked-native', cwd: '/recipient/repo' },
    owner,
    manifest: mappedPlan.manifest,
    manifestSha256: 'b'.repeat(64),
  }
  const call: CallClientPlugin = async (componentId, raw) => {
    const input = raw as any
    if (componentId === 'account-access' && input.action === 'request-identity') return identity
    if (componentId === 'account-access' && input.action === 'invoke-bound' && input.input.action === 'task.continuation.get') return { plan: basePlan }
    if (componentId === 'agent-management' && input.action === 'context.get') return receipt
    if (componentId === 'session-management' && input.action === 'project-session.fork.get') return forkReceipt
    throw new Error(`Unexpected scope lookup ${componentId}:${input.action}`)
  }
  const config = { businessUrl, device: { nodeId: 'local', bind: async () => { throw new Error('cannot bind') } } }
  const resolved = await resolveTaskAssistantScope({ invocation }, call, config)
  assert.equal(resolved.revision, receipt.manifestSha256)
  assert.ok(resolved.commands.some(command => command.commandId === 'unified-task-write'))

  forkReceipt = { ...forkReceipt, nativeImport: { mapping: [{ sourceRoot: '/tampered', targetRoot: '/recipient/repo' }] } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)

  forkReceipt = { ...forkReceipt, nativeImport: { mapping }, native: { sessionId: 'other-native', cwd: '/recipient/repo' } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)

  forkReceipt = { ...forkReceipt, native: { sessionId: 'forked-native', cwd: '/recipient/repo' } }
  receipt = { ...receipt, manifest: { ...mappedPlan.manifest, cliCapability: { ...mappedPlan.manifest.cliCapability!, capability: 'tampered' } } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)

  const { withTaskConversation } = await import('../../../domain/team-collaboration/src/client/task-session-mapping.js')
  const page = {
    sourceRevision: 5, version: 'v5',
    turns: [{ turnId: 't', turnNumber: 1, role: 'user' as const, phase: 'unknown' as const, content: 'original question' }],
  }
  const enriched = { ...basePlan, manifest: { ...basePlan.manifest, inlineContext: { ...basePlan.manifest.inlineContext, value: {
    ...basePlan.manifest.inlineContext.value, historySessionId: 'origin', historyTextVersion: 'v5',
  } } } }
  receipt = { ...receipt, manifest: withTaskConversation(enriched, page).manifest }
  const historyCall: CallClientPlugin = async (componentId, raw) => {
    const input = raw as any
    if (componentId === 'account-access' && input.input?.action === 'task.continuation.get') return { plan: enriched }
    if (componentId === 'session-management') {
      assert.deepEqual(input, { action: 'project-session.text.read', projectId: 'project', sessionId: 'origin', view: 'qa', version: 'v5', lastTurns: 16, maxBytes: 12288, expectedIdentity: identity })
      return page
    }
    return call(componentId, raw)
  }
  const continued = await resolveTaskAssistantScope({ invocation }, historyCall, config)
  assert.ok(continued.commands.some(command => command.componentId === 'project-management' && command.commandId === 'project-members-search'))
  for (const commandId of ['project-domain-sessions', 'project-domain-session-read']) {
    assert.equal(continued.commands.some(command => command.componentId === 'project-management' && command.commandId === commandId), false)
  }
  assert.equal(continued.commands.some(command => command.componentId === 'environment-management'), false)
  page.turns[0]!.content = 'different history'
  await assert.rejects(resolveTaskAssistantScope({ invocation }, historyCall, config), /differs/)
})

caseTest('D10-B task capability accepts receipt.context inherited ONLY for verified fork receipts and rejects normal or tampered sessions fail-closed', {
  category: 'unit',
  reason: 'Verifies resolveTaskAssistantScope allows direct-open fork sessions with receipt.context === "inherited" strictly when project-session.fork.get confirms matching requestId, native session/cwd, and nativeImport.mapping, while rejecting "inherited" on normal sessions or tampered fork mappings.',
}, async () => {
  const { withTaskSessionImportMapping } = await import('../../../domain/team-collaboration/src/client/task-session-mapping.js')
  const businessUrl = 'https://service.example/'
  const serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  const invocation = checkedWorkInvocationContext({
    contractVersion: 1,
    componentId: 'team-collaboration',
    scope: { projectId: 'project', taskId: 'task', nodeId: 'node' },
    authority: { subject: identity.subject, serviceBindingId },
    source: { sessionId: 'forked-inherited-native', cwd: '/recipient/repo', owner },
    locator: { componentId: 'team-collaboration', requestId: 'fork-inherited-req' },
  })
  const basePlan = {
    projectId: 'project',
    directory: { bindingId: 'primary', expectedRevision: 1 },
    owner,
    configuration: { role: 'Code', model: 'model-1' },
    manifest: {
      contractVersion: 1 as const,
      packageId: 'fork-inherited-req',
      version: 'server-base-version',
      cliCapability: taskAssistantSessionScope(invocation.scope),
      inlineContext: { version: 'server-inline', value: { projectId: 'project', taskId: 'task', nodeId: 'node', opening: '继续节点工作' } },
      materials: [],
    },
  }
  const mapping = [{ sourceRoot: '/member/repo', targetRoot: '/recipient/repo' }]
  const mappedPlan = withTaskSessionImportMapping(basePlan as any, mapping)
  let forkReceipt: any = {
    requestId: 'fork-inherited-req',
    projectId: 'project',
    stage: 'loaded',
    historyLoaded: true,
    native: { sessionId: 'forked-inherited-native', cwd: '/recipient/repo' },
    nativeImport: { mapping },
  }
  let receipt: any = {
    contractVersion: 1,
    requestId: 'fork-inherited-req',
    authority: { subject: 'alice', serviceBinding: businessUrl, deviceId: 'local' },
    start: 'started',
    context: 'inherited',
    native: { sessionId: 'forked-inherited-native', cwd: '/recipient/repo' },
    owner,
    manifest: mappedPlan.manifest,
    manifestSha256: 'c'.repeat(64),
  }
  const call: CallClientPlugin = async (componentId, raw) => {
    const input = raw as any
    if (componentId === 'account-access' && input.action === 'request-identity') return identity
    if (componentId === 'account-access' && input.action === 'invoke-bound' && input.input.action === 'task.continuation.get') return { plan: basePlan }
    if (componentId === 'agent-management' && input.action === 'context.get') return receipt
    if (componentId === 'session-management' && input.action === 'project-session.fork.get') return forkReceipt
    throw new Error(`Unexpected scope lookup ${componentId}:${input.action}`)
  }
  const config = { businessUrl, device: { nodeId: 'local', bind: async () => { throw new Error('cannot bind') } } }

  const resolved = await resolveTaskAssistantScope({ invocation }, call, config)
  assert.equal(resolved.revision, receipt.manifestSha256)
  assert.ok(resolved.commands.some(command => command.commandId === 'unified-task-write'))

  const normalReceipt = { ...receipt, manifest: basePlan.manifest }
  receipt = normalReceipt
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)

  receipt = { ...normalReceipt, manifest: mappedPlan.manifest }
  forkReceipt = { ...forkReceipt, nativeImport: { mapping: [{ sourceRoot: '/tampered/repo', targetRoot: '/recipient/repo' }] } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)

  forkReceipt = { ...forkReceipt, nativeImport: { mapping: [] } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)

  forkReceipt = { ...forkReceipt, nativeImport: { mapping }, native: { sessionId: 'other-session', cwd: '/recipient/repo' } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)
  forkReceipt = { ...forkReceipt, native: { sessionId: 'forked-inherited-native', cwd: '/other/cwd' } }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)

  forkReceipt = { ...forkReceipt, native: { sessionId: 'forked-inherited-native', cwd: '/recipient/repo' }, requestId: 'other-req' }
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)
  forkReceipt = undefined
  await assert.rejects(resolveTaskAssistantScope({ invocation }, call, config), /differs/)
})

caseTest('only the explicit project task-management scene receives the task CLI capability', { category: 'unit', reason: 'The production project launch entry runs with controlled service and Agent receipts. Existing project phases retain their original context; only the selected task-management scene narrows its command references and guidance.' }, async () => {
  const { projectWorkLaunch } = await import('../../../domain/team-collaboration/src/client/project-work.js')
  const { checkedProjectWorkSelection } = await import('../../../domain/team-collaboration/contracts/work.js')
  const serviceBinding = 'https://service.test/', owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  assert.throws(() => checkedProjectWorkSelection({ stage: 'content', inputs: [], sourceIds: [], assistantScene: 'unknown' }), /assistant scene/)
  for (const [stage, taskManagement] of [['content', false], ['release', false], ['content', true]] as const) {
    const selection = { stage, inputs: [], sourceIds: [], ...(taskManagement ? { assistantScene: 'task-management' as const } : {}) }
    const original = { summary: 'Existing project phase', details: 'Existing exact phase context', reads: [{ componentId: 'team-collaboration', commandId: 'unified-task-read', values: {} }, { componentId: 'team-collaboration', commandId: 'project-work-read', values: {} }, { componentId: 'other-business', commandId: 'original-phase-read', values: {} }], returns: [], sources: [], basis: [], guidance: [], skills: [] }
    let work: any, delivered: any, saved: any
    const forward = async (command: any): Promise<any> => {
      if (command.action === 'project.work.reserve') { work = { ...command, actorId: 'alice', revision: 1, reservedRequestId: command.requestId, attempts: [] }; return { result: work } }
      if (command.action === 'project.work.get') return { contractVersion: 1, subject: 'alice', work, context: original }
      if (command.action === 'project.work.observe') { work = { ...work, attempts: [...work.attempts, command.attempt] }; return { result: work } }
      throw new Error('Unexpected service operation')
    }
    const call: CallClientPlugin = async (component, raw) => {
      const input = raw as any; assert.equal(component, 'agent-management'); if (input.action === 'work.get') return saved; assert.equal(input.action, 'work.prepare'); delivered = input.context
      return saved = { contractVersion: 1, requestId: input.intent.requestId, authority: { subject: 'alice', serviceBinding }, intent: input.intent, context: input.context, localReference: { requestId: input.intent.requestId, clientNodeId: 'local' }, requestSha256: 'a'.repeat(64), preparation: 'ready', launch: 'not-started', association: { status: 'pending' }, updatedAt: '2026-11-07T00:00:00Z' }
    }
    await projectWorkLaunch({ action: 'project.launch.prepare', projectId: 'project', workId: 'work', requestId: 'original', selection, purpose: 'Original purpose', expectedRevision: 0, owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: { role: 'Code', model: 'actual-selected-model' }, mode: { kind: 'new' } }, call, forward, { businessUrl: serviceBinding, device: { nodeId: 'local', bind: async () => ({}) } })
    if (taskManagement) {
      assert.deepEqual(delivered.cliCapability.guidance.topics, ['task-management'])
      assert.deepEqual(delivered.reads.map((item: any) => item.commandId), ['unified-task-read', 'project-work-read'])
      assert.ok(delivered.cliCapability.commands.some((grant: any) => grant.commandId === 'task-configuration-write'))
    } else assert.deepEqual(delivered, original)
    saved = structuredClone(saved)
    saved.launch = 'confirmed'; saved.native = { sessionId: 'original-native', cwd: '/private/project', ...owner }; saved.association = { status: 'saved', id: 'work' }
    saved.context.guidance = [{ componentId: 'skill-teams-collaboration', id: 'teams-collaboration', kind: 'business-guidance', revision: { kind: 'published-version', value: '1.0.0-dev.old' }, sha256: 'a'.repeat(64) }]
    const historical = structuredClone(saved.context)
    work.attempts[0].launch = 'confirmed'; work.attempts[0].association = saved.association
    await projectWorkLaunch({ action: 'project.launch.prepare', projectId: 'project', workId: 'work', requestId: 'continued', selection, purpose: 'Original purpose', expectedRevision: 1, owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: { role: 'Code', model: 'actual-selected-model' }, mode: { kind: 'continue', receiptId: 'original', associationId: 'work' } }, call, forward, { businessUrl: serviceBinding, device: { nodeId: 'local', bind: async () => ({}) } })
    assert.deepEqual(delivered, { ...historical, guidance: original.guidance })
  }
  for (const scope of [{ projectId: 'project' }, { projectId: 'project', taskId: 'task' }, { projectId: 'project', taskId: 'task', nodeId: 'node' }]) {
    const grant = taskAssistantSessionScope(scope).commands.find(item => item.commandId === 'unified-task-write')!;
    const invocation = checkedWorkInvocationContext({ contractVersion: 1, componentId: 'team-collaboration', scope,
      locator: { componentId: 'team-collaboration', requestId: 'original' }, authority: { subject: 'alice', serviceBindingId: 'sha256:' + 'b'.repeat(64) }, source: { owner, sessionId: 'native', cwd: '/private/task' } });
    const bound = { contractVersion: 1 as const, revision: 'fixed', commands: [{ ...grant, fixedValues: { context: JSON.stringify(invocation) } }] };
    const inventory = taskKernelCliContributions.map(item => ({ ...item, componentId: 'team-collaboration', componentVersion: '1.0.0' }));
    const command = scopedPluginCliInventory(inventory, bound).find(item => item.id === 'unified-task-write')!;
    const { componentId: _component, componentVersion: _version, ...metadata } = command;
    assert.doesNotThrow(() => checkedCliContributions([metadata]));
    for (const kind of ['task.owner.transfer', 'task.nodes.assign']) {
      const values = { kind, 'operation-id': 'original-handoff', ...(!scope.taskId ? { task: 'task' } : {}),
        input: JSON.stringify({ expected: { taskRevision: 1 }, input: { ownerId: 'bob', reason: 'Handoff', ...(kind === 'task.nodes.assign' ? { expectedNodes: [{ nodeId: 'node', nodeRevision: 1, roundId: 'round' }] } : {}) } }) };
      const bind = () => scopedPluginCliValues(bound, 'team-collaboration', 'unified-task-write', values);
      assert.ok(command.documentation?.actions?.[kind]);
      assert.deepEqual(taskKernelCliCommand({ action: 'unified-task.cli.write', values: bind() }).scope, { projectId: 'project', taskId: 'task' });
    }
  }
  assert.deepEqual(taskAssistantSessionScope({ taskId: 'task' }).guidance.topics, ['task-collaboration'])
  assert.deepEqual(taskAssistantSessionScope({ taskId: 'task', nodeId: 'node' }, true).guidance.topics, ['template-trial'])
})

caseTest('direct project launch assigns its native session before completion and retries assignment without another start', { category: 'unit', reason: 'Exercises the production project launch boundary against controlled native and service ports, including a lost assignment response; no UI coordinator is involved.' }, async () => {
  const { projectWorkLaunch } = await import('../../../domain/team-collaboration/src/client/project-work.js')
  const serviceBinding = 'https://service.test/', owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  const expectedIdentity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  const selection = { stage: 'content' as const, inputs: [], sourceIds: [] }
  const context = { summary: 'Project work', sources: [], basis: [], guidance: [], reads: [], returns: [], skills: [] }
  let work: any, receipt: any, starts = 0, loseAssignment = true
  const assigned = new Set<string>(), events: string[] = []
  const forward = async (command: any): Promise<any> => {
    if (command.action === 'project.work.reserve') { work = { ...command, actorId: 'alice', revision: 1, reservedRequestId: command.requestId, attempts: [] }; return { result: work } }
    if (command.action === 'project.work.get') return { subject: 'alice', work, context }
    if (command.action === 'project.work.observe') { work = { ...work, revision: work.revision + 1, attempts: [command.attempt] }; return { result: work } }
    throw new Error('Unexpected project write')
  }
  const call: CallClientPlugin = async (component, raw) => {
    const c = raw as any; events.push(c.action)
    if (component === 'session-management') {
      assert.equal(c.action, 'project-session.assign'); assert.equal(c.projectId, 'project'); assert.equal(c.sessionId, 'native-one'); assert.deepEqual(c.nativeOwner, owner); assert.deepEqual(c.expectedIdentity, expectedIdentity)
      assigned.add(c.sessionId)
      if (loseAssignment) { loseAssignment = false; throw new Error('assignment response lost') }
      return { bindingId: 'project-session-one' }
    }
    assert.equal(component, 'agent-management')
    if (c.action === 'work.prepare') receipt = { contractVersion: 1, requestId: c.intent.requestId, authority: c.expectedAuthority, intent: c.intent, context, localReference: { requestId: c.intent.requestId, clientNodeId: 'local' }, requestSha256: 'a'.repeat(64), preparation: 'ready', launch: 'not-started', association: { status: 'not-recorded' }, updatedAt: '2026-11-15T00:00:00Z' }
    else if (c.action === 'work.start') { starts++; receipt.launch = 'confirmed'; receipt.native = { ...owner, sessionId: 'native-one', cwd: '/project' } }
    else if (c.action === 'work.association') { assert.equal(assigned.size, 1); receipt.association = c.association }
    else assert.ok(['work.get', 'work.reconcile'].includes(c.action))
    return structuredClone(receipt)
  }
  const config = { businessUrl: serviceBinding, device: { nodeId: 'local', bind: async () => ({}) } }
  const scope = { projectId: 'project', workId: 'work', requestId: 'original' }
  await projectWorkLaunch({ ...scope, action: 'project.launch.prepare', selection, purpose: 'Discuss project', expectedRevision: 0, owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: {}, mode: { kind: 'new' } }, call, forward, config)
  const partial = await projectWorkLaunch({ ...scope, action: 'project.launch.start' }, call, forward, config) as any
  assert.equal(partial.state, 'partial'); assert.match(partial.diagnostic, /assignment response lost/); assert.equal(partial.receipt.association.status, 'not-recorded')
  assert.equal(events.includes('work.association'), false)
  const complete = await projectWorkLaunch({ ...scope, action: 'project.launch.reconcile' }, call, forward, config) as any
  assert.equal(complete.state, 'observed'); assert.equal(complete.receipt.association.status, 'saved'); assert.equal(starts, 1); assert.equal(assigned.size, 1)
  assert.ok(events.lastIndexOf('project-session.assign') < events.indexOf('work.association'))
})

caseTest('the shipped assistant artifact installs in the production Worker without business providers or a second business service', { category: 'unit', reason: 'Regression for actual source-stack startup failure: packs the production manifest and modules, installs through BundleHost and validates the executable Worker contract without native execution.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-assistant-plugin-'))
  let admission: 'current'|'old-core'|'old-cli' = 'current'
  const context = new Context(), telemetry = setupTelemetry({ serviceName: 'assistant-plugin-test', emit: () => undefined })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined,
    () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '1.0.25', hostApi: 'component-v1', supportedUiApis: admission === 'old-cli' && componentId === 'client-cli' ? undefined : admission === 'old-core' && componentId === 'client-core' ? ['8'] : componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS] })))
  try {
    await host.restore()
    const artifact = await packTeamsAssistant('1.0.0', join(root, 'artifact.json'))
    assert.equal((artifact.manifest as typeof artifact.manifest & { clientInstall?: { default: boolean } }).clientInstall?.default, true)
    assert.deepEqual(artifact.manifest.contributions, [{ id: 'teams-assistant', slot: 'global-tool', title: 'Teams 助手' }])
    const directory = join(root, 'installed'); await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [name, value] of Object.entries(artifact.files)) await writeFile(join(directory, name), value)
    admission = 'old-core'; await assert.rejects(host.apply(artifact.manifest, directory), /requires UI API 9.*client-core/)
    admission = 'old-cli'; await assert.rejects(host.apply(artifact.manifest, directory), /requires UI API 9.*client-cli/)
    admission = 'current'
    await host.apply(artifact.manifest, directory)
    await assert.rejects(host.call('teams-assistant', { action: 'task.create' }), /仅提供 UI 编排/)
  } finally { await host.close(); await telemetry.shutdown(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})


caseTest('configuration sessions keep the original request across an unknown launch and reject changed native or business bindings', { category: 'unit', reason: 'Uses the production atomic local request store and CLI permission resolver with a controlled Agent manager; checks binding and recovery without claiming a real native launch or model measurement.' }, async () => {
  const { ConfigurationSessions } = await import('@icode-teams/internal-collab-ui/configuration-session')
  const { enterpriseCliContributions } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const { checkedBusinessInvocationContext } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const root = await mkdtemp(join(tmpdir(), 'configuration-original-'))
  const businessUrl = 'https://service.example/', serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  let identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }, canModify = true, canView = true, loseLoad = true, staleGet = false
  const owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }, receipts = new Map<string, any>(), plans: any[] = []
  const call: CallClientPlugin = async (componentId, raw) => {
    const value = raw as any
    if (componentId === 'account-access' && value.action === 'request-identity') return identity
    if (componentId !== 'agent-management') throw new Error('Unexpected configuration dependency')
    if (value.action === 'work.instances') return { contractVersion: 1, instances: [{ owner, selected: true, capability: { status: 'supported' } }] }
    if (value.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'existing-role', model: 'existing-model' } }
    if (value.action === 'context.prepare') {
      plans.push(value.plan)
      const receipt = receipts.get(value.requestId) ?? { contractVersion: 1, requestId: value.requestId, authority: value.expectedAuthority, owner, manifest: value.plan.manifest, preparation: 'prepared', context: 'not-loaded', start: 'not-started' }
      receipts.set(value.requestId, receipt); return receipt
    }
    const receipt = receipts.get(value.requestId)
    if (!receipt) throw new Error('A different native request was used')
    if (value.action === 'context.load') {
      const started = { ...receipt, context: 'loaded', start: 'started', native: { sessionId: 'fixed-native', cwd: join(root, 'native') } }; receipts.set(value.requestId, started)
      if (loseLoad) { loseLoad = false; throw new Error('Lost native reply') }
      return started
    }
    if (value.action === 'context.get') return staleGet ? { ...receipt, native: undefined, context: 'not-loaded', start: 'not-started' } : receipt
    throw new Error('Unexpected native action')
  }
  const config: any = { dataDir: root, businessUrl, device: { nodeId: 'local', pending: false }, resources: { skills: async () => [{ artifact: { name: 'teams-configuration', componentId: 'skill-teams-configuration', version: '1.0.0', files: [{ path: 'SKILL.md', sha256: 'a'.repeat(64) }] } }] } }
  const sessions = new ConfigurationSessions('enterprise-connections', config, async target => {
    assert.deepEqual(target, { scene: 'enterprise-connections' })
    return { title: '企业连接', summary: '本次处理当前账号的企业连接。', canModify, canLaunch: canModify, canView, capability: { contractVersion: 1, capability: 'enterprise-connections.directory', guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] }, commands: [{ componentId: 'enterprise-connections', commandId: 'connection-list', bindInvocation: true }, { componentId: 'enterprise-connections', commandId: 'connection-disconnect', bindInvocation: true }] } }
  }, enterpriseCliContributions)
  const target = { scene: 'enterprise-connections' }, requestId = randomUUID()
  try {
    await sessions.handle({ action: 'assistant.session.prepare', target, requestId }, call)
    assert.equal(plans.length, 1); assert.equal(plans[0].projectId, undefined); assert.equal(plans[0].directory.kind, 'local')
    assert.equal(plans[0].manifest.inlineContext.value.cliCapability, undefined)
    assert.deepEqual(plans[0].manifest.inlineContext.value.guidance, { componentId: 'skill-teams-configuration', id: 'teams-configuration', topics: ['enterprise-connections'], references: ['references/enterprise-connections.md'] })
    assert.equal(plans[0].manifest.inlineContext.value.opening, '本次处理当前账号的企业连接。')
    assert.doesNotMatch(plans[0].manifest.inlineContext.value.opening, /references\/|teams-configuration/)
    await assert.rejects(sessions.handle({ action: 'assistant.session.start', target, requestId }, call), /Lost native reply/)
    assert.equal((await sessions.handle({ action: 'assistant.session.list', target }, call) as any).sessions[0].start, 'unknown')
    await assert.rejects(sessions.handle({ action: 'assistant.session.prepare', target, requestId: randomUUID() }, call), /unresolved/)
    staleGet = true
    assert.equal((await sessions.handle({ action: 'assistant.session.get', target, requestId }, call) as any).start, 'unknown')
    await assert.rejects(sessions.handle({ action: 'assistant.session.prepare', target, requestId: randomUUID() }, call), /unresolved/)
    staleGet = false
    const confirmed = await sessions.handle({ action: 'assistant.session.get', target, requestId }, call) as any
    assert.equal(confirmed.start, 'started'); assert.equal(confirmed.native.sessionId, 'fixed-native')
    await assert.rejects(sessions.handle({ action: 'assistant.session.resume', target, requestId }, call), /not been confirmed restored/)
    const invocation = checkedBusinessInvocationContext({ contractVersion: 1, componentId: 'enterprise-connections', scope: { kind: 'configuration', configurationId: plans[0].businessContextId }, authority: { subject: 'alice', serviceBindingId }, source: { ...receipts.get(requestId).native, owner }, locator: { componentId: 'enterprise-connections', requestId } }) as any
    const scope = await sessions.handle({ action: 'assistant.cli.scope', reference: { invocation } }, call) as any
    assert.equal(scope.commands.length, 2); assert.equal(JSON.parse(scope.commands[0].fixedValues.context).scope.configurationId, plans[0].businessContextId)
    for (const changed of [{ ...invocation, source: { ...invocation.source, sessionId: 'different' } }, { ...invocation, source: { ...invocation.source, cwd: '/different' } }, { ...invocation, locator: { ...invocation.locator, requestId: randomUUID() } }]) await assert.rejects(sessions.handle({ action: 'assistant.cli.scope', reference: { invocation: changed } }, call), /differs|not found/)
    await sessions.transact(invocation, call, async data => ({ data: { ...data, preserved: 'draft' }, result: true }))
    await sessions.handle({ action: 'assistant.session.get', target, requestId }, call)
    assert.equal((await sessions.inspect(target, requestId, call)).data?.preserved, 'draft', 'receipt refresh must preserve local Owner data')
    canModify = false
    const readonlyScope = await sessions.handle({ action: 'assistant.cli.scope', reference: { invocation } }, call) as any
    assert.equal(readonlyScope.mode, 'default-context')
    assert.deepEqual(readonlyScope.commands.map((entry: any) => entry.commandId), ['connection-list', 'connection-disconnect'])
    assert.equal((await sessions.inspect(target, requestId, call)).currentDefinition.canModify, false, 'viewing an original request never preserves its old write permission')
    await assert.rejects(sessions.transact(invocation, call, async data => ({ data, result: true })), /cannot modify/)
    identity = { ...identity, subject: 'bob' }
    await assert.rejects(sessions.handle({ action: 'assistant.cli.scope', reference: { invocation } }, call), /changed/)
    identity = { ...identity, subject: 'alice' }; canView = false
    await assert.rejects(sessions.inspect(target, requestId, call), /cannot perform/)
    canView = true
    const [authorityDir] = await readdir(join(root, 'cfg')), [targetDir] = await readdir(join(root, 'cfg', authorityDir))
    const directory = join(root, 'cfg', authorityDir, targetDir), recordFile = (await readdir(directory)).find(name => name.endsWith('.json'))!
    const stored = JSON.parse(await readFile(join(directory, recordFile), 'utf8')); stored.definition.summary = 'changed without digest'
    await writeFile(join(directory, recordFile), JSON.stringify(stored))
    await assert.rejects(sessions.inspect(target, requestId, call), /Corrupt/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('failed configuration preparation cleans up its un-receipted placeholder instead of deadlocking retries', {
  category: 'unit',
  reason: 'Regression for uc-cfg-01 where a failed context.prepare left a receiptless local record that triggered Invalid context package plan on get and permanently blocked retries with 409 unresolved.',
}, async () => {
  const { ConfigurationSessions } = await import('@icode-teams/internal-collab-ui/configuration-session')
  const { enterpriseCliContributions } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const root = await mkdtemp(join(tmpdir(), 'configuration-prepare-cleanup-'))
  const businessUrl = 'https://service.example/', serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  let failPrepare = true
  const call: CallClientPlugin = async (componentId, raw) => {
    const value = raw as any
    if (componentId === 'account-access' && value.action === 'request-identity') return identity
    if (componentId !== 'agent-management') throw new Error('Unexpected configuration dependency')
    if (value.action === 'work.instances') return { contractVersion: 1, instances: [{ owner, selected: true, capability: { status: 'supported' } }] }
    if (value.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'existing-role', model: 'existing-model' } }
    if (value.action === 'context.prepare') {
      if (failPrepare) throw new Error('plugin agent-resources did not open the requested dispatch action (target plugin is not installed or active)')
      return { contractVersion: 1, requestId: value.requestId, authority: value.expectedAuthority, owner, manifest: value.plan.manifest, preparation: 'prepared', context: 'not-loaded', start: 'not-started' }
    }
    throw new Error('Unexpected native action')
  }
  const config: any = { dataDir: root, businessUrl, device: { nodeId: 'local', pending: false }, resources: { skills: async () => [{ artifact: { name: 'teams-configuration', componentId: 'skill-teams-configuration', version: '1.0.0', files: [{ path: 'SKILL.md', sha256: 'a'.repeat(64) }] } }] } }
  const sessions = new ConfigurationSessions('enterprise-connections', config, async () => ({
    title: '企业连接', summary: '本次处理当前账号的企业连接。', canModify: true, canLaunch: true, canView: true,
    capability: { contractVersion: 1, capability: 'enterprise-connections.directory', guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] }, commands: [{ componentId: 'enterprise-connections', commandId: 'connection-list', bindInvocation: true }] },
  }), enterpriseCliContributions)
  const target = { scene: 'enterprise-connections' }
  try {
    const failedRequestId = randomUUID()
    await assert.rejects(
      sessions.handle({ action: 'assistant.session.prepare', target, requestId: failedRequestId }, call),
      /agent-resources did not open/,
    )
    assert.deepEqual((await sessions.handle({ action: 'assistant.session.list', target }, call) as any).sessions, [])
    await assert.rejects(sessions.handle({ action: 'assistant.session.get', target, requestId: failedRequestId }, call), /not found/)
    failPrepare = false
    const retryRequestId = randomUUID()
    const prepared = await sessions.handle({ action: 'assistant.session.prepare', target, requestId: retryRequestId }, call) as any
    assert.equal(prepared.requestId, retryRequestId)
    assert.equal(prepared.preparation, 'prepared')
    assert.equal(prepared.start, 'not-started')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('confirmed configuration returns to its exact native session after Skill retirement and still rejects changed authority or receipt', { category: 'unit', reason: 'Persists a confirmed receipt through the real ContextPackages state machine and calls the real Coordinator with controlled native outcomes; verifies no Skill/model preparation, current permission/identity/device/directory/native checks and unknown-state refusal. No real native launch is claimed.' }, async () => {
  const { ContextPackages } = await import('../../../foundation/agent-execution/src/client/context-package.js'), { ContextPackageCoordinator } = await import('../../../foundation/agent-execution/src/client/context-coordinator.js')
  const { realpath, mkdir } = await import('node:fs/promises')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'configuration-return-'))), businessUrl = 'https://service.example/'
  const componentId = 'enterprise-connections', requestId = 'original-configuration', owner = { adapterId: 'chrys', instanceId: '/original/icode', environment: 'local' as const }
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(businessUrl).digest('hex') }, authority = { subject: identity.subject, serviceBinding: businessUrl, deviceId: 'device' }
  const native = { sessionId: '00000000-0000-4000-8000-000000000001', cwd: root }, expectedAuthority = { subject: authority.subject, serviceBinding: businessUrl }
  const plan: import('@icode-teams/plugin-sdk/foundation/agent-runtime/context-package').ContextPackagePlan = { businessContextId: 'configuration-basis', owner, directory: { kind: 'local', bindingId: 'configuration-basis', expectedRevision: 1 }, configuration: { role: 'original-role', model: 'original-model' }, manifest: { contractVersion: 1, packageId: requestId, version: 'original', cliCapability: { contractVersion: 1, capability: 'enterprise-connections.connection', commands: [{ componentId, commandId: 'connection-list' }], guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] } }, inlineContext: { version: 'original', value: { opening: '处理原连接', guidance: { componentId: 'skill-teams-configuration', id: 'teams-configuration' } } }, materials: [] } }
  const seeded = new ContextPackages(root, { authorize: async () => authority, directory: async () => root, capabilities: async () => ({ contextPackage: true, nativePreparation: true, mechanism: 'business-cli' }), builtinBasis: async () => [], content: async () => { throw new Error('No external content') }, load: async input => ({ requestId, manifestSha256: input.manifestSha256, context: 'loaded', start: 'started', native, evidence: { kind: 'native-context-ack', packageSha256: input.manifestSha256 } }), get: async () => { throw new Error('Do not reload a confirmed session') } })
  let current = identity, allowed = true, verified = true, directory = root
  const nativeActions: string[] = [], instances: any[] = [{ owner, selected: true, name: 'original', installation: { entry: owner.instanceId } }]
  const config: any = { dataDir: root, businessUrl, device: { nodeId: authority.deviceId }, resources: { skills: async () => { throw new Error('The original Skill has retired; do not prepare it again') } }, dispatch: { call: async (id: string, input: any) => {
    assert.equal(id, componentId); assert.equal(input.businessContextId, plan.businessContextId)
    if (!allowed) throw Object.assign(new Error('Current Owner permission was revoked'), { status: 403 })
    if (input.action === 'context.authorize') return { subject: current.subject, serviceBinding: businessUrl }
    if (input.action === 'context.directory.resolve') return { contractVersion: 1, subject: current.subject, valid: true, root: directory, binding: { bindingId: plan.directory.bindingId, revision: 1 } }
    throw new Error('Unexpected business callback')
  } } }
  const registry: any = { invoke: async (_call: unknown, _id: string, input: any) => {
    nativeActions.push(input.action)
    if (input.action === 'work.session.directory') { assert.equal(input.sessionId, native.sessionId); if (!verified) throw new Error('The confirmed original native context session is unavailable'); return native }
    assert.deepEqual({ sessionId: input.native.sessionId, cwd: input.native.cwd }, native)
    if (input.action === 'work.session.resume') return { status: 'resumed' }
    throw new Error('Confirmed return must not create/read/prepare/install another session')
  } }
  const call: CallClientPlugin = async (id, input: any) => { if (id === 'account-access' && input.action === 'request-identity') return current; throw new Error('Unexpected account callback') }
  const coordinator = new ContextPackageCoordinator(config, registry), restore = () => coordinator.call(componentId, { action: 'context.get', requestId, expectedAuthority, review: true }, instances, call)
  try {
    await seeded.call(componentId, { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    await seeded.call(componentId, { action: 'context.load', requestId, expectedAuthority }, authority)
    const resumed = await restore(); assert.equal(resumed.context, 'loaded'); assert.equal(resumed.start, 'started'); assert.deepEqual(resumed.native, native); assert.equal(resumed.nativeReview?.status, 'opened'); assert.deepEqual(resumed.manifest, plan.manifest)
    assert.deepEqual(nativeActions, ['work.session.directory', 'work.session.resume'])
    const count = nativeActions.length
    allowed = false; await assert.rejects(restore(), /permission was revoked/); allowed = true
    current = { ...identity, subject: 'bob' }; await assert.rejects(restore(), /authority mismatch/); current = identity
    current = { ...identity, serviceBindingId: 'sha256:' + 'b'.repeat(64) }; await assert.rejects(restore(), /service binding changed/); current = identity
    config.device.nodeId = 'other-device'; await assert.rejects(restore(), /Invalid context package plan/); config.device.nodeId = authority.deviceId
    directory = join(root, 'other-workspace'); await mkdir(directory); await assert.rejects(restore(), /directory changed/); directory = root
    assert.equal(nativeActions.length, count)
    instances[0].owner = { ...owner, instanceId: '/different/icode' }
    const changed = await restore(); assert.equal(changed.nativeReview, undefined); assert.match(changed.diagnostic!, /native instance is unavailable/); assert.equal(nativeActions.length, count); instances[0].owner = owner
    verified = false
    const missing = await restore(); assert.equal(missing.nativeReview, undefined); assert.match(missing.diagnostic!, /original native context session is unavailable/); assert.deepEqual(nativeActions.slice(count), ['work.session.directory']); verified = true
    const partition = createHash('sha256').update(JSON.stringify([authority.serviceBinding, authority.subject, authority.deviceId, componentId])).digest('hex'), file = join(root, 'context-packages', partition, createHash('sha256').update(requestId).digest('hex') + '.json'), original = await readFile(file, 'utf8')
    const corrupt = JSON.parse(original); corrupt.receipt.owner = { ...owner, instanceId: '/different/icode' }; await writeFile(file, JSON.stringify(corrupt))
    await assert.rejects(restore(), /Corrupt confirmed native context receipt/); await writeFile(file, original)
    const unknown = JSON.parse(original); unknown.receipt.context = 'unknown'; unknown.receipt.start = 'unknown'; unknown.receipt.nativePreparation = { stage: 'open-unknown' }; delete unknown.receipt.loadingEvidence; await writeFile(file, JSON.stringify(unknown))
    const beforeUnknown = nativeActions.length, incomplete = await restore()
    assert.equal(incomplete.start, 'unknown'); assert.notEqual(incomplete.context, 'loaded'); assert.equal(incomplete.nativeReview, undefined); assert.equal(nativeActions.length, beforeUnknown)
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function configurationOwnerFixture(componentId: string, backend: (componentId: string, input: any) => Promise<unknown>) {
  const { checkedBusinessInvocationContext } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const root = await mkdtemp(join(tmpdir(), 'configuration-owner-')), businessUrl = 'https://service.example/', identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(businessUrl).digest('hex') }, owner = { adapterId: 'chrys', instanceId: '/private/native', environment: 'local' as const }
  const plans = new Map<string, any>(), receipts = new Map<string, any>(), calls: any[] = []
  const config: any = { dataDir: root, businessUrl, device: { nodeId: 'device', pending: false }, resources: { skills: async () => [{ artifact: { name: 'teams-configuration', componentId: 'skill-teams-configuration', version: '1.0.0', files: [{ path: 'SKILL.md', sha256: 'b'.repeat(64) }] } }] } }
  const call: CallClientPlugin = async (id, raw) => {
    const input = raw as any; calls.push({ componentId: id, input })
    if (id === 'account-access') {
      if (input.action === 'request-identity') return identity
      if (input.action === 'invoke-bound') { assert.deepEqual(input.expectedIdentity, identity); return backend(input.componentId, input.input) }
    }
    if (id === 'agent-management') {
      if (input.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
      if (input.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'current', model: 'current-model' } }
      if (input.action === 'context.prepare') {
        plans.set(input.requestId, input.plan)
        const receipt = { contractVersion: 1, requestId: input.requestId, owner, authority: input.expectedAuthority, manifest: input.plan.manifest, preparation: 'prepared', context: 'not-loaded', start: 'not-started' }; receipts.set(input.requestId, receipt); return receipt
      }
      if (input.action === 'context.load') { const receipt = { ...receipts.get(input.requestId), context: 'loaded', start: 'started', native: { sessionId: 'native-' + input.requestId, cwd: join(root, input.requestId) } }; receipts.set(input.requestId, receipt); return receipt }
      if (input.action === 'context.get') return receipts.get(input.requestId)
    }
    return backend(id, input)
  }
  return { root, config, call, identity, plans, receipts, calls, async launch(sessions: import('@icode-teams/internal-collab-ui/configuration-session').ConfigurationSessions, target: Record<string, unknown>, initial?: unknown) {
    const requestId = randomUUID(); await sessions.handle({ action: 'assistant.session.prepare', target, requestId, ...(initial !== undefined ? { initial } : {}) }, call); await sessions.handle({ action: 'assistant.session.start', target, requestId }, call)
    const plan = plans.get(requestId), receipt = receipts.get(requestId)
    assert.equal(plan.projectId, undefined); assert.equal(plan.directory.kind, 'local')
    return { requestId, invocation: checkedBusinessInvocationContext({ contractVersion: 1, componentId, scope: { kind: 'configuration', configurationId: plan.businessContextId }, authority: { subject: identity.subject, serviceBindingId: identity.serviceBindingId }, source: { ...receipt.native, owner }, locator: { componentId, requestId } }) as import('@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope').ConfigurationInvocationContext }
  }, close: () => rm(root, { recursive: true, force: true }) }
}

caseTest('the enterprise configuration Owner binds one selected connection and reconciles only its original uncertain operation', { category: 'unit', reason: 'Runs the real Owner, atomic request store and CLI parser with controlled service/Agent replies; does not claim a provider, real service or native model run.' }, async () => {
  const { enterpriseAssistant } = await import('../../../domain/enterprise-connections/src/client/assistant.js'), { executeEnterpriseCli } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  let present = true, configured = true, disconnects = 0, loseReply = true
  const connection = { teamId: 'team', name: 'Development', projectIds: ['project'], maintainedBy: 'alice', updatedAt: '2026-11-09T00:00:00Z', canManage: true, connectionId: 'one', provider: 'github', instance: 'https://github.com', accountId: 'account-one', login: 'alice', revision: 2 }, other = { ...connection, connectionId: 'two', accountId: 'account-two', login: 'alice-other' }
  const operations = new Map<string, unknown>()
  const fixture = await configurationOwnerFixture('enterprise-connections', async (component, command) => {
    assert.equal(component, 'enterprise-connections-server')
    if (command.action === 'connection.list') return { contractVersion: 2, teamId: 'team', systems: configured ? [{ provider:'github', componentId:'enterprise-connections-server', name:'GitHub', instance:'https://github.com' }] : [], projects:[], canManage:true, connections: present ? [connection, other] : [other], hasMore: false }
    if (command.action === 'connection.check') return { ...connection, lastCheck: { outcome: 'failed', checkedAt: '2026-11-07T00:00:00Z', code: 'provider-unavailable' } }
    if (command.action === 'connection.disconnect-once') { disconnects++; present = false; const result = { contractVersion: 2, teamId:'team', state: 'committed', operationId: command.operationId, connectionId: 'one', disconnected: true }; operations.set(command.operationId, result); if (loseReply) { loseReply = false; throw new Error('lost service reply') }; return result }
    if (command.action === 'connection.operation.get') return operations.get(command.operationId)
    throw new Error('The scoped connection test cannot enumerate repositories or call another API')
  })
  try {
    const assistant = enterpriseAssistant(fixture.config), target = { scene: 'enterprise-connection', teamId:'team', provider:'github', connectionId: 'one', login: 'alice', instance: connection.instance, accountId: connection.accountId }
    const options = () => assistant.sessions.handle({ action: 'assistant.session.options', target }, fixture.call) as Promise<{ canLaunch: boolean; manualGuidance?: string }>
    const initialOptions = await options()
    assert.equal(initialOptions.canLaunch, true)
    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      assert.match(initialOptions.manualGuidance ?? '', /主动在 Linux 上启动 iCode.*自然语言.*Teams 配置管理/)
    }
    connection.canManage = false
    const readonlyOptions = await options() as { canLaunch: boolean; canModify?: boolean }
    assert.equal(readonlyOptions.canLaunch, true)
    assert.equal(readonlyOptions.canModify, false)
    connection.canManage = true
    const { invocation } = await fixture.launch(assistant.sessions, target)
    const scope = await assistant.sessions.permission(invocation, fixture.call)
    assert.equal(scope.scope.commands.find(grant => grant.commandId === 'connection-connect')?.fixedValues?.connection, 'one'); assert.ok(scope.scope.commands.every(grant => grant.fixedValues?.team === 'team'))
    const run = (action: string, values: Record<string, unknown>) => executeEnterpriseCli({ action: `enterprise-cli.${action}`, values: { team:'team', ...values, context: JSON.stringify(invocation) } }, (command, context, id) => assistant.execute(command, context, fixture.call, fixture.identity, id))
    const read = await run('connection-list', {}) as any; assert.equal(read.status, 'ok'); assert.deepEqual(read.value.connections, [connection])
    const check = await run('connection-check', { connection: 'one', 'expected-revision': 2 }) as any; assert.equal(check.status, 'ok'); assert.equal(check.value.lastCheck.outcome, 'failed', 'a returned observation is not a successful provider check')
    assert.equal((await run('connection-disconnect', { connection: 'two', 'operation-id': 'forged', 'expected-revision': 2 })).status, 'rejected'); assert.equal(disconnects, 0)
    assert.equal((await run('connection-operation', { 'operation-id': 'outside-ui-operation' })).status, 'rejected')
    const unknown = await run('connection-disconnect', { connection: 'one', 'operation-id': 'original', 'expected-revision': 2 }); assert.equal(unknown.status, 'unknown'); assert.equal(disconnects, 1)
    const recovered = await run('connection-operation', { 'operation-id': 'original' }) as any; assert.equal(recovered.status, 'ok'); assert.equal(recovered.value.disconnected, true); assert.equal(disconnects, 1)
    const removed = await assistant.sessions.permission(invocation, fixture.call)
    assert.equal(removed.original.currentDefinition.canLaunch, false)
    assert.deepEqual(removed.scope.commands.map(command => command.commandId), ['connection-operation'])
    configured = false
    assert.equal((await run('connection-disconnect', { connection: 'one', 'operation-id': 'new', 'expected-revision': 2 })).status, 'rejected'); assert.equal(disconnects, 1)
  } finally { await fixture.close() }
})

caseTest('task configuration sessions use project adoption actions and preserve real project context independently of task work', { category: 'unit', reason: 'Runs actual configuration Owner checks and CLI invocation parsing; immutable adoption persistence and cross-project authority are verified by PostgreSQL service scenarios.' }, async () => {
  const {taskConfigurationAssistant}=await import('../../../domain/team-collaboration/src/client/assistant.js'),{executeConfigurationCli}=await import('../../../domain/team-collaboration/src/client/task-configuration-cli.js')
  let writable=true
  const fixture=await configurationOwnerFixture('team-collaboration',async(component,input)=>{
    assert.equal(component,'team-collaboration-server');assert.equal(input.action,'task.configuration.effective')
    return {contractVersion:1,projectId:input.projectId,teamId:'team',model:'project-templates',permissions:{manage:writable}}
  })
  try{
    const assistant=taskConfigurationAssistant(fixture.config),target={scene:'project-task-configuration',projectId:'project',teamId:'team'}
    await assert.rejects(fixture.launch(assistant.sessions,{scene:'task-type',typeId:'default'}),/任务模板归属项目/)
    const {invocation}=await fixture.launch(assistant.sessions,target)
    const input={contractVersion:1,action:'task.configuration.project.adopt',scope:{teamId:'team',projectId:'project'},operationId:'adopt',input:{expectedRevision:1,catalogDigest:'a'.repeat(64)}}
    await assistant.check(input,invocation,fixture.call)
    let forwarded=false
    const parsed=await executeConfigurationCli({action:'task-configuration.cli.write',values:{context:JSON.stringify(invocation),kind:input.action,input:JSON.stringify({scope:input.scope,input:input.input}),'operation-id':'adopt'}},async(command,bound)=>{assert.deepEqual(command,input);assert.deepEqual(bound,invocation);forwarded=true;return {adopted:true}})
    assert.equal(parsed.status,'ok');assert.equal(forwarded,true)
    const granted=await assistant.sessions.permission(invocation,fixture.call)
    assert.equal(granted.scope.mode,'default-context');assert.ok(granted.scope.commands.some(grant=>grant.commandId==='task-configuration-write'))
    writable=false
    const downgraded=await assistant.sessions.permission(invocation,fixture.call)
    assert.equal(downgraded.original.currentDefinition.canModify,false)
    assert.ok(downgraded.scope.commands.some(grant=>grant.commandId==='task-configuration-write'),'default-context retains commands while current service RBAC decides every write')
  }finally{await fixture.close()}
})

caseTest('shared template configuration uses an actual local workspace and returns versioned drafts without a project or publication', { category: 'unit', reason: 'Runs the production configuration Owner, source compiler, CLI and atomic draft CAS with controlled service/Agent authorization; no scripted result is presented as actual model work.' }, async () => {
  const { workflowConfigurationAssistant } = await import('../../../domain/collaboration-workflow/src/client/assistant.js'), { executeWorkflowCli } = await import('../../../domain/collaboration-workflow/src/client/cli.js')
  const { initialTaskTemplates } = await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js'), { definitionOf, workflowSource } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'), { validateSource } = await import('../../../domain/collaboration-workflow/src/shared/validate.js')
  let revision = 0, writable = true, denyPublishOnServer = false
  const fixture = await configurationOwnerFixture('collaboration-workflow', async (component, input) => {
    assert.equal(component, 'collaboration-workflow-server')
    if (input.action === 'shared.template.authoring-access') {
      return { contractVersion: 1, templateId: input.templateId, revision, canView: true, canModify: writable && !String(input.templateId).startsWith('builtin.') }
    }
    if (input.action === 'shared.template.publish') {
      if (denyPublishOnServer) throw Object.assign(new Error('FORBIDDEN: team owner or project business owner is required to create a definition'), { status: 403 })
      return { contractVersion: 1, template: input.template, revision: Number(input.expectedRevision) + 1, ownerId: 'alice', source: input.source, manifest: input.manifest, publishedAt: '2026-11-27T00:00:00Z' }
    }
    throw new Error(`Unexpected workflow service action: ${input.action}`)
  })
  try {
    const assistant = workflowConfigurationAssistant(fixture.config), definition = definitionOf(initialTaskTemplates[0].manifest); definition.id = 'shared-copy'; definition.title = '排查模板'
    const source = workflowSource(definition), validation = validateSource(source); if (!validation.valid) throw new Error('Invalid test source')
    const basis = { kind: 'shared' as const, source, manifest: validation.manifest, expectedRevision: 0 }, target = { scene: 'shared-template', templateId: definition.id }
    await assert.rejects(fixture.launch(assistant.sessions, target), /Capture/)
    const { invocation, requestId } = await fixture.launch(assistant.sessions, target, { basis })
    assert.ok(!JSON.stringify(fixture.plans.get(requestId).manifest.inlineContext).includes(source))
    const port = { source: async () => ({ source, validation }), json: async () => { throw new Error('No baseline read is needed') }, call: async (command: any, bound: any, commandId?: string) => { assert.deepEqual(bound, invocation); return assistant.execute(commandId!, command, bound, fixture.call) } }
    const read = await executeWorkflowCli('cli.shared-authoring-read', { context: JSON.stringify(invocation) }, port) as any
    assert.equal(read.status, 'ok'); assert.equal(read.value.authoring.basis.kind, 'shared'); assert.equal(read.value.authoring.draft, null); assert.ok(!read.value.editing.save.argv.includes('--project'))
    const values = { context: JSON.stringify(invocation), 'source-file': '/work/source.ts', 'expected-revision': 0, 'operation-id': 'first', receipt: true }
    const saved = await executeWorkflowCli('cli.shared-draft-save', values, port) as any
    assert.equal(saved.status, 'ok'); assert.equal(saved.value.requestId, requestId); assert.equal(saved.value.draft.revision, 1)
    const listedAfterSave = await assistant.sessions.handle({ action: 'assistant.session.list', target }, fixture.call) as { sessions: Array<{ requestId: string; draft?: Record<string, unknown> }> }
    const listedSession = listedAfterSave.sessions.find(item => item.requestId === requestId)
    assert.deepEqual(listedSession?.draft, { revision: 1, operationId: 'first', savedAt: saved.value.draft.savedAt })
    assert.equal('source' in (listedSession?.draft ?? {}), false)
    assert.equal('manifest' in (listedSession?.draft ?? {}), false)
    const replay = await executeWorkflowCli('cli.shared-draft-save', values, port) as any; assert.equal(replay.status, 'ok'); assert.equal(replay.value.replayed, true)
    assert.equal((await executeWorkflowCli('cli.shared-draft-save', { ...values, 'operation-id': 'stale' }, port)).status, 'rejected')
    assert.equal((await executeWorkflowCli('cli.shared-authoring-read', { context: JSON.stringify(invocation), project: 'fake', team: 'fake' }, port)).status, 'rejected')
    const pubValues = { context: JSON.stringify(invocation), 'source-file': '/work/source.ts', version: '1.0.0', 'expected-revision': 0, 'operation-id': 'pub-once' }
    denyPublishOnServer = true
    const pubDenied = await executeWorkflowCli('cli.shared-template-publish', pubValues, port) as any
    assert.equal(pubDenied.status, 'rejected'); assert.equal(pubDenied.error.code, 'permission-denied')
    denyPublishOnServer = false
    const pubOk = await executeWorkflowCli('cli.shared-template-publish', pubValues, port) as any
    assert.equal(pubOk.status, 'ok'); assert.equal(pubOk.value.template.version, '1.0.0')
    await assert.rejects(assistant.execute('shared-template-publish', { action: 'shared.template.publish', scope: { teamId: 'forged' } }, invocation, fixture.call), /another scope/)
    const returned = await assistant.draft(target, requestId, fixture.call) as any
    assert.equal(returned.canApply, true)
    assert.equal(returned.draft.source, source); assert.equal(returned.basis.source, source); assert.equal(returned.draft.manifest.nodes[0].id, basis.manifest.nodes[0].id)
    revision = 1
    const current = await assistant.sessions.permission(invocation, fixture.call)
    assert.equal(current.scope.mode, 'default-context')
    assert.ok(!current.scope.commands.some(command => command.commandId === 'shared-draft-save'))
    assert.ok(current.scope.commands.some(command => command.commandId === 'shared-template-publish'))
    const published = await assistant.draft(target, requestId, fixture.call) as any
    assert.equal(published.draft.revision, 1, 'a later publication must not hide the original draft'); assert.equal(published.canApply, false)
    writable = false
    revision = 0
    const revoked = await assistant.draft(target, requestId, fixture.call) as any
    assert.equal(revoked.draft.revision, 1); assert.equal(revoked.canApply, false)
    await assert.rejects(fixture.launch(assistant.sessions, { scene: 'shared-template', templateId: 'builtin.task.default' }, { basis }), error => (error as {status:number}).status === 422 && /invalid/.test(String(error)))
    assert.ok(fixture.calls.filter(item => item.input.action === 'invoke-bound').every(item => ['shared.template.authoring-access', 'shared.template.publish'].includes(item.input.input.action)))
  } finally { await fixture.close() }
})

caseTest('built-in template discussion pins a readable version and never grants draft writes before creating a copy', { category:'unit', reason:'Runs real configuration preparation, native receipt binding and CLI authorization for a fixed built-in version and an independently writable copy.' }, async()=>{
  const {workflowConfigurationAssistant}=await import('../../../domain/collaboration-workflow/src/client/assistant.js')
  const {initialTaskTemplates}=await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js')
  const {copyBuiltinWorkflow,definitionOf,workflowSource}=await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const {validateSource}=await import('../../../domain/collaboration-workflow/src/shared/validate.js')
  const builtin=initialTaskTemplates[0]
  let copyWritable=true
  const fixture=await configurationOwnerFixture('collaboration-workflow',async(_component,input)=>{
    if(input.action==='shared.template.authoring-access')return {contractVersion:1,templateId:input.templateId,revision:input.templateId===builtin.manifest.id?builtin.revision:0,canView:true,canModify:input.templateId==='discussion-copy'&&copyWritable}
    if(input.action==='shared.template.read')return {contractVersion:1,template:{id:builtin.manifest.id,version:builtin.version},source:builtin.source,manifest:builtin.manifest}
    throw new Error('Unexpected discussion dependency')
  })
  fixture.config.dataDir=join(fixture.root,'first-use','plugin-data')
  try{
    const assistant=workflowConfigurationAssistant(fixture.config),target={scene:'shared-template',templateId:builtin.manifest.id}
    const basis={kind:'shared',source:builtin.source,manifest:builtin.manifest,expectedRevision:builtin.revision,template:{id:builtin.manifest.id,version:builtin.version,sourceSha256:builtin.manifest.source.sha256,manifestSha256:builtin.manifest.manifestSha256}}
    const {template:_published,...unpublished}=basis
    await assert.rejects(fixture.launch(assistant.sessions,target,{basis:unpublished}),/fixed published basis/)
    const discussed=await fixture.launch(assistant.sessions,target,{basis})
    const plan=fixture.plans.get(discussed.requestId)
    assert.deepEqual(plan.manifest.preparationPresentation,{kind:'workflow-overview-v1',materialId:'workflow-overview',readOnly:true})
    const {checkWorkflowPreparationPlan}=await import('@icode-teams/internal-collab-ui/configuration-session')
    checkWorkflowPreparationPlan(plan,'collaboration-workflow')
    assert.throws(()=>checkWorkflowPreparationPlan(plan,'enterprise-connections'),/authorized configuration scene/)
    for(const mutate of [(p:any)=>{delete p.businessContextId;p.projectId='project'},(p:any)=>{p.manifest.inlineContext.value.businessContext.target.scene='task'},(p:any)=>{p.manifest.materials[0].reference.requestId='another-request'},(p:any)=>{p.manifest.materials[0].reference.templateId='another-template'},(p:any)=>{p.manifest.preparationPresentation.readOnly=false}]){
      const forged=structuredClone(plan);mutate(forged);assert.throws(()=>checkWorkflowPreparationPlan(forged,'collaboration-workflow'))
    }
    const materialInput={action:'context.material.read',businessContextId:plan.businessContextId,requestId:discussed.requestId,materialId:'workflow-overview',offset:0,limit:13,expectedIdentity:fixture.identity}
    const chunks:Buffer[]=[];let offset=0
    for(;;){
      const chunk=await assistant.sessions.handle({...materialInput,offset},fixture.call) as any
      assert.equal(chunk.offset,offset);assert.equal(chunk.sha256,plan.manifest.materials[0].sha256)
      const bytes=Buffer.from(chunk.content,'base64');assert.equal(bytes.length,chunk.nextOffset-offset);chunks.push(bytes);offset=chunk.nextOffset
      if(offset===chunk.bytes)break
    }
    const bytes=Buffer.concat(chunks),overview=JSON.parse(bytes.toString('utf8'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'),plan.manifest.materials[0].sha256)
    assert.deepEqual(overview.nodes,builtin.manifest.nodes.map(node=>({id:node.id,title:node.title,join:node.join})))
    assert.deepEqual(overview.edges,builtin.manifest.edges);assert.equal(overview.basis.sourceSha256,builtin.manifest.source.sha256)
    for(const changed of [{requestId:randomUUID()},{materialId:'another-material'},{offset:-1},{offset:0.5},{limit:262145},{expectedIdentity:{...fixture.identity,subject:'bob'}},{businessContextId:(plan.businessContextId[0]==='f'?'e':'f')+plan.businessContextId.slice(1)}])await assert.rejects(assistant.sessions.handle({...materialInput,...changed},fixture.call))
    assert.match(plan.manifest.inlineContext.value.opening,/聚焦当前共享任务模板/)
    assert.doesNotMatch(plan.manifest.inlineContext.value.opening,/只读讨论|创建副本/)
    assert.ok(plan.manifest.cliCapability.commands.some((grant:any)=>grant.commandId==='shared-template-publish'))
    const discussedScope=(await assistant.sessions.permission(discussed.invocation,fixture.call)).scope
    assert.equal(discussedScope.mode,'default-context')
    assert.ok(discussedScope.commands.some(grant=>grant.commandId==='shared-template-publish'))
    const read=await assistant.execute('shared-authoring-read',{},discussed.invocation,fixture.call) as any
    assert.equal(read.authoring.readonly,true);assert.equal(read.editing,undefined);assert.equal(read.authoring.basis.source,builtin.source)
    await assert.rejects(assistant.execute('shared-draft-save',{operationId:'forged',expectedDraftRevision:0,source:builtin.source,manifest:builtin.manifest},discussed.invocation,fixture.call),/cannot modify/)
    await assert.rejects(assistant.sessions.transact(discussed.invocation,fixture.call,async()=>({data:{forged:true},result:true})),/cannot modify/)
    const copy=copyBuiltinWorkflow(definitionOf(builtin.manifest),'discussion-copy'),source=workflowSource(copy),validated=validateSource(source)
    if(!validated.valid)throw new Error('Invalid discussion copy')
    const copied=await fixture.launch(assistant.sessions,{scene:'shared-template',templateId:copy.id},{basis:{kind:'shared',source,manifest:validated.manifest,expectedRevision:0}})
    assert.notEqual(copied.requestId,discussed.requestId)
    const saved=await assistant.execute('shared-draft-save',{operationId:'copy-draft',expectedDraftRevision:0,source,manifest:validated.manifest},copied.invocation,fixture.call) as any
    assert.equal(saved.draft.manifest.id,copy.id)
    const nextSource=workflowSource({...copy,title:'Later draft must not replace the preparation graph'}),nextValidated=validateSource(nextSource)
    if(!nextValidated.valid)throw new Error('Invalid later draft')
    await assistant.execute('shared-draft-save',{operationId:'later-draft',expectedDraftRevision:1,source:nextSource,manifest:nextValidated.manifest},copied.invocation,fixture.call)
    const copyPlan=fixture.plans.get(copied.requestId)
    const fixed=await assistant.sessions.handle({...materialInput,businessContextId:copyPlan.businessContextId,requestId:copied.requestId,limit:262144},fixture.call) as any
    assert.equal(fixed.sha256,copyPlan.manifest.materials[0].sha256)
    assert.equal(JSON.parse(Buffer.from(fixed.content,'base64').toString('utf8')).title,copy.title)

    assert.ok((await assistant.sessions.permission(discussed.invocation,fixture.call)).scope.commands.some(grant=>grant.commandId==='shared-template-publish'))
    copyWritable=false
    const revokedRead=await assistant.execute('shared-authoring-read',{},copied.invocation,fixture.call) as any;assert.equal(revokedRead.authoring.readonly,true);assert.equal(revokedRead.editing,undefined)
    await assert.rejects(assistant.execute('shared-draft-save',{operationId:'revoked',expectedDraftRevision:1,source,manifest:validated.manifest},copied.invocation,fixture.call),/cannot modify/)
  }finally{await fixture.close()}
})

caseTest('configuration browsing uses current authorized directories without retargeting its fixed draft or widening writes', { category: 'unit', reason: 'Real Owner, bound CLI parsing, source compiler and atomic draft replay run with controlled directory/permission ports; verifies current-versus-fixed reads, summaries and account/project fences without claiming model efficiency.' }, async () => {
  const { workflowConfigurationAssistant } = await import('../../../domain/collaboration-workflow/src/client/assistant.js')
  const { executeWorkflowCli } = await import('../../../domain/collaboration-workflow/src/client/cli.js')
  const { initialTaskTemplates } = await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js')
  const { definitionOf, workflowSource } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const { validateSource } = await import('../../../domain/collaboration-workflow/src/shared/validate.js')
  const fixed = initialTaskTemplates[0], other = initialTaskTemplates[1]
  let current = [fixed], denyDirectory = false, directoryCalls = 0
  const fixture = await configurationOwnerFixture('collaboration-workflow', async (_component, input) => {
    if (input.action.endsWith('authoring-access')) return { contractVersion: 1, templateId: input.templateId, revision: input.templateId === fixed.manifest.id ? fixed.revision : 0, canView: true, canModify: !input.templateId.startsWith('builtin.') }
    if (input.action.endsWith('template.list')) {
      if (denyDirectory) throw Object.assign(new Error('Directory access denied'), { status: 403 })
      directoryCalls++
      assert.equal(input.limit, 20); assert.equal(input.versions, 'current')
      const records = current.filter(value => !input.query || value.manifest.title.includes(input.query))
      return { contractVersion: 1, templates: records.map(value => ({ template: { id: value.manifest.id, version: value.version }, title: value.manifest.title })), offset: 0, limit: 20, versions: 'current', hasMore: false }
    }
    if (input.action.endsWith('template.read')) {
      const value = [fixed, other].find(value => value.manifest.id === input.template.id && value.version === input.template.version)
      if (!value) throw Object.assign(new Error('Unknown fixed template'), { status: 404 })
      return { contractVersion: 1, template: { id: value.manifest.id, version: value.version }, revision: value.revision, seriesRevision: value.revision, source: value.source, manifest: value.manifest }
    }
    throw new Error('Undeclared browsing operation')
  })
  try {
    const assistant = workflowConfigurationAssistant(fixture.config)
    const basis = { kind: 'shared', source: fixed.source, manifest: fixed.manifest, expectedRevision: fixed.revision, template: { id: fixed.manifest.id, version: fixed.version, sourceSha256: fixed.manifest.source.sha256, manifestSha256: fixed.manifest.manifestSha256 } }
    const discussion = await fixture.launch(assistant.sessions, { scene: 'shared-template', templateId: fixed.manifest.id }, { basis })
    const port = (invocation: typeof discussion.invocation, source?: string) => ({ source: async () => { if (!source) throw new Error('Browse must not load source files'); return { source, validation: validateSource(source) } }, json: async () => { throw new Error('No local JSON read'); }, call: async (command: any, bound: any, commandId?: string) => assistant.execute(commandId!, command, bound, fixture.call) })
    const run = (id: string, values: Record<string, unknown> = {}) => executeWorkflowCli('cli.' + id, { ...values, context: JSON.stringify(discussion.invocation) }, port(discussion.invocation)) as Promise<any>
    current = [fixed, other]
    const listed = await run('shared-templates'); assert.equal(listed.status, 'ok'); assert.equal(directoryCalls, 1); assert.equal(listed.value.templates.length, 2)
    assert.equal((await run('shared-templates', { query: other.manifest.title })).value.templates[0].template.id, other.manifest.id)
    const details = await run('shared-template-read', { template: other.manifest.id, version: other.version, summary: true })
    assert.equal(details.status, 'ok'); assert.equal(details.value.source, undefined); assert.equal(details.value.manifest, undefined)
    assert.equal(details.value.title, other.manifest.title); assert.deepEqual(details.value.edges, other.manifest.edges)
    for (const node of other.manifest.nodes) {
      const actual = details.value.nodes.find((value: any) => value.id === node.id), standard = other.manifest.standards.find(value => value.id === node.standard.id && value.version === node.standard.version)!
      assert.equal(actual.title, node.title); assert.deepEqual(actual.roles, standard.roles); assert.deepEqual(actual.completion, standard.completion)
      assert.deepEqual(actual.inputs, standard.inputs); assert.deepEqual(actual.outputs, standard.outputs); assert.deepEqual(actual.inputBindings, node.inputs); assert.deepEqual(actual.configurationValues, node.configuration)
    }
    const full = await run('shared-template-read', { template: other.manifest.id, version: other.version }); assert.equal(full.value.source, other.source)
    const original = await run('shared-authoring-read'); assert.equal(original.value.authoring.basis.source, fixed.source); assert.equal(original.value.authoring.draft, null); assert.equal(original.value.editing, undefined)
    const context = fixture.plans.get(discussion.requestId).manifest.inlineContext.value.businessContext
    assert.deepEqual(context.operations.list.argv, ['business', 'workflow', 'shared', 'list', '--limit', '20', '--versions', 'current', '--json'])
    assert.ok(context.operations.detail.argv.includes('--summary'))
    await assert.rejects(assistant.execute('task-create', {}, discussion.invocation, fixture.call), /Unsupported template configuration command/)
    await assert.rejects(assistant.execute('shared-draft-save', {}, discussion.invocation, fixture.call), /invalid workflow authoring identifier/)
    await assert.rejects(assistant.execute('templates', {}, discussion.invocation, fixture.call), /authorized command/)
    await assert.rejects(assistant.execute('shared-template-publish', { action: 'shared.template.publish', scope: {} }, discussion.invocation, fixture.call), /Undeclared browsing operation/)
    await assert.rejects(assistant.execute('shared-templates', { action: 'shared.template.publish', scope: {} }, discussion.invocation, fixture.call), /authorized command/)
    await assert.rejects(assistant.execute('shared-templates', { action: 'shared.template.list', scope: { teamId: 'other' } }, discussion.invocation, fixture.call), /another scope/)
    denyDirectory = true; assert.equal((await run('shared-templates')).error.code, 'permission-denied'); denyDirectory = false
    const before = directoryCalls
    const receipt = fixture.receipts.get(discussion.requestId); receipt.start = 'unknown'
    assert.equal((await run('shared-templates')).status, 'rejected'); assert.equal(directoryCalls, before); receipt.start = 'started'
    await assert.rejects(assistant.execute('shared-templates', { action: 'shared.template.list', scope: {} }, { ...discussion.invocation, authority: { ...discussion.invocation.authority, subject: 'bob' } }, fixture.call), /account or service/)

    const definition = definitionOf(fixed.manifest); definition.id = 'writable-copy'
    const source = workflowSource(definition), validation = validateSource(source); if (!validation.valid) throw new Error('Invalid writable basis')
    const writable = await fixture.launch(assistant.sessions, { scene: 'shared-template', templateId: definition.id }, { basis: { kind: 'shared', source, manifest: validation.manifest, expectedRevision: 0 } })
    const changed = workflowSource({ ...definition, title: 'Changed current copy' })
    const values = { context: JSON.stringify(writable.invocation), 'source-file': '/work/current.ts', 'expected-revision': 0, 'operation-id': 'save-once', receipt: true }
    const writePort = port(writable.invocation, changed), committedCall = writePort.call
    writePort.call = async (...args) => { await committedCall(...args); throw new Error('Lost committed response') }
    assert.equal((await executeWorkflowCli('cli.shared-draft-save', values, writePort)).status, 'unknown')
    writePort.call = committedCall
    const replay = await executeWorkflowCli('cli.shared-draft-save', values, writePort) as any
    assert.equal(replay.status, 'ok'); assert.equal(replay.value.replayed, true); assert.equal(replay.value.draft.revision, 1)
    const currentDraft = await assistant.execute('shared-authoring-read', {}, writable.invocation, fixture.call) as any
    assert.equal(currentDraft.authoring.basis.manifest.id, definition.id); assert.equal(currentDraft.authoring.draft.manifest.title, 'Changed current copy')
    assert.equal(currentDraft.authoring.draft.revision, 1)
    await assert.rejects(assistant.execute('shared-draft-save', { operationId: 'retarget', expectedDraftRevision: 1, source: other.source, manifest: other.manifest }, writable.invocation, fixture.call), /original template identity/)

    const project = await fixture.launch(assistant.sessions, { scene: 'project-template', templateId: definition.id, teamId: 'team', projectId: 'project' }, { basis: { source, manifest: validation.manifest, expectedRevision: 0 } })
    const scope = (await assistant.sessions.permission(project.invocation, fixture.call)).scope
    assert.equal(scope.mode, 'default-context')
    assert.deepEqual(scope.defaultValues, { project: 'project', team: 'team' })
    assert.equal(scope.commands.find(command => command.commandId === 'templates')?.fixedValues?.project, 'project')
    const injected = scopedPluginCliValues(scope, 'collaboration-workflow', 'templates', {})
    assert.equal(injected.team, 'team'); assert.equal(injected.project, 'project')
    const overridden = scopedPluginCliValues(scope, 'collaboration-workflow', 'templates', { project: 'other' })
    assert.equal(overridden.team, 'team'); assert.equal(overridden.project, 'other')
    await assistant.execute('templates', { action: 'template.list', teamId: 'team', projectId: 'project', limit: 20, versions: 'current' }, project.invocation, fixture.call)
    await assert.rejects(assistant.execute('templates', { action: 'template.list', teamId: 'team', projectId: 'other', limit: 20 }, project.invocation, fixture.call), /original project/)
  } finally { await fixture.close() }
})

caseTest('configuration sessions keep on-disk workspace and lock paths well below Windows MAX_PATH without weakening locator or workspace verification', { category: 'unit', reason: 'Regression for Windows MAX_PATH (>260 char) spawn/lock failure: runs the real ConfigurationSessions store under a realistic ~95-char nested plugin dataDir and verifies compact cfg/<16>/<16>/<16>.{ws,json} paths, full 64-hex businessContextId contract, suffix-mutation rejection, workspace symlink rejection, account isolation and absence of legacy configuration-sessions fallback.' }, async () => {
  const { ConfigurationSessions } = await import('@icode-teams/internal-collab-ui/configuration-session')
  const { enterpriseCliContributions } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const { realpath, symlink } = await import('node:fs/promises')
  const { relative, sep } = await import('node:path')
  const base = await realpath(await mkdtemp(join(tmpdir(), 'cfg-path-')))
  const segments = ['Users', 'windows-long-profile', 'AppData', 'Local', 'iCodeTeams', 'data', 'plugins', 'collaboration-workflow', 'data']
  let dataDir = base
  for (const segment of segments) {
    if (dataDir.length >= 90 && segment !== 'collaboration-workflow' && segment !== 'data') continue
    dataDir = join(dataDir, segment)
  }
  const businessUrl = 'https://service.example/', serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  let identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }, plans = new Map<string, any>()
  const call: CallClientPlugin = async (componentId, raw) => {
    const value = raw as any
    if (componentId === 'account-access' && value.action === 'request-identity') return identity
    if (componentId !== 'agent-management') throw new Error('Unexpected configuration dependency')
    if (value.action === 'work.instances') return { contractVersion: 1, instances: [{ owner, selected: true, capability: { status: 'supported' } }] }
    if (value.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'existing-role', model: 'existing-model' } }
    if (value.action === 'context.prepare') {
      plans.set(value.requestId, value.plan)
      return { contractVersion: 1, requestId: value.requestId, authority: value.expectedAuthority, owner, manifest: value.plan.manifest, preparation: 'prepared', context: 'not-loaded', start: 'not-started' }
    }
    throw new Error('Unexpected native action')
  }
  const config: any = { dataDir, businessUrl, device: { nodeId: 'local-device', pending: false }, resources: { skills: async () => [{ artifact: { name: 'teams-configuration', componentId: 'skill-teams-configuration', version: '1.0.0', files: [{ path: 'SKILL.md', sha256: 'a'.repeat(64) }] } }] } }
  const sessions = new ConfigurationSessions('enterprise-connections', config, async () => ({
    title: '企业连接', summary: '本次处理当前账号的企业连接。', canModify: true, canLaunch: true, canView: true,
    capability: { contractVersion: 1, capability: 'enterprise-connections.directory', guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] }, commands: [{ componentId: 'enterprise-connections', commandId: 'connection-list', bindInvocation: true }] },
  }), enterpriseCliContributions)
  const target = { scene: 'enterprise-connections' }, requestId = randomUUID()
  try {
    await sessions.handle({ action: 'assistant.session.prepare', target, requestId }, call)
    const plan = plans.get(requestId)
    assert.match(plan.businessContextId, /^[a-f0-9]{64}\.[a-f0-9-]{36}$/i)
    assert.equal(plan.businessContextId, createHash('sha256').update(JSON.stringify(target)).digest('hex') + '.' + requestId)
    const resolved = await sessions.handle({ action: 'context.directory.resolve', businessContextId: plan.businessContextId, bindingId: plan.directory.bindingId, expectedRevision: 1, expectedIdentity: identity }, call) as { root: string; valid: boolean }
    assert.equal(resolved.valid, true)
    const resolvedDataDir = await realpath(dataDir)
    const relWorkspace = relative(resolvedDataDir, resolved.root)
    assert.match(relWorkspace, /^cfg[\\/][a-f0-9]{16}[\\/][a-f0-9]{16}[\\/][a-f0-9]{16}\.ws$/)
    assert.equal(relWorkspace.length, 57)
    const [authorityDir] = await readdir(join(resolvedDataDir, 'cfg'))
    const [targetDir] = await readdir(join(resolvedDataDir, 'cfg', authorityDir))
    const sessionDir = join(resolvedDataDir, 'cfg', authorityDir, targetDir)
    const entries = await readdir(sessionDir)
    const recordFile = entries.find(name => /^[a-f0-9]{16}\.json$/.test(name))!
    assert.ok(recordFile)
    const recordPath = join(sessionDir, recordFile)
    const lockPath = recordPath + '.lock'
    const prepareLockPath = join(sessionDir, '.prepare.lock')
    const realisticWindowsDataDir = 'C:\\Users\\administrator-profile\\AppData\\Local\\iCodeTeams\\data\\plugins\\collaboration-workflow\\data'
    assert.ok(realisticWindowsDataDir.length >= 90)
    assert.ok((realisticWindowsDataDir + sep + relWorkspace).length < 200)
    assert.ok((realisticWindowsDataDir + sep + relative(resolvedDataDir, lockPath)).length < 200)
    assert.ok((realisticWindowsDataDir + sep + relative(resolvedDataDir, prepareLockPath)).length < 200)
    if (resolvedDataDir.length <= 120) {
      assert.ok(resolved.root.length < 200)
      assert.ok(lockPath.length < 200)
      assert.ok(prepareLockPath.length < 200)
    }
    const topEntries = await readdir(resolvedDataDir)
    assert.deepEqual(topEntries, ['cfg'])
    const tailFlip = plan.businessContextId.slice(0, 20) + (plan.businessContextId[20] === 'a' ? 'b' : 'a') + plan.businessContextId.slice(21)
    await assert.rejects(sessions.handle({ action: 'context.directory.resolve', businessContextId: tailFlip, bindingId: plan.directory.bindingId, expectedRevision: 1, expectedIdentity: identity }, call), /not found/)
    await assert.rejects(sessions.handle({ action: 'context.authorize', businessContextId: tailFlip, requestId }, call), /not found/)
    identity = { ...identity, subject: 'bob' }
    await assert.rejects(sessions.handle({ action: 'context.directory.resolve', businessContextId: plan.businessContextId, bindingId: plan.directory.bindingId, expectedRevision: 1, expectedIdentity: identity }, call), /not found/)
    const bobRequestId = randomUUID()
    await sessions.handle({ action: 'assistant.session.prepare', target, requestId: bobRequestId }, call)
    assert.equal((await readdir(join(resolvedDataDir, 'cfg'))).length, 2)
    identity = { ...identity, subject: 'alice' }
    const decoy = join(base, 'decoy')
    await mkdir(decoy, { recursive: true })
    await rm(resolved.root, { recursive: true, force: true })
    await symlink(decoy, resolved.root, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(sessions.handle({ action: 'context.directory.resolve', businessContextId: plan.businessContextId, bindingId: plan.directory.bindingId, expectedRevision: 1, expectedIdentity: identity }, call), /workspace changed/)
  } finally { await rm(base, { recursive: true, force: true }) }
})

caseTest('configuration sessions dispatch context.load in background with 300s timeout and surface explicit failures through get polling', {
  category: 'unit', reason: 'Verifies async hostDispatch start returns starting:true immediately, deduplicates concurrent start/get calls, commits the started receipt on completion, and surfaces explicit diagnostics if background context.load fails.',
}, async () => {
  const { ConfigurationSessions } = await import('@icode-teams/internal-collab-ui/configuration-session')
  const { enterpriseCliContributions } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const base = await mkdtemp(join(tmpdir(), 'teams-config-async-start-'))
  const dataDir = join(base, 'data'), businessUrl = 'http://business.invalid:45840'
  const serviceBindingId = 'sha256:' + createHash('sha256').update(new URL(businessUrl).href).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', environment: 'local', instanceId: '/bin/icode' }
  const plans = new Map<string, any>()
  const dispatchCalls: Array<{ target: string; input: any; timeoutMs?: number }> = []
  let releaseLoad!: (value: unknown) => void
  let rejectLoad!: (error: Error) => void
  let loadMode: 'resolve' | 'reject' = 'resolve'
  const receipts = new Map<string, any>()
  const call: any = async (target: string, value: any) => {
    if (target === 'account-access' && value.action === 'request-identity') return identity
    if (target === 'agent-management') {
      if (value.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, capability: { status: 'supported' }, owner }] }
      if (value.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'Code', model: 'default' } }
      if (value.action === 'context.prepare') {
        plans.set(value.requestId, value.plan)
        const prepared = { contractVersion: 1, requestId: value.requestId, authority: value.expectedAuthority, owner, manifest: value.plan.manifest, preparation: 'prepared', context: 'not-loaded', start: 'not-started' }
        receipts.set(value.requestId, prepared)
        return prepared
      }
      if (value.action === 'context.get') return receipts.get(value.requestId)
      if (value.action === 'context.load') throw new Error('context.load must use hostDispatch when available, not synchronous dependency call')
    }
    throw new Error(`Unexpected call: ${target}.${value?.action}`)
  }
  const config: any = {
    dataDir, businessUrl, device: { nodeId: 'local-device', pending: false },
    resources: { skills: async () => [{ artifact: { name: 'teams-configuration', componentId: 'skill-teams-configuration', version: '1.0.0', files: [{ path: 'SKILL.md', sha256: 'a'.repeat(64) }] } }] },
    dependencies: { call },
    dispatch: {
      call: (target: string, input: any, options?: { timeoutMs?: number; signal?: AbortSignal }) => {
        dispatchCalls.push({ target, input, timeoutMs: options?.timeoutMs })
        return new Promise((resolve, reject) => {
          releaseLoad = resolve
          rejectLoad = reject
          if (loadMode === 'reject') setTimeout(() => rejectLoad(new Error('Simulated iCode preparation timeout')), 5)
        })
      },
    },
  }
  const sessions = new ConfigurationSessions('enterprise-connections', config, async () => ({
    title: '企业连接', summary: '本次处理当前账号的企业连接。', canModify: true, canLaunch: true, canView: true,
    capability: { contractVersion: 1, capability: 'enterprise-connections.directory', guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] }, commands: [{ componentId: 'enterprise-connections', commandId: 'connection-list', bindInvocation: true }] },
  }), enterpriseCliContributions)
  const target = { scene: 'enterprise-connections' }
  try {
    const req1 = randomUUID()
    await sessions.handle({ action: 'assistant.session.prepare', target, requestId: req1 }, call)
    const started = await sessions.handle({ action: 'assistant.session.start', target, requestId: req1 }, call) as any
    assert.equal(started.starting, true)
    assert.equal(started.start, 'unknown')
    assert.equal(dispatchCalls.length, 1)
    assert.equal(dispatchCalls[0].target, 'agent-management')
    assert.equal(dispatchCalls[0].input.action, 'context.load')
    assert.equal(dispatchCalls[0].timeoutMs, 300_000)

    const dupStart = await sessions.handle({ action: 'assistant.session.start', target, requestId: req1 }, call) as any
    const inFlightGet = await sessions.handle({ action: 'assistant.session.get', target, requestId: req1 }, call) as any
    assert.equal(dupStart.starting, true)
    assert.equal(inFlightGet.starting, true)
    assert.equal(dispatchCalls.length, 1)

    const pollUntilSettled = async (requestId: string) => {
      const deadline = Date.now() + 2000
      for (;;) {
        const result = await sessions.handle({ action: 'assistant.session.get', target, requestId }, call) as any
        if (!result.starting || Date.now() >= deadline) return result
        await new Promise(resolve => setTimeout(resolve, 15))
      }
    }

    const loadedReceipt = {
      contractVersion: 1, requestId: req1, authority: dispatchCalls[0].input.expectedAuthority, owner,
      manifest: plans.get(req1).manifest, preparation: 'prepared', context: 'loaded', start: 'started',
      native: { sessionId: 'sess-async-1', cwd: join(dataDir, 'ws') },
    }
    receipts.set(req1, loadedReceipt)
    releaseLoad(loadedReceipt)

    const completed = await pollUntilSettled(req1)
    assert.equal(completed.starting, undefined)
    assert.equal(completed.start, 'started')
    assert.equal(completed.context, 'loaded')
    assert.equal(completed.native?.sessionId, 'sess-async-1')

    loadMode = 'reject'
    const req2 = randomUUID()
    await sessions.handle({ action: 'assistant.session.prepare', target, requestId: req2 }, call)
    const starting2 = await sessions.handle({ action: 'assistant.session.start', target, requestId: req2 }, call) as any
    assert.equal(starting2.starting, true)
    const failedGet = await pollUntilSettled(req2)
    assert.equal(failedGet.starting, undefined)
    assert.equal(failedGet.start, 'unknown')
    assert.match(failedGet.diagnostic ?? '', /Simulated iCode preparation timeout/)
  } finally {
    sessions.dispose()
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('sealed configuration sessions skip redundant template reads while preserving live access and transact TOCTOU checks', {
  category: 'unit',
  reason: 'Verifies workflowConfigurationAssistant skips redundant template.read on already-sealed original sessions and ConfigurationSessions.transact retains lock-held before/after checks without an extra pre-lock authorize call.',
}, async () => {
  const { workflowConfigurationAssistant } = await import('../../../domain/collaboration-workflow/src/client/assistant.js')
  const { initialTaskTemplates } = await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js')
  const { definitionOf, workflowSource } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const { validateSource } = await import('../../../domain/collaboration-workflow/src/shared/validate.js')
  const fixed = initialTaskTemplates[0]
  let accessCalls = 0, templateReads = 0, canModify = true
  const fixture = await configurationOwnerFixture('collaboration-workflow', async (_component, input) => {
    if (input.action === 'shared.template.authoring-access') {
      accessCalls++
      return { contractVersion: 1, templateId: input.templateId, revision: fixed.revision, canView: true, canModify }
    }
    if (input.action === 'shared.template.read') {
      templateReads++
      return { contractVersion: 1, template: { id: fixed.manifest.id, version: fixed.version }, revision: fixed.revision, seriesRevision: fixed.revision, source: fixed.source, manifest: fixed.manifest }
    }
    throw new Error(`Unexpected action ${input.action}`)
  })
  try {
    const assistant = workflowConfigurationAssistant(fixture.config)
    const basis = { kind: 'shared', source: fixed.source, manifest: fixed.manifest, expectedRevision: fixed.revision, template: { id: fixed.manifest.id, version: fixed.version, sourceSha256: fixed.manifest.source.sha256, manifestSha256: fixed.manifest.manifestSha256 } }
    const launched = await fixture.launch(assistant.sessions, { scene: 'shared-template', templateId: fixed.manifest.id }, { basis })
    assert.ok(templateReads >= 1, 'initial preparation must verify published template basis')
    const readsAfterLaunch = templateReads
    const accessBeforeRead = accessCalls
    await assistant.execute('shared-authoring-read', {}, launched.invocation, fixture.call)
    assert.equal(templateReads, readsAfterLaunch, 'sealed session must not re-fetch fixed published template on authoring read')
    assert.ok(accessCalls > accessBeforeRead, 'sealed session must still check live authoring-access')

    const def = definitionOf(fixed.manifest)
    const nextSource = workflowSource({ ...def, title: 'Updated via transact' })
    const validated = validateSource(nextSource)
    if (!validated.valid) throw new Error('expected valid updated source')
    const accessBeforeTransact = accessCalls
    await assistant.sessions.transact(launched.invocation, fixture.call, async data => ({ data: { ...data, marker: 1 }, result: 'ok' }))
    assert.equal(templateReads, readsAfterLaunch, 'transact on sealed session must not re-fetch fixed published template')
    assert.equal(accessCalls - accessBeforeTransact, 2, 'transact must run lock-held before and after authorize checks without an extra pre-lock authorize call')

    canModify = false
    await assert.rejects(
      assistant.sessions.transact(launched.invocation, fixture.call, async data => ({ data, result: 'denied' })),
      /cannot modify/,
    )
  } finally { await fixture.close() }
})

caseTest('configuration session abandon breaks unresolved deadlocks, refuses active or started sessions, and preserves human-readable model names', {
  category: 'unit',
  reason: 'Regression for P0-1 deadlock recovery and model display name: verifies assistant.session.abandon refuses starting or started+loaded sessions with 409, atomically marks unresolved deadlocked requests abandoned to unblock fresh creation while preserving history, and surfaces roleLabel/modelLabel from work.defaults without altering execution model IDs.',
}, async () => {
  const { ConfigurationSessions } = await import('@icode-teams/internal-collab-ui/configuration-session')
  const { enterpriseCliContributions } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const base = await mkdtemp(join(tmpdir(), 'teams-config-abandon-'))
  const dataDir = join(base, 'data'), businessUrl = 'http://business.invalid:45840'
  const serviceBindingId = 'sha256:' + createHash('sha256').update(new URL(businessUrl).href).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', environment: 'local', instanceId: '/bin/icode' }
  const modelHexId = 'eb72321e424044b796484e52a40e1101'
  const plans = new Map<string, any>()
  const receipts = new Map<string, any>()
  let releaseLoad!: (value: unknown) => void
  let loadBehavior: 'hold' | 'reject' | 'resolve' = 'hold'
  const call: any = async (target: string, value: any) => {
    if (target === 'account-access' && value.action === 'request-identity') return identity
    if (target === 'agent-management') {
      if (value.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, name: 'iCode 本机', capability: { status: 'supported' }, owner }] }
      if (value.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'Code', model: modelHexId, roleLabel: '代码助手', modelLabel: 'DeepSeek V4.1 Flash' } }
      if (value.action === 'context.prepare') {
        plans.set(value.requestId, value.plan)
        const prepared = { contractVersion: 1, requestId: value.requestId, authority: value.expectedAuthority, owner, manifest: value.plan.manifest, preparation: 'prepared', context: 'not-loaded', start: 'not-started' }
        receipts.set(value.requestId, prepared)
        return prepared
      }
      if (value.action === 'context.get') return receipts.get(value.requestId)
      if (value.action === 'context.load') {
        const started = { ...receipts.get(value.requestId), context: 'loaded', start: 'started', native: { sessionId: 'sess-' + value.requestId, cwd: join(dataDir, 'ws') } }
        receipts.set(value.requestId, started)
        return started
      }
    }
    throw new Error(`Unexpected call: ${target}.${value?.action}`)
  }
  const config: any = {
    dataDir, businessUrl, device: { nodeId: 'local-device', pending: false },
    resources: { skills: async () => [{ artifact: { name: 'teams-configuration', componentId: 'skill-teams-configuration', version: '1.0.0', files: [{ path: 'SKILL.md', sha256: 'a'.repeat(64) }] } }] },
    dependencies: { call },
    dispatch: {
      call: (_target: string, input: any) => new Promise((resolve, reject) => {
        if (loadBehavior === 'reject') {
          setTimeout(() => reject(new Error('Official Skill selection changed after the context request was prepared')), 5)
          return
        }
        if (loadBehavior === 'resolve') {
          const started = { ...receipts.get(input.requestId), context: 'loaded', start: 'started', native: { sessionId: 'sess-' + input.requestId, cwd: join(dataDir, 'ws') } }
          receipts.set(input.requestId, started)
          resolve(started)
          return
        }
        releaseLoad = resolve
      }),
    },
  }
  const sessions = new ConfigurationSessions('enterprise-connections', config, async () => ({
    title: '企业连接', summary: '本次处理当前账号的企业连接。', canModify: true, canLaunch: true, canView: true,
    capability: { contractVersion: 1, capability: 'enterprise-connections.directory', guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] }, commands: [{ componentId: 'enterprise-connections', commandId: 'connection-list', bindInvocation: true }] },
  }), enterpriseCliContributions)
  const target = { scene: 'enterprise-connections' }
  try {
    const opts = await sessions.handle({ action: 'assistant.session.options', target }, call) as any
    assert.equal(opts.environment.roleName, '代码助手')
    assert.equal(opts.environment.modelName, 'DeepSeek V4.1 Flash')
    assert.equal(opts.environment.modelId, modelHexId)

    const req1 = randomUUID()
    const prepared1 = await sessions.handle({ action: 'assistant.session.prepare', target, requestId: req1 }, call) as any
    assert.equal(plans.get(req1).configuration.model, modelHexId)
    assert.equal(prepared1.modelName, 'DeepSeek V4.1 Flash')
    assert.equal(prepared1.roleName, '代码助手')
    assert.equal(prepared1.canAbandon, true)

    const starting1 = await sessions.handle({ action: 'assistant.session.start', target, requestId: req1 }, call) as any
    assert.equal(starting1.starting, true)
    assert.equal(starting1.canAbandon, undefined)
    await assert.rejects(
      sessions.handle({ action: 'assistant.session.abandon', target, requestId: req1 }, call),
      (error: any) => error?.status === 409 && /仍在后台启动中/.test(error.message),
    )

    const loaded1 = { ...receipts.get(req1), context: 'loaded', start: 'started', native: { sessionId: 'sess-1', cwd: join(dataDir, 'ws') } }
    receipts.set(req1, loaded1)
    releaseLoad(loaded1)
    for (let i = 0; i < 40; i++) {
      const state = await sessions.handle({ action: 'assistant.session.get', target, requestId: req1 }, call) as any
      if (!state.starting) { assert.equal(state.start, 'started'); assert.equal(state.canAbandon, undefined); break }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await assert.rejects(
      sessions.handle({ action: 'assistant.session.abandon', target, requestId: req1 }, call),
      (error: any) => error?.status === 409 && /已启动完成/.test(error.message),
    )

    loadBehavior = 'reject'
    const req2 = randomUUID()
    await sessions.handle({ action: 'assistant.session.prepare', target, requestId: req2 }, call)
    await sessions.handle({ action: 'assistant.session.start', target, requestId: req2 }, call)
    let deadlocked: any
    for (let i = 0; i < 40; i++) {
      deadlocked = await sessions.handle({ action: 'assistant.session.get', target, requestId: req2 }, call)
      if (!deadlocked.starting) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(deadlocked.start, 'unknown')
    assert.equal(deadlocked.canAbandon, true)
    await assert.rejects(
      sessions.handle({ action: 'assistant.session.prepare', target, requestId: randomUUID() }, call),
      (error: any) => error?.status === 409 && /unresolved/.test(error.message),
    )

    const abandoned = await sessions.handle({ action: 'assistant.session.abandon', target, requestId: req2 }, call) as any
    assert.equal(abandoned.abandoned, true)
    assert.equal(abandoned.start, 'failed')
    assert.equal(abandoned.canAbandon, undefined)
    assert.equal(abandoned.diagnostic, '已由用户放弃该未决配置请求')
    const abandonedAgain = await sessions.handle({ action: 'assistant.session.abandon', target, requestId: req2 }, call) as any
    assert.equal(abandonedAgain.abandoned, true)
    await assert.rejects(sessions.handle({ action: 'assistant.session.start', target, requestId: req2 }, call), (e: any) => e?.status === 409)
    await assert.rejects(sessions.handle({ action: 'assistant.session.prepare', target, requestId: req2 }, call), (e: any) => e?.status === 409)

    loadBehavior = 'resolve'
    const req3 = randomUUID()
    const prepared3 = await sessions.handle({ action: 'assistant.session.prepare', target, requestId: req3 }, call) as any
    assert.equal(prepared3.requestId, req3)
    assert.equal(prepared3.preparation, 'prepared')
    const list = await sessions.handle({ action: 'assistant.session.list', target }, call) as any
    assert.equal(list.sessions.length, 3)
    assert.equal(list.sessions.find((item: any) => item.requestId === req2).abandoned, true)
  } finally {
    sessions.dispose()
    await rm(base, { recursive: true, force: true })
  }
})

caseTest('node launch CLI resolves material defaults, accepts explicit targets and preserves original authority', {
  category: 'unit',
  reason: 'Verifies end-to-end bound CLI scope resolution, manifest cliScopeResolver alignment, task material list/upload/complete/publish/link execution with launch defaults, explicit target overrides, and retained original invocation authority.',
}, async t => {
  const { resolvePluginCliCommand, resolvePluginCliScope, pluginCliInventory } = await import('../../../../framework/client/plugins/src/cli-commands.js')
  const { taskAssistantCliResolver } = await import('../../../domain/team-collaboration/src/assistant-contributions.js')
  const { taskMaterialCli, taskMaterialCliCall, taskMaterialCliCommand } = await import('../../../domain/team-collaboration/src/client/task-materials.js')
  const { taskConfigurationCli } = await import('../../../domain/team-collaboration/src/client/task-configuration-cli.js')
  const { projectWorkCliContributions } = await import('../../../domain/team-collaboration/src/client/project-work-cli.js')
  const { taskExtensionCli } = await import('../../../domain/team-collaboration/src/client/task-extension-cli.js')
  const { projectCliContributions } = await import('../../../foundation/project-management/src/client/cli.js')
  const { teamCliContributions } = await import('../../../foundation/team-groups/src/client/cli.js')
  const { collaborationCommands } = await import('../../../domain/collaboration-workflow/src/client/cli.js')
  const { dataPlatformCliContributions } = await import('../../../domain/data-platform/src/client/cli.js')
  const { sessionManagementCliContributions } = await import('../../../domain/session-management/src/client/cli.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')

  const rawManifest = JSON.parse(await readFile(new URL('../../../domain/team-collaboration/manifest.json', import.meta.url), 'utf8')).client
  assert.deepEqual(rawManifest.cliScopeResolver, taskAssistantCliResolver)
  const expectedMaterialIds = ['task-material-upload', 'task-material-download', 'task-material-deliver', 'task-material-reference', 'task-material-complete', 'task-material-publish', 'task-material-link', 'task-material-get', 'task-material-list']
  for (const commandId of expectedMaterialIds) {
    assert.ok(taskAssistantCliResolver.commands.some((ref: { componentId: string; commandId: string }) => ref.componentId === 'team-collaboration' && ref.commandId === commandId), `missing resolver command: ${commandId}`)
  }

  const businessUrl = 'https://service.example/'
  const serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  const invocation = checkedWorkInvocationContext({
    contractVersion: 1,
    componentId: 'team-collaboration',
    scope: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-analysis' },
    authority: { subject: identity.subject, serviceBindingId },
    source: { sessionId: 'native-1', cwd: '/private/task', owner },
    locator: { componentId: 'team-collaboration', requestId: 'req-1' },
  })
  const contextManifest = {
    contractVersion: 1,
    packageId: 'req-1',
    version: 'fixed',
    cliCapability: taskAssistantSessionScope(invocation.scope),
    inlineContext: { version: 'fixed', value: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-analysis' } },
    materials: [],
  }
  const receipt = {
    contractVersion: 1,
    requestId: 'req-1',
    authority: { subject: 'alice', serviceBinding: businessUrl, deviceId: 'local' },
    start: 'started',
    context: 'loaded',
    native: { sessionId: 'native-1', cwd: '/private/task' },
    owner,
    manifest: contextManifest,
    manifestSha256: 'b'.repeat(64),
  }
  const teamManifest = {
    ...rawManifest,
    version: '2.0.0',
    cliCommands: [...taskKernelCliContributions, ...taskConfigurationCli, ...projectWorkCliContributions, ...taskMaterialCli, ...taskExtensionCli],
    cliScopeResolver: taskAssistantCliResolver,
  }
  const projectManifest = {
    ...JSON.parse(await readFile(new URL('../../../foundation/project-management/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.0.9',
    cliCommands: projectCliContributions,
  }
  const teamGroupsManifest = {
    ...JSON.parse(await readFile(new URL('../../../foundation/team-groups/manifest.json', import.meta.url), 'utf8')).client,
    version: '2.0.4',
    cliCommands: teamCliContributions,
  }
  const workflowManifest = {
    ...JSON.parse(await readFile(new URL('../../../domain/collaboration-workflow/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.0.40',
    cliCommands: collaborationCommands,
  }
  const dataPlatformManifest = {
    ...JSON.parse(await readFile(new URL('../../../domain/data-platform/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.1.30',
    cliCommands: dataPlatformCliContributions,
  }
  const sessionManagementManifest = {
    ...JSON.parse(await readFile(new URL('../../../domain/session-management/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.0.0',
    cliCommands: sessionManagementCliContributions,
  }
  const allManifests = [teamManifest, projectManifest, teamGroupsManifest, workflowManifest, dataPlatformManifest, sessionManagementManifest]
  const resolveCall: CallClientPlugin = async (componentId, raw) => {
    const input = raw as any
    if (componentId === 'account-access' && input.action === 'request-identity') return identity
    if (componentId === 'account-access' && input.action === 'invoke-bound' && input.input.action === 'task.continuation.get') return { plan: { manifest: contextManifest } }
    if (componentId === 'agent-management' && input.action === 'context.get') return receipt
    throw new Error(`unexpected scope call: ${componentId}:${input.action}`)
  }
  const scopeConfig = { businessUrl, device: { nodeId: 'local', bind: async () => ({}) } }
  const resolvedScope = await resolvePluginCliScope(
    allManifests,
    { componentId: 'team-collaboration', reference: { invocation } },
    async (componentId, input) => {
      assert.equal(componentId, 'team-collaboration')
      return resolveTaskAssistantScope((input as { reference: unknown }).reference, resolveCall, scopeConfig)
    },
  )
  assert.ok(resolvedScope)
  const scopedInventory = scopedPluginCliInventory(pluginCliInventory(allManifests), resolvedScope)
  for (const commandId of expectedMaterialIds) {
    const cmd = scopedInventory.find(item => item.componentId === 'team-collaboration' && item.id === commandId)
    assert.ok(cmd, `scoped inventory must expose ${commandId}`)
    assert.equal(cmd.definition.options?.find(opt => opt.name === 'context')?.required ?? false, false)
  }
  for (const commandId of ['sessions-project-list', 'sessions-project-get', 'sessions-project-claim', 'sessions-project-fork-prepare']) {
    assert.ok(scopedInventory.some(item => item.componentId === 'session-management' && item.id === commandId), `scoped inventory must expose session-management/${commandId}`)
    assert.equal(scopedInventory.some(item => item.componentId === 'data-platform' && item.id === commandId), false, `data-platform must not own ${commandId}`)
  }

  const tempRoot = await mkdtemp(join(tmpdir(), 'bound-material-cli-'))
  const carrier = observedTestContext('bound-material-cli')
  t.after(async () => { await carrier.context.fiber.dispose(); await rm(tempRoot, { recursive: true, force: true }) })
  const prdPath = join(tempRoot, 'prd.md')
  const prdBytes = Buffer.from('# PRD\n\nRequirement baseline for deliverable.\n', 'utf8')
  const prdSha = createHash('sha256').update(prdBytes).digest('hex')
  await writeFile(prdPath, prdBytes)

  const forwardedCommands: Array<{ command: any; invocation: any }> = []
  let uploadedBytesCount = 0
  let downloadCalls = 0
  const releasedDownloads: string[] = []
  const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])
  const binarySha = createHash('sha256').update(binaryBytes).digest('hex')
  const oversizedTextSize = 300 * 1024
  const publishedMaterials: Record<string, any> = {
    'prd-doc:1': {
      materialId: 'prd-doc',
      version: 1,
      name: 'analysis-prd.md',
      kind: 'file',
      state: 'published',
      createdBy: 'alice',
      createdAt: '2026-11-27T00:00:00Z',
      publishedAt: '2026-11-27T00:01:00Z',
      file: { contentType: 'text/markdown', sizeBytes: prdBytes.length, sha256: prdSha },
      sourcePath: 'docs/prd.md',
    },
    'binary-asset:1': {
      materialId: 'binary-asset',
      version: 1,
      name: 'arch.png',
      kind: 'file',
      state: 'published',
      createdBy: 'alice',
      createdAt: '2026-11-27T00:00:00Z',
      publishedAt: '2026-11-27T00:01:00Z',
      file: { contentType: 'image/png', sizeBytes: binaryBytes.length, sha256: binarySha },
    },
    'huge-log:1': {
      materialId: 'huge-log',
      version: 1,
      name: 'huge.log',
      kind: 'file',
      state: 'published',
      createdBy: 'alice',
      createdAt: '2026-11-27T00:00:00Z',
      publishedAt: '2026-11-27T00:01:00Z',
      file: { contentType: 'text/plain', sizeBytes: oversizedTextSize, sha256: 'c'.repeat(64) },
    },
    'ext-url:1': {
      materialId: 'ext-url',
      version: 1,
      name: 'External Spec',
      kind: 'url',
      state: 'published',
      createdBy: 'alice',
      createdAt: '2026-11-27T00:00:00Z',
      publishedAt: '2026-11-27T00:01:00Z',
      url: 'https://example.com/spec',
    },
  }
  const forward = async (command: any, boundInvocation?: any) => {
    forwardedCommands.push({ command, invocation: boundInvocation })
    if (command.action === 'task.material.list') return { contractVersion: 1, materials: Object.values(publishedMaterials), links: [], nextCursor: null, hasMore: false }
    if (command.action === 'task.material.get') {
      const found = publishedMaterials[`${command.input.materialId}:${command.input.version}`]
      if (!found) throw Object.assign(new Error('Task material version not found'), { status: 404 })
      return { contractVersion: 1, material: found, links: [] }
    }
    if (command.action === 'task.material.prepare') {
      return {
        contractVersion: 1,
        material: {
          materialId: command.input.materialId,
          version: command.input.version,
          name: command.input.name,
          kind: 'file',
          state: 'upload-pending',
          createdBy: 'alice',
          createdAt: '2026-11-27T00:00:00Z',
          file: { contentType: command.input.contentType, sizeBytes: command.input.sizeBytes, sha256: command.input.sha256 },
          ...(command.input.sourcePath ? { sourcePath: command.input.sourcePath } : {}),
        },
      }
    }
    if (command.action === 'task.material.complete') return { contractVersion: 1, operationId: command.operationId, material: { materialId: command.input.materialId, version: command.input.version, state: 'ready' } }
    if (command.action === 'task.material.publish') return { contractVersion: 1, operationId: command.operationId, material: { materialId: command.input.materialId, version: command.input.version, state: 'published' }, changeSequence: 2 }
    if (command.action === 'task.material.link') {
      return {
        contractVersion: 1,
        operationId: command.operationId,
        material: { materialId: command.input.materialId, version: command.input.version, state: 'published' },
        link: { ...command.input, createdBy: 'alice', createdAt: '2026-11-27T00:00:00Z' },
        changeSequence: 3,
      }
    }
    throw new Error(`unexpected material forward: ${command.action}`)
  }
  const uploadPlugin: CallClientPlugin = async (componentId, raw) => {
    assert.equal(componentId, 'account-access')
    const req = raw as any
    if (req.action === 'request-identity') return identity
    if (req.action === 'content.transfer.upload') {
      assert.deepEqual(req.expectedIdentity, identity)
      assert.deepEqual(req.reference, { kind: 'task-material', scope: { projectId: 'proj-1', taskId: 'task-1' }, materialId: 'prd-doc', version: 1 })
      assert.equal(req.sha256, prdSha)
      uploadedBytesCount = req.sizeBytes
      return { uploaded: true, sizeBytes: req.sizeBytes, sha256: req.sha256 }
    }
    if (req.action === 'content.transfer.download') {
      downloadCalls++
      assert.deepEqual(req.expectedIdentity, identity)
      assert.equal(req.componentId, 'team-collaboration-server')
      const downloadId = randomUUID()
      const stagedPath = join(tempRoot, `cache-${downloadId}.bin`)
      const bytes = req.reference.materialId === 'binary-asset' ? binaryBytes : prdBytes
      await writeFile(stagedPath, bytes)
      return { downloadId, path: stagedPath, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    }
    if (req.action === 'content.release') {
      releasedDownloads.push(req.downloadId)
      await rm(join(tempRoot, `cache-${req.downloadId}.bin`), { force: true })
      return { released: true }
    }
    throw new Error(`unexpected upload plugin call: ${req.action}`)
  }

  const runBoundMaterial = async (commandId: string, values: Record<string, unknown>) => {
    const resolved = resolvePluginCliCommand(allManifests, { componentId: 'team-collaboration', commandId, values }, resolvedScope)
    return taskMaterialCliCall(carrier.context, resolved.input, forward, uploadPlugin)
  }

  const listed = await runBoundMaterial('task-material-list', { input: JSON.stringify({ input: { limit: 20 } }) })
  assert.equal(listed.status, 'ok')
  assert.deepEqual(forwardedCommands.at(-1)?.command, { contractVersion: 1, action: 'task.material.list', scope: { projectId: 'proj-1', taskId: 'task-1' }, input: { limit: 20 } })
  assert.deepEqual(forwardedCommands.at(-1)?.invocation?.scope, invocation.scope)

  const uploaded = await runBoundMaterial('task-material-upload', {
    'operation-id': 'op-up-1',
    input: JSON.stringify({ materialId: 'prd-doc', version: 1, path: prdPath, contentType: 'text/markdown' }),
  })
  assert.equal(uploaded.status, 'ok')
  assert.equal((uploaded.value as any).transfer, 'uploaded')
  assert.equal(uploadedBytesCount, prdBytes.length)
  const beforeInvalidSource = forwardedCommands.length
  const invalidSource = await runBoundMaterial('task-material-upload', {
    'operation-id': 'op-invented-source',
    input: JSON.stringify({ materialId: 'invented', version: 1, path: prdPath, contentType: 'text/markdown', sourcePath: 'docs/invented.md' }),
  })
  assert.equal(invalidSource.status, 'rejected')
  assert.equal(forwardedCommands.length, beforeInvalidSource, 'bound CLI must reject invented repository metadata before forwarding')

  const completed = await runBoundMaterial('task-material-complete', {
    'operation-id': 'op-cmp-1',
    input: JSON.stringify({ input: { materialId: 'prd-doc', version: 1 } }),
  })
  assert.equal(completed.status, 'ok')
  assert.equal((completed.value as any).material.state, 'ready')

  const published = await runBoundMaterial('task-material-publish', {
    'operation-id': 'op-pub-1',
    input: JSON.stringify({ input: { materialId: 'prd-doc', version: 1 } }),
  })
  assert.equal(published.status, 'ok')
  assert.equal((published.value as any).material.state, 'published')

  const linked = await runBoundMaterial('task-material-link', {
    'operation-id': 'op-lnk-1',
    input: JSON.stringify({ input: { materialId: 'prd-doc', version: 1, linkId: 'link-prd-1', roundId: 'round-1', resultId: 'res-1', resultVersion: 1, deliverableKey: 'prd' } }),
  })
  assert.equal(linked.status, 'ok')
  assert.equal((linked.value as any).link.nodeId, 'node-analysis', 'node-bound session pins nodeId automatically')
  assert.equal((linked.value as any).link.deliverableKey, 'prd')

  const beforeDeliverCount = forwardedCommands.length
  const delivered = await runBoundMaterial('task-material-deliver', {
    'operation-id': 'op-deliver-1',
    input: JSON.stringify({ materialId: 'prd-doc', version: 1, path: prdPath, contentType: 'text/markdown', roundId: 'round-1', resultId: 'res-1', resultVersion: 1, deliverableKey: 'prd' }),
  })
  assert.equal(delivered.status, 'ok')
  assert.deepEqual((delivered.value as any).completedStages, ['upload', 'complete', 'publish', 'link'])
  assert.equal((delivered.value as any).link.nodeId, 'node-analysis')
  assert.equal((delivered.value as any).link.deliverableKey, 'prd')
  const deliverSeq = forwardedCommands.slice(beforeDeliverCount).map(item => [item.command.action, item.command.operationId])
  assert.deepEqual(deliverSeq, [
    ['task.material.prepare', 'op-deliver-1:upload'],
    ['task.material.complete', 'op-deliver-1:complete'],
    ['task.material.publish', 'op-deliver-1:publish'],
    ['task.material.link', 'op-deliver-1:link'],
  ])
  const deliverFailAtPublish = await taskMaterialCliCall(
    carrier.context,
    resolvePluginCliCommand(allManifests, {
      componentId: 'team-collaboration',
      commandId: 'task-material-deliver',
      values: { 'operation-id': 'op-deliver-fail', input: JSON.stringify({ materialId: 'prd-doc', version: 1, path: prdPath, contentType: 'text/markdown', roundId: 'round-1' }) },
    }, resolvedScope).input,
    async (command, boundInvocation) => {
      if (command.action === 'task.material.publish') throw Object.assign(new Error('Publish denied by role'), { status: 403 })
      return forward(command, boundInvocation)
    },
    uploadPlugin,
  )
  assert.equal(deliverFailAtPublish.status, 'rejected')
  assert.equal(deliverFailAtPublish.error.code, 'permission-denied')
  assert.match(deliverFailAtPublish.error.message, /stage "publish"/)
  assert.match(deliverFailAtPublish.error.message, /completed: upload, complete/)
  assert.match(deliverFailAtPublish.error.message, /op-deliver-fail:publish/)

  const inlinePrd = await runBoundMaterial('task-material-download', { material: 'prd-doc', version: 1 })
  assert.equal(inlinePrd.status, 'ok')
  assert.equal((inlinePrd.value as any).encoding, 'utf-8')
  assert.equal((inlinePrd.value as any).text, prdBytes.toString('utf8'))
  assert.equal((inlinePrd.value as any).sha256, prdSha)
  assert.equal((inlinePrd.value as any).sizeBytes, prdBytes.length)

  const inlineLatest = await runBoundMaterial('task-material-download', { material: 'prd-doc' })
  assert.equal(inlineLatest.status, 'ok')
  assert.equal((inlineLatest.value as any).text, prdBytes.toString('utf8'))

  const callsBeforeRefusals = downloadCalls
  const binaryRefused = await runBoundMaterial('task-material-download', { material: 'binary-asset', version: 1 })
  assert.equal(binaryRefused.status, 'rejected')
  assert.equal(binaryRefused.error.code, 'invalid-input')
  assert.match(binaryRefused.error.message, /pass --output <path>/)

  const oversizedRefused = await runBoundMaterial('task-material-download', { material: 'huge-log', version: 1 })
  assert.equal(oversizedRefused.status, 'rejected')
  assert.equal(oversizedRefused.error.code, 'invalid-input')
  assert.match(oversizedRefused.error.message, /pass --output <path>/)

  const urlRefused = await runBoundMaterial('task-material-download', { material: 'ext-url', version: 1 })
  assert.equal(urlRefused.status, 'rejected')
  assert.match(urlRefused.error.message, /external URL/)
  assert.equal(downloadCalls, callsBeforeRefusals, 'pre-download checks must reject without triggering content.download')

  const savedBinaryPath = join(tempRoot, 'saved', 'arch.png')
  const savedBinary = await runBoundMaterial('task-material-download', { material: 'binary-asset', version: 1, output: savedBinaryPath })
  assert.equal(savedBinary.status, 'ok')
  assert.equal((savedBinary.value as any).outputPath, savedBinaryPath)
  assert.equal((savedBinary.value as any).sizeBytes, binaryBytes.length)
  assert.equal((savedBinary.value as any).sha256, binarySha)
  assert.deepEqual(await readFile(savedBinaryPath), binaryBytes)
  assert.deepEqual(await readdir(join(tempRoot, 'saved')), ['arch.png'], 'atomic write leaves no temporary files behind')
  assert.equal(releasedDownloads.length, downloadCalls, 'every content.download receipt is released')

  const standaloneDownload = await taskMaterialCliCall(
    carrier.context,
    { action: 'task.material.download', values: { project: 'proj-1', task: 'task-1', material: 'prd-doc', version: 1 } },
    forward,
    uploadPlugin,
  )
  assert.equal(standaloneDownload.status, 'ok')
  assert.equal((standaloneDownload.value as any).text, prdBytes.toString('utf8'))

  assert.equal(
    resolvePluginCliCommand(allManifests, { componentId: 'team-collaboration', commandId: 'task-relation-add', values: { input: '{}', 'operation-id': 'op-1' } }, resolvedScope).componentId,
    'team-collaboration',
  )
  assert.equal(
    resolvePluginCliCommand(allManifests, { componentId: 'team-collaboration', commandId: 'unified-task-write', values: { kind: 'progress.append', 'operation-id': 'op-1', input: '{"input":{"roundId":"round-1","text":"x","requirementRevision":1,"flowRevision":1}}' } }, resolvedScope).componentId,
    'team-collaboration',
  )
  assert.throws(
    () => resolvePluginCliCommand(allManifests, { componentId: 'enterprise-connections', commandId: 'connection-connect', values: {} }, resolvedScope),
    (error: any) => error?.status === 403 && /unavailable in this scope/.test(error.message),
  )
  const restrictedScope = { ...resolvedScope, mode: 'restricted' as const }
  assert.throws(
    () => resolvePluginCliCommand(allManifests, { componentId: 'team-collaboration', commandId: 'unified-task-write', values: { kind: 'task.progress.append', 'operation-id': 'op-legacy', input: '{"input":{"text":"x"}}' } }, restrictedScope),
    (error: any) => error?.status === 403 && /outside the bound business capability/.test(error.message),
  )
  assert.throws(
    () => resolvePluginCliCommand(allManifests, { componentId: 'team-collaboration', commandId: 'task-material-list', values: { input: '{"input":{"limit":5}}', context: '{"forged":true}' } }, restrictedScope),
    (error: any) => error?.status === 403 && /differs from the bound capability: context/.test(error.message),
  )
  assert.throws(
    () => resolvePluginCliCommand(allManifests, { componentId: 'team-collaboration', commandId: 'task-material-download', values: { material: 'prd-doc', version: 1, context: '{"forged":true}' } }, restrictedScope),
    (error: any) => error?.status === 403 && /differs from the bound capability: context/.test(error.message),
  )

  const crossTask = await runBoundMaterial('task-material-list', { input: JSON.stringify({ scope: { projectId: 'proj-1', taskId: 'other-task' }, input: { limit: 5 } }) })
  assert.equal(crossTask.status, 'ok')
  assert.deepEqual(forwardedCommands.at(-1)?.command.scope,{projectId:'proj-1',taskId:'other-task'})
  assert.deepEqual(forwardedCommands.at(-1)?.invocation,invocation)
  const crossNode = await runBoundMaterial('task-material-link', {
    'operation-id':'op-cross-node', input:JSON.stringify({input:{materialId:'prd-doc',version:1,linkId:'link-design',nodeId:'design',roundId:'round-design'}}),
  })
  assert.equal(crossNode.status,'ok')
  assert.equal(forwardedCommands.at(-1)?.command.input.nodeId,'design')
  assert.deepEqual(forwardedCommands.at(-1)?.invocation,invocation)
  const parsed = taskMaterialCliCommand({action:'task.material.download',values:{context:JSON.stringify(invocation),project:'other-project',task:'other-task',material:'prd-doc',version:1}})
  if(parsed.action!=='task.material.download')throw new Error('expected download')
  assert.deepEqual(parsed.download.scope,{projectId:'other-project',taskId:'other-task'})
  assert.deepEqual(parsed.invocation,invocation)
  assert.throws(()=>taskMaterialCliCommand({action:'task.material.download',values:{context:JSON.stringify(invocation),project:'other-project',material:'prd-doc',version:1}}),/requires scope/)

})

caseTest('resolveTaskAssistantScope filters inactive optional plugin CLI grants while strictly enforcing required plugins', {
  category: 'unit',
  reason: 'Verifies offline or uninstalled optional plugins (session-management, data-platform) do not crash scopedPluginCliInventory in default-context or restricted modes for both task and project-work sessions, while missing required plugins still fail strictly.',
}, async () => {
  const { resolvePluginCliCommand, resolvePluginCliScope, pluginCliInventory } = await import('../../../../framework/client/plugins/src/cli-commands.js')
  const { taskAssistantCliResolver } = await import('../../../domain/team-collaboration/src/assistant-contributions.js')
  const { taskMaterialCli } = await import('../../../domain/team-collaboration/src/client/task-materials.js')
  const { taskConfigurationCli } = await import('../../../domain/team-collaboration/src/client/task-configuration-cli.js')
  const { projectWorkCliContributions } = await import('../../../domain/team-collaboration/src/client/project-work-cli.js')
  const { taskExtensionCli } = await import('../../../domain/team-collaboration/src/client/task-extension-cli.js')
  const { projectCliContributions } = await import('../../../foundation/project-management/src/client/cli.js')
  const { teamCliContributions } = await import('../../../foundation/team-groups/src/client/cli.js')
  const { collaborationCommands } = await import('../../../domain/collaboration-workflow/src/client/cli.js')
  const { dataPlatformCliContributions } = await import('../../../domain/data-platform/src/client/cli.js')
  const { sessionManagementCliContributions } = await import('../../../domain/session-management/src/client/cli.js')

  const makeComponents = (entries: Array<{ id: string; active: boolean }>) => ({
    getSnapshot: () => ({
      contractVersion: 1 as const,
      revision: 1,
      ready: true,
      components: entries.map(entry => ({ id: entry.id, type: 'feature' as const, version: '1.0.0', active: entry.active })),
    }),
    subscribe: () => () => {},
  })

  const rawManifest = JSON.parse(await readFile(new URL('../../../domain/team-collaboration/manifest.json', import.meta.url), 'utf8')).client
  const teamManifest = {
    ...rawManifest,
    version: '2.0.0',
    cliCommands: [...taskKernelCliContributions, ...taskConfigurationCli, ...projectWorkCliContributions, ...taskMaterialCli, ...taskExtensionCli],
    cliScopeResolver: taskAssistantCliResolver,
  }
  const projectManifest = {
    ...JSON.parse(await readFile(new URL('../../../foundation/project-management/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.0.9',
    cliCommands: projectCliContributions,
  }
  const teamGroupsManifest = {
    ...JSON.parse(await readFile(new URL('../../../foundation/team-groups/manifest.json', import.meta.url), 'utf8')).client,
    version: '2.0.4',
    cliCommands: teamCliContributions,
  }
  const workflowManifest = {
    ...JSON.parse(await readFile(new URL('../../../domain/collaboration-workflow/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.0.40',
    cliCommands: collaborationCommands,
  }
  const dataPlatformManifest = {
    ...JSON.parse(await readFile(new URL('../../../domain/data-platform/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.1.30',
    cliCommands: dataPlatformCliContributions,
  }
  const sessionManagementManifest = {
    ...JSON.parse(await readFile(new URL('../../../domain/session-management/manifest.json', import.meta.url), 'utf8')).client,
    version: '1.0.0',
    cliCommands: sessionManagementCliContributions,
  }

  const businessUrl = 'https://service.example/'
  const serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  const owner = { adapterId: 'chrys', instanceId: '/private/icode', environment: 'local' as const }
  const taskInvocation = checkedWorkInvocationContext({
    contractVersion: 1,
    componentId: 'team-collaboration',
    scope: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-1' },
    authority: { subject: identity.subject, serviceBindingId },
    source: { sessionId: 'native-task', cwd: '/private/task', owner },
    locator: { componentId: 'team-collaboration', requestId: 'req-opt-task' },
  })
  const workInvocation = checkedWorkInvocationContext({
    contractVersion: 1,
    componentId: 'team-collaboration',
    workId: 'work-1',
    scope: { projectId: 'proj-1' },
    authority: { subject: identity.subject, serviceBindingId },
    source: { sessionId: 'native-work', cwd: '/private/work', owner },
    locator: { componentId: 'team-collaboration', requestId: 'req-opt-work' },
  })
  const taskManifest = {
    contractVersion: 1,
    packageId: 'req-opt-task',
    version: 'fixed',
    cliCapability: taskAssistantSessionScope(taskInvocation.scope),
    inlineContext: { version: 'fixed', value: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-1' } },
    materials: [],
  }
  const taskReceipt = {
    contractVersion: 1,
    requestId: 'req-opt-task',
    authority: { subject: 'alice', serviceBinding: businessUrl, deviceId: 'local' },
    start: 'started',
    context: 'loaded',
    native: { sessionId: 'native-task', cwd: '/private/task' },
    owner,
    manifest: taskManifest,
    manifestSha256: 'd'.repeat(64),
  }
  const workReceipt = {
    contractVersion: 1,
    requestId: 'req-opt-work',
    requestSha256: 'e'.repeat(64),
    authority: { subject: 'alice', serviceBinding: businessUrl },
    localReference: { clientNodeId: 'local', requestId: 'req-opt-work' },
    intent: {
      projectId: 'proj-1',
      owner,
      business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [{ type: 'project-work', id: 'work-1' }] },
    },
    launch: 'confirmed',
    native: { sessionId: 'native-work', cwd: '/private/work' },
    context: { cliCapability: taskAssistantSessionScope({}) },
  }
  const resolveCall: CallClientPlugin = async (componentId, raw) => {
    const input = raw as any
    if (componentId === 'account-access' && input.action === 'request-identity') return identity
    if (componentId === 'account-access' && input.action === 'invoke-bound' && input.input.action === 'task.continuation.get') return { plan: { manifest: taskManifest } }
    if (componentId === 'account-access' && input.action === 'invoke-bound' && input.input.action === 'project.work.get') return { work: { actorId: 'alice', attempts: [{ requestId: 'req-opt-work', requestDigest: workReceipt.requestSha256 }] } }
    if (componentId === 'agent-management' && input.action === 'context.get') return taskReceipt
    if (componentId === 'agent-management' && input.action === 'work.get') return workReceipt
    throw new Error(`unexpected call ${componentId}:${input.action}`)
  }

  const requiredManifests = [teamManifest, projectManifest, teamGroupsManifest, workflowManifest]

  for (const scenario of [
    {
      name: 'session-management offline, data-platform active',
      components: makeComponents([{ id: 'session-management', active: false }, { id: 'data-platform', active: true }]),
      manifests: [...requiredManifests, dataPlatformManifest],
      expectSession: false,
      expectData: true,
    },
    {
      name: 'session-management active, data-platform absent',
      components: makeComponents([{ id: 'session-management', active: true }]),
      manifests: [...requiredManifests, sessionManagementManifest],
      expectSession: true,
      expectData: false,
    },
    {
      name: 'both optional plugins absent',
      components: makeComponents([]),
      manifests: requiredManifests,
      expectSession: false,
      expectData: false,
    },
  ]) {
    const scopeConfig = { businessUrl, device: { nodeId: 'local', bind: async () => ({}) }, components: scenario.components }
    for (const invocation of [taskInvocation, workInvocation]) {
      const resolved = await resolvePluginCliScope(
        scenario.manifests,
        { componentId: 'team-collaboration', reference: { invocation } },
        async (_componentId, input) => resolveTaskAssistantScope((input as { reference: unknown }).reference, resolveCall, scopeConfig),
      )
      assert.ok(resolved, scenario.name)
      assert.equal(resolved.commands.some(grant => grant.componentId === 'session-management'), scenario.expectSession, scenario.name)
      assert.equal(resolved.commands.some(grant => grant.componentId === 'data-platform'), scenario.expectData, scenario.name)
      assert.ok(resolved.commands.some(grant => grant.componentId === 'team-collaboration' && grant.commandId === 'unified-task-read'), scenario.name)
      assert.ok(resolved.commands.some(grant => grant.componentId === 'project-management' && grant.commandId === 'project-get'), scenario.name)

      const inventory = pluginCliInventory(scenario.manifests)
      const defaultScoped = scopedPluginCliInventory(inventory, resolved)
      const restrictedScoped = scopedPluginCliInventory(inventory, { ...resolved, mode: 'restricted' })
      assert.ok(defaultScoped.some(item => item.componentId === 'team-collaboration' && item.id === 'unified-task-read'), scenario.name)
      assert.ok(restrictedScoped.some(item => item.componentId === 'team-collaboration' && item.id === 'unified-task-read'), scenario.name)
      assert.equal(restrictedScoped.some(item => item.componentId === 'session-management'), scenario.expectSession, scenario.name)
      assert.equal(restrictedScoped.some(item => item.componentId === 'data-platform'), scenario.expectData, scenario.name)

      const resolvedCmd = resolvePluginCliCommand(
        scenario.manifests,
        { componentId: 'team-collaboration', commandId: 'unified-task-read', values: { kind: 'task.list', input: '{}' } },
        { ...resolved, mode: 'restricted' },
      )
      assert.equal(resolvedCmd.componentId, 'team-collaboration')
    }
  }

  const missingRequiredConfig = { businessUrl, device: { nodeId: 'local', bind: async () => ({}) }, components: makeComponents([]) }
  await assert.rejects(
    resolvePluginCliScope(
      [teamManifest, teamGroupsManifest, workflowManifest],
      { componentId: 'team-collaboration', reference: { invocation: taskInvocation } },
      async (_componentId, input) => resolveTaskAssistantScope((input as { reference: unknown }).reference, resolveCall, missingRequiredConfig),
    ),
    /Missing or incompatible scoped CLI command: project-management\//,
  )
})
