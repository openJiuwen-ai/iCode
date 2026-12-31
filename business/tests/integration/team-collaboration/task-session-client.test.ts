// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeEntry, observeEntryJob } from '../../../domain/team-collaboration/src/client/entry-observation.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { isAgentRun, type AgentRun } from '../../../../framework/shared/plugin-contracts/agent-runtime.js'
import { command as checkedProjectCommand } from '../../../foundation/project-management/src/shared/validation.js'
import { checkHostDispatch, checkPluginCall } from '../../../../framework/shared/plugin-validation/runtime-policy.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { holdTimeout, waitFor } from '../../../../engineering/testing/async.js'
import { taskSessionAction } from '../../../domain/team-collaboration/src/client/task-session.js'
import type { WorkContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'

const businessUrl = 'https://service.example.test/tenant/'
const identity = { contractVersion: 1 as const, subject: 'author', serviceBindingId: 'sha256:' + createHash('sha256').update(businessUrl).digest('hex') }
const owner = { adapterId: 'chrys', instanceId: '/local/original/icode', environment: 'local' }
const sourceIdentity = { adapterId: 'agent-adapter-chrys', instanceId: '7c1f0e2a-1111-4222-8333-444455556666' }
const queueStatus = { partition: { subject: identity.subject, serviceBindingId: identity.serviceBindingId, instanceId: sourceIdentity.instanceId }, sourceIdentity }
const scope = { projectId: 'project', taskId: 'task', nodeId: 'node', linkId: 'link' }

caseTest('task CLI distinguishes unstarted admission rejection from unknown 429 and recovers an existing original receipt', {category:'unit',reason:'The public CLI preserves the original operation identity and checks its receipt before reporting that a rejected invocation did not commit; generic overload and failed receipt checks stay unknown.'},async()=>{
  const {executeTaskKernelCli}=await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const command={action:'unified-task.cli.write' as const,values:{kind:'progress.append','operation-id':'fixed-progress',input:JSON.stringify({scope:{projectId:'project',taskId:'task',nodeId:'node'},input:{roundId:'round-1',text:'Progress',requirementRevision:1,flowRevision:1}})}}
  let message='business request failed (429): task-write-not-started: task write capacity exceeded',lookup=404,writes=0,reads=0
  const receipt={contractVersion:1,operationId:'fixed-progress',state:'committed',changeSequence:5}
  const call=async(value:any)=>{
    if(value.action==='operation.get'){reads++;assert.equal(value.input.operationId,'fixed-progress');if(lookup)throw Object.assign(new Error('receipt unavailable'),{status:lookup});return receipt}
    writes++;throw Object.assign(new Error(message),{status:429})
  }
  assert.equal((await executeTaskKernelCli(command,call)).status,'rejected');assert.equal(reads,1)
  lookup=0;assert.deepEqual(await executeTaskKernelCli(command,call),{status:'ok',value:receipt})
  lookup=503;assert.equal((await executeTaskKernelCli(command,call)).status,'unknown')
  message='server capacity unavailable after dispatch';const before=reads;assert.equal((await executeTaskKernelCli(command,call)).status,'unknown');assert.equal(reads,before)
  assert.equal(writes,4,'the CLI never replays a rejected or uncertain write automatically')
})

caseTest('same-session preparation uses the verified source and its saved configuration without taking current defaults', { category: 'unit', reason: 'The real Task wrapper must verify the original owner, stream and directory before freezing a new context for that same native session.' }, async () => {
  const commands: any[] = [], original = { role: 'Original role', model: 'original-model' }
  let sourceOwner = owner, configurationAvailable = true, nativeQueries = 0, busyNative = false, busySession = 'native', directoryMode = 'exact'
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') return identity
      commands.push(command.input)
      if (command.input.action === 'task.session.get') return { projectSessionId: 'project-native' }
      if (command.input.action === 'task.continuation.prepare') return { plan: { configuration: command.input.configuration, directory: command.input.directory, owner } }
      return {}
    }
    if (component === 'project-management') return command.action === 'binding.list' ? { contractVersion: 1, selection: { bindingId: 'new-binding' }, bindings: [{ projectId: 'project', bindingId: 'binding', revision: 2, root: directoryMode === 'removed' ? '/other' : '/recipient/work' }, ...(directoryMode === 'ambiguous' ? [{projectId:'project',bindingId:'other-binding',revision:1,root:'/recipient/work'}] : [])] } : (() => { assert.equal(command.action, 'binding.verify-snapshot'); assert.equal(command.root, '/recipient/work'); assert.equal(command.bindingId,'binding'); assert.equal(command.revision,2); return { valid: directoryMode !== 'invalid', root: command.root } })()
    if (component === 'session-management' && command.action === 'project-session.get') return {ownerId:identity.subject,streamId:'original-stream'}
    if (component === 'data-platform') return { sources: { source: { streamId: 'original-stream', identity: { nativeOwner: sourceOwner, nativeSessionId: 'native', workspaceId: '5a'.repeat(32) } } } }
    if (component === 'agent-management') {
      if (command.action === 'work.native.directory') return { sessionId: 'native', cwd: '/recipient/work' }
      if (command.action === 'work.instances') return { contractVersion:1, instances: [{ owner, selected: true, name: 'iCode', configuration: { role: 'Different default', model: 'different-default' } }] }
      if (command.action === 'work.native.configuration') { assert.equal(command.returnToTerminal, true); nativeQueries++; if (busyNative) return { status: 'already-open', focus: 'focused', message: '已回到原 iCode 会话。', sessionId: busySession, cwd: '/recipient/work' }; if (!configurationAvailable) throw new Error('Original configuration missing'); return { configuration: original } }
      if (command.action === 'context.prepare') { commands.push(command); return { preparation: 'prepared' } }
    }
    throw new Error('Unexpected same-session preparation dependency')
  }
  const request = { action: 'task.context.resume.prepare', scope, owner, sessionId: 'native', requestId: 'stable-resume-request' }
  await taskSessionAction(request, call, businessUrl); await taskSessionAction(request, call, businessUrl)
  for(const [mode,message] of [['removed',/not available/],['ambiguous',/ambiguous/],['invalid',/unavailable/]] as const){directoryMode=mode;await assert.rejects(taskSessionAction(request,call,businessUrl),message)}
  directoryMode='exact'
  const prepared = commands.filter(c => c.action === 'context.prepare')
  assert.equal(prepared.length, 2); assert.deepEqual(prepared[0], prepared[1]); assert.deepEqual(prepared[0].resume, { sessionId: 'native', cwd: '/recipient/work' }); assert.deepEqual(prepared[0].plan.configuration, original)
  assert.equal(commands.some(c => c.action === 'context.load'), false, 'preparation does not send a native turn')
  busyNative = true
  const available = await taskSessionAction({ ...request, requestId: 'busy-resume' }, call, businessUrl) as any
  assert.equal(available.status, 'already-open'); assert.equal(available.context, 'not-refreshed'); assert.equal(available.native.sessionId, 'native'); assert.equal(available.focus, 'focused'); assert.match(available.message, /已回到原 iCode 会话/)
  assert.equal(commands.filter(c => c.action === 'task.continuation.prepare').length, 2, 'a usable terminal does not create a new fixed plan or claim a read')
  busySession = 'another-native'; await assert.rejects(taskSessionAction({ ...request, requestId: 'busy-resume' }, call, businessUrl), /identity changed/)
  busyNative = false
  sourceOwner = { ...owner, instanceId: '/different/icode' }
  await assert.rejects(taskSessionAction(request, call, businessUrl), /source-owner-changed/); assert.equal(nativeQueries, 4)
  sourceOwner = owner; configurationAvailable = false
  await assert.rejects(taskSessionAction(request, call, businessUrl), /Original configuration missing/); assert.equal(commands.filter(c => c.action === 'context.prepare').length, 2)
})
caseTest('workbench continuation resolves its original context binding independently of opaque collection workspace IDs', { category: 'unit', reason: 'The real collection provider identifies native files with an opaque workspace hash; continuation must retain the original authorized task binding and reject changed associations or removed bindings.' }, async () => {
  let taskId = 'task', bindingPresent = true, alreadyOpen = false
  const prepared: any[] = [], checkedDirectories: any[] = []
  const directory = { bindingId: 'original-binding', expectedRevision: 2 }
  const originalPlan = () => ({ projectId: 'project', directory, owner, manifest: { inlineContext: { value: { taskId, nodeId: 'node', linkId: 'link' } } } })
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') return identity
      const input = command.input
      if (input.action === 'task.session.get') return { projectSessionId: 'project-native' }
      if (input.action === 'task.continuation.get') { assert.equal(input.requestId, 'original-request'); return { subject: identity.subject, requestId: input.requestId, plan: originalPlan() } }
      if (input.action === 'task.continuation.prepare') return { plan: { ...originalPlan(), directory: input.directory, configuration: input.configuration } }
      return {}
    }
    if (component === 'session-management' && command.action === 'project-session.get') return {ownerId:identity.subject,streamId:'original-stream'}
    if (component === 'data-platform') return { sources: { source: { streamId: 'original-stream', identity: { nativeOwner: owner, nativeSessionId: 'native', workspaceId: 'opaque-native-file-hash' } } } }
    if (component === 'project-management') {
      if (command.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'current-binding' }, bindings: [
        { projectId: 'project', bindingId: 'current-binding', revision: 1, root: '/recipient/work' },
        ...(bindingPresent ? [{ projectId: 'project', bindingId: directory.bindingId, revision: 3, root: '/changed-root' }] : []),
      ] }
      assert.equal(command.action, 'binding.verify-snapshot'); checkedDirectories.push(command)
      assert.equal(command.bindingId, directory.bindingId); assert.equal(command.revision, 2); assert.equal(command.root, '/recipient/work')
      return { valid: true, root: command.root }
    }
    if (component === 'agent-management') {
      if (command.action === 'work.native.directory') return { sessionId: 'native', cwd: '/recipient/work' }
      if (command.action === 'work.instances') return { contractVersion: 1, instances: [{ owner, selected: true, name: 'iCode' }] }
      if (command.action === 'work.native.configuration') return alreadyOpen ? { status: 'already-open', sessionId: 'native', cwd: '/recipient/work', focus: 'manual', message: '已回到原会话。' } : { configuration: { role: 'Original role', model: 'original-model' } }
      if (command.action === 'context.prepare') { prepared.push(command); return { preparation: 'prepared' } }
    }
    throw new Error('Unexpected original-context continuation dependency')
  }
  const request = { action: 'task.context.resume.prepare', scope, owner, sessionId: 'native', requestId: 'resume-request' }
  await taskSessionAction(request, call, businessUrl, 'original-request')
  assert.deepEqual(prepared[0].plan.directory, directory); assert.deepEqual(prepared[0].resume, { sessionId: 'native', cwd: '/recipient/work' })
  alreadyOpen = true
  assert.equal((await taskSessionAction(request, call, businessUrl, 'original-request') as any).status, 'already-open')
  taskId = 'another-task'
  await assert.rejects(taskSessionAction(request, call, businessUrl, 'original-request'), /association changed/)
  taskId = 'task'; bindingPresent = false
  await assert.rejects(taskSessionAction(request, call, businessUrl, 'original-request'), /original local directory binding/)
  assert.equal(prepared.length, 1); assert.equal(checkedDirectories.length, 2)
})
caseTest('a completed Teams preparation automatically assigns its project session and repairs the same association on replay', { category: 'unit', reason: 'Production Task wrapper ports verify automatic ownership, current authority, capture failure recovery and the separate explicit import boundary for unrelated historical sessions.' }, async () => {
  const directory = { bindingId: 'binding', expectedRevision: 1 }
  const plan = { directory, owner, manifest: { inlineContext: { value: { taskId: 'task', nodeId: 'node', roundId: 'round', linkId: 'stable-task-link' } } } }
  const receipt: any = { context: 'loaded', start: 'started', native: { sessionId: 'created-for-task', cwd: '/private/work' }, nativePreparation: { stage: 'opened' }, owner, association: { status: 'not-linked' } }
  let captures = 0, attaches = 0, links = 0, failCapture = true, current = identity
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') return current
      assert.deepEqual(command.expectedIdentity, identity)
      if (command.input.action === 'task.continuation.get') return { plan, sourceSnapshot: null }
      if (command.input.action === 'task.session.link') { attaches++; assert.deepEqual(command.input.scope, { projectId: 'project', taskId: 'task', nodeId: 'node', linkId: 'stable-task-link' }); return {} }
    }
    if (component === 'project-management') return { contractVersion: 1, selection: { bindingId: 'binding' }, bindings: [{ projectId: 'project', ...directory, revision: 1 }] }
    if (component === 'agent-management') {
      if (command.action === 'context.link') { links++; receipt.association = { status: 'linked', id: command.associationId } }
      return receipt
    }
    if (component === 'session-management') {
      captures++; assert.equal(command.sessionId, receipt.native.sessionId); assert.deepEqual(command.nativeOwner, owner); assert.equal(command.projectId, 'project'); assert.equal(command.action, 'project-session.assign')
      if (failCapture) throw new Error('capture response lost')
      return { bindingId: 'project-native' }
    }
    throw new Error('Unexpected automatic association dependency')
  }
  const request = { action: 'task.context.load', projectId: 'project', requestId: 'new-owned-request' }
  await assert.rejects(taskSessionAction(request, call, businessUrl), /capture response lost/)
  assert.equal(links, 0)
  failCapture = false
  const recovered = await taskSessionAction({ ...request, action: 'task.context.get' }, call, businessUrl) as any
  assert.equal(recovered.association.status, 'linked'); assert.equal(recovered.association.id, 'stable-task-link'); assert.equal(captures, 2); assert.equal(attaches, 1)
  await taskSessionAction({ ...request, action: 'task.context.get' }, call, businessUrl); assert.equal(captures, 2); assert.equal(links, 1)
  receipt.association = { status: 'not-linked' }; delete receipt.nativePreparation
  await taskSessionAction({ ...request, requestId: 'unrelated-old-session' }, call, businessUrl); assert.equal(captures, 2, 'an arbitrary preexisting session is never automatically imported')
  receipt.nativePreparation = { stage: 'opened' }; current = identity
  await assert.rejects(taskSessionAction(request, async (component, command: any) => {
    const value = await call(component, command)
    if (component === 'agent-management' && command.action === 'context.load') current = { ...identity, subject: 'different-member' }
    return value
  }, businessUrl), /identity changed/)
})
function ports() {
  const state = { current: identity, bindingProject: 'project', selected: 'binding', captures: [] as any[], serviceCalls: [] as any[], switchAfter: '', contextCalls: [] as any[] }
  const call = async (component: string, raw: unknown): Promise<unknown> => {
    const command = raw as any
    if (component === 'account-access') {
      if (command.action === 'request-identity') return state.current
      assert.deepEqual(command.expectedIdentity, identity)
      if (JSON.stringify(state.current) !== JSON.stringify(command.expectedIdentity)) throw new Error('account-request-identity-changed')
      state.serviceCalls.push(command.input)
      if (command.input.action === 'task.session.link') return { scope, bindingId: 'link', scopeRevision: 1 }
      if (command.input.action === 'task.continuation.prepare') return { plan: { owner, marker: 'fixed-plan', manifest: { inlineContext: { value: {} } } } }
      return { node: { round: { roundId: 'round' } } }
    }
    if (component === 'project-management') {
      assert.deepEqual(command.expectedIdentity, identity)
      if (state.switchAfter === command.action) state.current = { ...identity, subject: 'other' }
      return { contractVersion: 1, selection: { bindingId: state.selected }, bindings: [{ projectId: state.bindingProject, bindingId: 'binding', revision: 1 }] }
    }
    if (component === 'session-management') { state.captures.push(command); assert.deepEqual(command.expectedIdentity, identity); return { bindingId: 'project-native' } }
    if (component === 'agent-management') { state.contextCalls.push(command); return { owner, authority: { subject: identity.subject, serviceBinding: businessUrl }, context: 'awaiting-read', start: 'unknown', association: { status: 'not-linked' } } }
    throw new Error(`Unexpected peer ${component}`)
  }
  return { state, call }
}
caseTest('initial continuation retries submit the original preparation without reading or attaching the current node round', { category: 'unit', reason: 'Production client calls are checked at the exact retry boundary; server pinning and round transitions are verified separately with real PostgreSQL.' }, async () => {
  const p = ports(), request = { action: 'task.context.initial.prepare', scope: { projectId: 'project', taskId: 'task', nodeId: 'node' }, requestId: 'same-request', directory: { bindingId: 'binding', expectedRevision: 1 }, owner, configuration: {} }
  await taskSessionAction(request, p.call, businessUrl)
  await taskSessionAction(request, p.call, businessUrl)
  assert.deepEqual(p.state.serviceCalls.map(c => c.action), ['task.continuation.prepare', 'task.continuation.prepare'])
  assert.deepEqual(p.state.serviceCalls[0], p.state.serviceCalls[1])
  assert.equal(p.state.serviceCalls[0].snapshotId, null)
  assert.deepEqual(p.state.contextCalls.map(c => c.action), ['context.prepare', 'context.prepare'])
  assert.equal(p.state.contextCalls.some(c => c.action === 'context.load'), false)
  await assert.rejects(taskSessionAction({ ...request, scope }, p.call, businessUrl), /Invalid task context fields/)
})

caseTest('reviewing an incomplete node session retains the original request and current account', { category: 'unit', reason: 'Exercises the production Task boundary before its explicit native review request.' }, async () => {
  const p = ports()
  await taskSessionAction({ action: 'task.context.review', projectId: 'project', requestId: 'original' }, p.call, businessUrl)
  assert.deepEqual(p.state.serviceCalls.map(command => command.action), ['task.continuation.get'])
  assert.deepEqual(p.state.contextCalls[0], { action: 'context.get', requestId: 'original', expectedAuthority: { subject: identity.subject, serviceBinding: businessUrl }, review: true })
  assert.equal(p.state.captures.length, 0)
})

caseTest('template trial sessions pin the selected directory for new sessions and preserve existing authorization', { category: 'unit', reason: 'Exercises the Task client against explicit server-owned trial basis and local binding observations, without touching a user directory.' }, async () => {
  const fixed = { bindingId: 'binding', expectedRevision: 3, selectionRevision: 7 }
  let directory: typeof fixed | null = fixed, bindingRevision = 3, selectionRevision = 7, selectionId = 'binding'
  const base = ports()
  const call = async (component: string, raw: unknown): Promise<unknown> => {
    const c = raw as any
    if (component === 'account-access' && c.action === 'invoke-bound' && c.input.action === 'node.context.get') return { node: { round: { roundId: 'round' } }, trialBasis: { directory } }
    if (component === 'account-access' && c.action === 'invoke-bound' && c.input.action === 'task.continuation.prepare') return { plan: { manifest: { inlineContext: { value: { trialBasis: { directory: fixed } } } } } }
    if (component === 'account-access' && c.action === 'invoke-bound' && c.input.action === 'task.continuation.get') return { subject: identity.subject, plan: { manifest: { inlineContext: { value: { trialBasis: { directory: fixed } } } } } }
    if (component === 'project-management' && c.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: selectionId, revision: selectionRevision }, bindings: [{ projectId: 'project', bindingId: 'binding', revision: bindingRevision }] }
    if (component === 'project-management' && c.action === 'binding.resolve') return { valid: true, root: '/temporary/work' }
    if (component === 'agent-management' && c.action === 'work.instances') return { contractVersion:1, instances: [{ owner, name: 'iCode', selected: true }] }
    if (component === 'agent-management' && c.action === 'work.defaults') return { configuration: { role: 'role', model: 'model' } }
    if (component === 'agent-management' && c.action === 'work.native.list') return { sessions: [] }
    return base.call(component, raw)
  }
  const selected = { action: 'task.session.options', scope: { projectId: 'project', taskId: 'task', nodeId: 'node' } }
  const options = await taskSessionAction(selected, call, businessUrl) as { directory: unknown }
  assert.deepEqual(options.directory, { bindingId: 'binding', expectedRevision: 3 })
  const authorize = { action: 'context.authorize', projectId: 'project', requestId: 'trial-request' }
  await taskSessionAction(authorize, call, businessUrl)
  selectionRevision = 9
  await assert.rejects(taskSessionAction({ action: 'task.context.initial.prepare', scope: selected.scope, requestId: 'new-trial-session', owner, directory: { bindingId: 'binding', expectedRevision: 3 }, configuration: {} }, call, businessUrl), /选择已变化/)
  await assert.rejects(taskSessionAction(selected, call, businessUrl), /选择已变化/)
  assert.deepEqual(await taskSessionAction(authorize, call, businessUrl), { subject: identity.subject, serviceBinding: businessUrl }, 'an existing context keeps its original directory after a selection change')
  selectionRevision = 7; selectionId = 'other'
  await assert.rejects(taskSessionAction(selected, call, businessUrl), /选择已变化/)
  selectionId = 'binding'; bindingRevision = 4
  await assert.rejects(taskSessionAction(selected, call, businessUrl), /工作目录或选择已变化/)
  bindingRevision = 3; directory = null
  await assert.rejects(taskSessionAction(selected, call, businessUrl), /未固定工作目录/)
})

caseTest('iCode entry creates once, returns to the most recently successful task session and preserves the original node', { category: 'unit', reason: 'Exercises the production durable entry and task wrapper with isolated local files and controlled native outcomes, including restart and failed return.' }, async () => {
  const { ICodeEntryCoordinator, recentICodeSession } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-entry-task-'))
  const coordinator = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device' } as any })
  const plans = new Map<string, any>(), receipts = new Map<string, any>(), histories: any[] = [], calls: any[] = []
  let current = identity, failReturn = false, open = true, creates = 0, nativeReturns = 0, loseLoad = false
  const call = async (component: string, command: any): Promise<any> => {
    calls.push({ component, ...structuredClone(command) })
    if (component === 'account-access') {
      if (command.action === 'request-identity') return current
      assert.deepEqual(command.expectedIdentity, current)
      const c = command.input
      if (c.action === 'task.context.get' || c.action === 'node.context.get') return { subject: current.subject, task: { projectId: c.scope.projectId, taskId: c.scope.taskId }, node: { nodeId: c.scope.nodeId } }
      if (c.action === 'task.continuation.prepare') { const plan = { projectId: c.scope.projectId, owner: c.owner, directory: c.directory, configuration:c.configuration, manifest: { inlineContext: { value: { ...c.scope } } } }; plans.set(c.requestId, plan); return { plan } }
      if (c.action === 'task.continuation.get') { const plan = plans.get(c.requestId); assert.ok(plan); return { subject: current.subject, requestId: c.requestId, plan, sourceSnapshot: null } }
      if (c.action === 'task.session.attach' || c.action === 'task.session.link') return {}
      if (c.action === 'task.session.get') return {projectSessionId:c.scope.linkId}
      if (c.action === 'task.session.sync') {const source=[...plans.entries()].find(([,plan])=>plan.manifest.inlineContext.value.linkId===c.scope.linkId);assert.ok(source);return {ownerId:current.subject,streamId:'original-stream:'+receipts.get(source[0]).native.sessionId}}
    }
    if (component === 'project-management') {
      if (command.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding',revision:1 }, bindings: [{ bindingId: 'binding', projectId: 'project', revision: 1,root:'/original' }] }
      if (command.action === 'binding.selected') return {project:{projectId:'project',name:'Project',revision:1},contractVersion:1,valid:true,subject:current.subject,root:'/original',binding:{projectId:'project',bindingId:'binding',revision:1,root:'/original'},selection:{bindingId:'binding',revision:1}}
      if (command.action === 'binding.resolve' || command.action === 'binding.verify-snapshot') return {contractVersion:1, valid:true,subject:current.subject,root:'/original',binding:{projectId:'project',bindingId:'binding',revision:1,root:'/original'}}
    }
    if (component === 'session-management' && command.action === 'project-session.get') { const source=[...plans.entries()].find(([,plan])=>plan.manifest.inlineContext.value.linkId===command.sessionId);assert.ok(source);return {ownerId:current.subject,streamId:'original-stream:'+receipts.get(source[0]).native.sessionId} }
    if (component === 'session-management' && command.action === 'project-session.assign') return { bindingId: 'assigned-session' }
    if (component === 'data-platform') return command.action==='shared-session.queue.status' ? {sources:Object.fromEntries(histories.filter(item=>item.subject===current.subject).map(item=>[item.requestId,{streamId:'original-stream:'+item.native.sessionId,identity:{nativeOwner:owner,nativeSessionId:item.native.sessionId,workspaceId:'opaque-native-file-hash'}}]))} : { outcome: 'captured' }
    if (component === 'agent-management') {
      if (command.action === 'work.history') return histories.filter(h => h.subject === current.subject).map(({ subject: _subject, ...h }) => h)
      if (command.action === 'work.instances') return { contractVersion:1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
      if (command.action === 'work.native.directory') return {sessionId:command.sessionId,cwd:'/original'}
      if (command.action === 'work.native.configuration') {nativeReturns++;if(failReturn)throw new Error('original session unavailable');return open?{status:'already-open',focus:'focused',message:'已回到原 iCode 会话。',sessionId:command.sessionId,cwd:command.cwd}:{configuration:{role:'code',model:'model'}}}
      if (command.action === 'work.preview') return {configuration:{role:'code',model:'model'},configurationRevision:'one',instanceRevision:'one',instanceName:'iCode',roleName:'角色',modelName:'模型'}
      if (command.action === 'work.defaults') return { owner, configuration: { role: 'code', model: 'model' } }
      if (command.action === 'context.prepare') {
        if (!receipts.has(command.requestId)) receipts.set(command.requestId, { requestId: command.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' },...(command.resume?{resume:command.resume}:{}) })
        return receipts.get(command.requestId)
      }
      const r = receipts.get(command.requestId)
      if (command.action === 'context.load') {
        if (r.start === 'not-started') { if(!r.resume)creates++; Object.assign(r, { context: 'loaded', start: 'started', native: r.resume??{ sessionId: `native-${creates}`, cwd: '/original' }, nativePreparation: { stage: 'opened' } }) }
        if (loseLoad) { loseLoad = false; throw new Error('load response lost') }
        return r
      }
      if (command.action === 'context.get') return r
      if (command.action === 'context.link') {
        r.association = { status: 'linked', id: command.associationId }
        const value = plans.get(command.requestId).manifest.inlineContext.value
        histories.push({ kind: 'context', projectId: value.projectId, taskId: value.taskId, nodeId: value.nodeId, requestId: command.requestId, owner, native: r.native, ready: true, successfulAt: new Date().toISOString(), associationId: command.associationId, subject: current.subject })
        return r
      }
      if (command.action === 'work.native.return') { nativeReturns++; if (failReturn) throw new Error('original session unavailable'); return { status: open ? 'already-open' : 'resumed' } }
    }
    throw new Error(`Unexpected entry dependency ${component}:${command.action}`)
  }
  const command = (operationId: string, mode: 'new' | 'default' = 'default', nodeId = 'second-node') => ({ action: 'icode.entry.open', operationId, mode, scope: { projectId: 'project', taskId: 'task', nodeId } })
  try {
    const first = await coordinator.call(command('first','new','first-node'), call)
    assert.equal(first.status, 'opened'); assert.equal(creates, 1)
    assert.deepEqual(await coordinator.call(command('first','new','first-node'), call), first); assert.equal(creates, 1)
    const second = await coordinator.call(command('second', 'new', 'second-node'), call)
    assert.equal(second.status, 'opened'); assert.equal(creates, 2)
    const absent = await coordinator.call(command('unassociated-node', 'default', 'third-node'), call)
    assert.equal(absent.status,'attention'); assert.equal(nativeReturns,0,'another node is never opened implicitly')
    const before = calls.length
    const returned = await new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device' } as any }).call(command('return', 'default', 'second-node'), call)
    assert.equal(returned.status, 'attention'); assert.equal(returned.context, 'not-refreshed')
    assert.equal(returned.message, '原会话已打开，无法确认是否已加载最新任务进展')
    assert.equal(returned.sessionId, second.sessionId); assert.equal(creates, 2); assert.equal(nativeReturns, 1)
    assert.equal(calls.slice(before).some(c => ['context.prepare', 'context.load', 'task.session.attach'].includes(c.action) || c.input?.action === 'task.continuation.prepare'), false)
    assert.equal(plans.get(returned.requestId!).manifest.inlineContext.value.nodeId, 'second-node')
    open = false
    const beforeResume = calls.length
    const coldResumed = await coordinator.call(command('closed'), call)
    assert.equal(coldResumed.status, 'opened')
    assert.equal(coldResumed.sessionId, second.sessionId)
    assert.notEqual(coldResumed.requestId, second.requestId)
    const refreshed = calls.slice(beforeResume)
    assert.equal(refreshed.filter(c => c.action === 'work.native.configuration' && c.returnToTerminal).length, 1)
    assert.equal(refreshed.some(c => c.action === 'work.native.return'), false)
    assert.deepEqual(refreshed.find(c => c.action === 'context.prepare')?.resume, { sessionId: second.sessionId, cwd: '/original' })
    assert.equal(refreshed.find(c => c.input?.action === 'task.continuation.prepare')?.input.scope.nodeId, 'second-node')
    assert.equal(refreshed.find(c => c.action === 'context.load')?.requestId, coldResumed.requestId)
    assert.equal(creates, 2, 'cold resume does not create another native session')
    failReturn = true
    const failedReturn = await coordinator.call(command('fail'), call)
    assert.equal(failedReturn.status, 'attention')
    assert.equal(failedReturn.recovery, 'verify')
    assert.match(failedReturn.message, /original session unavailable/)
    assert.equal((await coordinator.call(command('next'), call)).status, 'attention'); assert.equal(creates, 2)
    failReturn = false
    assert.equal((await coordinator.call({ ...command('fail'), action: 'icode.entry.check' }, call)).sessionId, second.sessionId)
    loseLoad = true
    const lostResult = await coordinator.call(command('lost', 'new'), call)
    assert.equal(lostResult.recovery, 'verify'); assert.match(lostResult.message, /load response lost/)
    assert.equal(creates, 3)
    assert.equal((await coordinator.call(command('after-lost'), call)).status, 'attention')
    assert.equal((await coordinator.call({ ...command('lost', 'new'), action: 'icode.entry.check' }, call)).status, 'opened'); assert.equal(creates, 3)
    const otherTask = { ...command('other-task','new'), scope: { projectId: 'project', taskId: 'other-task' } }
    assert.equal((await coordinator.call(otherTask, call)).status, 'opened'); assert.equal(creates, 4)
    open = true
    const exactOlder = await coordinator.call({...command('select-older'),scope:{projectId:'project',taskId:'task'},sourceRequestId:first.requestId},call)
    assert.equal(exactOlder.sessionId,first.sessionId,'explicit selection opens the older associated native session')
    current = { ...identity, subject: 'another-user' }
    assert.equal((await coordinator.call(command('other-user','new'), call)).status, 'opened'); assert.equal(creates, 5)
    const tied = histories.slice(0, 2).map(h => ({ ...h, successfulAt: '2026-01-01T00:00:00.000Z' }))
    assert.equal(recentICodeSession(tied, {})?.requestId, recentICodeSession([...tied].reverse(), {})?.requestId)
    const olderKey = JSON.stringify([owner.adapterId, owner.instanceId, owner.environment, tied[0].native.sessionId])
    const newerKey = JSON.stringify([owner.adapterId, owner.instanceId, owner.environment, tied[1].native.sessionId])
    assert.equal(recentICodeSession([...tied, { ...tied[1], requestId: 'failed-later', ready: false, successfulAt: '2099-01-01T00:00:00.000Z' }], { [olderKey]: { at: tied[0].successfulAt, sequence: 2 }, [newerKey]: { at: tied[0].successfulAt, sequence: 1 } })?.native?.sessionId, tied[0].native.sessionId)
    assert.throws(() => recentICodeSession(tied.map(h => ({ ...h, successfulAt: undefined })), {}), /缺少可靠/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('project iCode entry preserves a prepared request across a pre-start failure and excludes task work', { category: 'unit', reason: 'Uses the real project launch wrapper and durable entry with isolated controlled receipts; no external terminal or real project is accessed.' }, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-entry-project-'))
  const coordinator = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device' } as any })
  const works = new Map<string, any>(), receipts = new Map<string, any>(), histories: any[] = [], starts: string[] = []
  const taskList = { componentId: 'team-collaboration', commandId: 'unified-task-read', values: { kind: 'task.list', input: JSON.stringify({ scope: { projectId: 'project' }, input: { limit: 20 } }) } }
  const projectContext: WorkContext = { summary: 'Project: Sharing', sources: [], basis: [], guidance: [], reads: [taskList, { componentId: 'requirement-intake', commandId: 'intake-source-list', values: { 'project-id': 'project' } }], returns: [], skills: [] }
  let failBeforeStart = true, nativeCreates = 0
  const call = async (component: string, c: any): Promise<any> => {
    if (component === 'account-access') {
      if (c.action === 'request-identity') return identity
      const v = c.input
      if (v.action === 'project.work.context') return { subject: identity.subject, context: projectContext }
      if (v.action === 'project.work.list') return { subject: identity.subject, items: [...works.values()] }
      if (v.action === 'project.work.reserve') { if (!works.has(v.workId)) works.set(v.workId, { ...v, actorId: identity.subject, revision: 1, attempts: [], reservedRequestId: v.requestId }); return { result: works.get(v.workId) } }
      if (v.action === 'project.work.get') return { subject: identity.subject, work: works.get(v.workId), context: projectContext }
      if (v.action === 'project.work.observe') { const work = works.get(v.workId); const i = work.attempts.findIndex((a: any) => a.requestId === v.attempt.requestId); if (i < 0) work.attempts.push(v.attempt); else work.attempts[i] = v.attempt; work.revision++; return { result: work } }
    }
    if (component === 'project-management') {
      if (c.action === 'project.get') { checkedProjectCommand(c); return { subject: identity.subject, project: { projectId: 'project' } } }
      if (c.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding',revision:1 }, bindings: [{ bindingId: 'binding', projectId: 'project', revision: 1,root:'/isolated' }] }
      if (c.action === 'binding.selected') return {project:{projectId:'project',name:'Project',revision:1},contractVersion:1,valid:true,selection:{bindingId:'binding',revision:1},subject:identity.subject,root:'/isolated',binding:{projectId:'project',bindingId:'binding',revision:1,root:'/isolated'}}
    }
    if (component === 'session-management' && c.action === 'project-session.assign') { assert.equal(c.projectId,'project');assert.match(c.sessionId,/^project-native-/);return {bindingId:'project-binding'} }
    if (component === 'agent-management') {
      if (c.action === 'work.history') return histories
      if (c.action === 'work.instances') return { contractVersion:1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
      if (c.action === 'work.preview') return {configuration:{role:'code',model:'model'},configurationRevision:'one',instanceRevision:'one',instanceName:'iCode',roleName:'角色',modelName:'模型'}
      if (c.action === 'work.defaults') return { owner, configuration: { role: 'code', model: 'model' } }
      if (c.action === 'work.prepare') {
        const r = { contractVersion: 1, requestId: c.intent.requestId, authority: c.expectedAuthority, requestSha256: 'a'.repeat(64), intent: c.intent, context: c.context, localReference: { requestId: c.intent.requestId, clientNodeId: 'device' }, updatedAt: new Date().toISOString(), preparation: 'ready', launch: 'not-started', association: { status: 'not-recorded' }, diagnostics: [] }
        receipts.set(r.requestId, r)
        histories.push({ kind: 'work', projectId: 'project', workId: c.intent.business.objects[0].id, requestId: r.requestId, owner, ready: false })
        return r
      }
      const r = receipts.get(c.requestId)
      if (c.action === 'work.get') return r
      if (c.action === 'work.start') {
        starts.push(c.requestId)
        if (failBeforeStart) throw new Error('isolated preflight failed')
        if (r.launch === 'not-started') { nativeCreates++; r.native = { ...owner, sessionId: `project-native-${nativeCreates}`, cwd: '/isolated' }; r.launch = 'confirmed'; r.successfulAt = new Date().toISOString() }
        return r
      }
      if (c.action === 'work.association') {
        r.association = c.association
        Object.assign(histories.find(h => h.requestId === c.requestId), { ready: true, native: r.native, successfulAt: r.successfulAt })
        return r
      }
      if (c.action === 'work.native.return') return { status: 'resumed' }
    }
    throw new Error(`unexpected project dependency ${component}:${c.action}`)
  }
  const command = { action: 'icode.entry.open', operationId: 'project-entry', scope: { projectId: 'project' }, mode: 'new' }
  try {
    const interrupted = await coordinator.call(command, call)
    assert.equal(interrupted.recovery, 'verify'); assert.match(interrupted.message, /preflight failed/)
    assert.equal(nativeCreates, 0); assert.equal(works.size, 1)
    const work = [...works.values()][0], requestId = work.reservedRequestId
    assert.equal(work.attempts.at(-1).launch, 'unknown'); assert.equal(receipts.get(requestId).launch, 'not-started')
    assert.deepEqual(starts, [requestId]); assert.deepEqual(receipts.get(requestId).context.reads, [taskList])
    const restarted = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device' } as any })
    const pending = await restarted.call({ ...command, mode:'default',operationId: 'another-click' }, call)
    assert.equal(pending.status, 'attention'); assert.equal(works.size, 1)
    failBeforeStart = false
    const recovered = await restarted.call({ ...command, action: 'icode.entry.check' }, call)
    assert.equal(recovered.status, 'opened'); assert.equal(recovered.requestId, requestId); assert.equal(nativeCreates, 1)
    assert.deepEqual(starts, [requestId, requestId])
    histories.push({ kind: 'context', projectId: 'project', taskId: 'other-task', requestId: 'other-task', owner, ready: true, native: { sessionId: 'wrong-task', cwd: '/other' }, successfulAt: '2099-01-01T00:00:00.000Z' })
    const taskWork = { ...work, workId: 'task-work', selection: { ...work.selection, objects: [{ kind: 'task', id: 'task', revision: 1 }] } }
    works.set(taskWork.workId, taskWork)
    histories.push({ kind: 'work', projectId: 'project', workId: taskWork.workId, requestId: 'wrong-scope', owner, ready: true, native: { sessionId: 'wrong-scope', cwd: '/other' }, successfulAt: '2099-01-01T00:00:00.000Z' })
    const originalContext = structuredClone(receipts.get(requestId).context)
    const returned = await restarted.call({ ...command, mode:'default',operationId: 'return-project' }, call)
    assert.equal(returned.sessionId, recovered.sessionId); assert.equal(nativeCreates, 1)
    assert.equal(receipts.size, 1)
    assert.deepEqual(receipts.get(requestId).context, originalContext)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode entry declares only the required project and session peer operations', { category:'unit', reason:'Checks the shipped manifests against the production peer authorization that guards the entry and fixed directory.' }, async () => {
  const team = JSON.parse(await readFile('business/domain/team-collaboration/manifest.json', 'utf8')).client
  for (const [id, file, actions] of [
    ['project-management', 'business/foundation/project-management/manifest.json', ['project.get', 'project.update', 'binding.list', 'binding.resolve', 'binding.verify-snapshot']],
    ['agent-management', 'business/foundation/agent-management/manifest.json', ['work.history', 'work.native.return', 'work.preview']],
  ] as const) {
    const target = { ...JSON.parse(await readFile(file, 'utf8')).client, version: id === 'agent-management' ? '2.0.24' : '1.2.0' }
    for (const action of actions) assert.doesNotThrow(() => checkPluginCall(team, id, target, { action }))
    if (id === 'project-management') assert.throws(() => checkPluginCall(team, id, target, { action: 'workspace.reconcile' }), /declared actions|ownership boundary/)
  }
})

caseTest('iCode recovery dispatch opens only declared actions and preserves the requesting business owner', { category:'unit', reason:'The shipped requester and target manifests pass through checkHostDispatch, then the real Agent management entry forwards reconcile with the host caller identity; undeclared dispatch and absent callers remain rejected.' }, async () => {
  const team = JSON.parse(await readFile('business/domain/team-collaboration/manifest.json', 'utf8')).client
  const agent = JSON.parse(await readFile('business/foundation/agent-management/manifest.json', 'utf8')).client
  const command = {action:'work.reconcile',requestId:'original-request'}
  assert.doesNotThrow(() => checkHostDispatch(team, agent, command))
  assert.throws(() => checkHostDispatch(team, {...agent,dispatchActions:agent.dispatchActions.filter((action: string) => action !== 'work.reconcile')}, command), /did not open/)
  assert.throws(() => checkHostDispatch(team, agent, {action:'work.prepare'}), /did not open/)
  assert.throws(() => checkHostDispatch({...team,hostDispatch:undefined}, agent, command), /did not declare/)
  const {Context} = await import('@deepseek-ai/cordis')
  const previousVersion = (globalThis as any).BUNDLE_VERSION
  ;(globalThis as any).BUNDLE_VERSION = 'test'
  const {default: agentManagement} = await import('../../../foundation/agent-management/src/client/index.js')
  const ctx = new Context(), root = await mkdtemp(join(tmpdir(),'reconcile-dispatch-'))
  ctx.provide('observe', {run:async (_name: string, _attributes: unknown, run: (operation: {result():void}) => Promise<unknown>) => run({result(){}})} as any)
  const forwarded: any[] = []
  const call = async (target: string, raw: unknown): Promise<unknown> => {
    const input = raw as any
    if (target.startsWith('agent-adapter-') && input.action === 'adapter.describe') return {id:target === 'agent-adapter-icode' ? 'chrys' : target.slice('agent-adapter-'.length),name:target,uiBundleId:target,actions:[]}
    if (target === 'agent-adapter-icode' && input.command?.action === 'adapter.probe') return {status:{discovery:{state:'ready',installations:[]}}}
    if (target === 'agent-execution') {forwarded.push(input);return {status:'observed'}}
    throw new Error('Unexpected dispatch dependency: '+target+':'+input.action)
  }
  try {
    await agentManagement(ctx,{lifecycle:'installation-validation',dataDir:join(root,'data')})
    const service = ctx.get('agent-management') as {call: import('../../../../framework/shared/plugin-contracts/client-service.js').ClientPluginCall}
    assert.deepEqual(await service.call(command,call,{componentId:team.id}),{status:'observed'})
    assert.equal(forwarded.length,1)
    assert.deepEqual(forwarded[0],{action:'work.dispatch',businessComponentId:team.id,command,instances:[]})
    await assert.rejects(service.call(command,call),/owning business plugin/)
    assert.equal(forwarded.length,1,'a callerless reconciliation cannot reach execution')
  } finally {
    await rm(root,{recursive:true,force:true})
    if (previousVersion === undefined) delete (globalThis as any).BUNDLE_VERSION
    else (globalThis as any).BUNDLE_VERSION = previousVersion
  }
})

caseTest('contribution pointer actions are authorized by both shipped manifests', { category:'unit', reason:'Production rejects cross-plugin calls that either manifest leaves undeclared; the pointer, reference and lineage surfaces must stay declared together.' }, async () => {
  const { SHARED_SESSION_ACTIONS } = await import('@icode-teams/internal-session-ui/session-sharing')
  const data = JSON.parse(await readFile('business/domain/data-platform/manifest.json', 'utf8')).service
  const sessions = JSON.parse(await readFile('business/domain/session-management/manifest.json', 'utf8')).service
  const servedActions = new Set([...data.peerActions, ...sessions.peerActions])
  assert.deepEqual(SHARED_SESSION_ACTIONS.filter(action => !servedActions.has(action)), [], 'data-platform-server and session-management-server together serve every contracted shared-session action')
  const team = JSON.parse(await readFile('business/domain/team-collaboration/manifest.json', 'utf8')).service
  const dependency = team.dependencies.find((entry: { componentId: string }) => entry.componentId === 'session-management-server')
  for (const action of ['project-session.get', 'project-session.reference.add', 'project-session.reference.remove']) assert.ok(dependency.actions.includes(action), `team-collaboration-server declares ${action}`)
  const target = { ...sessions, id: sessions.componentId, version: '1.0.0' }
  for (const action of ['project-session.get', 'project-session.reference.add', 'project-session.reference.remove']) assert.doesNotThrow(() => checkPluginCall({ ...team, id: team.componentId, version: '1.0.0' }, 'session-management-server', target, { action }))
  assert.throws(() => checkPluginCall({ ...team, id: team.componentId, version: '1.0.0' }, 'session-management-server', target, { action: 'project-session.claim' }), /ownership boundary/)
})

caseTest('iCode preview is readonly, pins the recent original and rejects stale launch selections before writing', {category:'unit',reason:'Production preview and submit are exercised with guarded peer ports and an absent data directory; native metadata and configuration changes remain explicit.'}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { access } = await import('node:fs/promises')
  const root=await mkdtemp(join(tmpdir(),'icode-preview-')), dataDir=join(root,'never-created'), calls:any[]=[]
  const coordinator=new ICodeEntryCoordinator({dataDir,businessUrl,device:{nodeId:'device'} as any})
  let current=identity,revision=1,configRevision='config-one',missing=true,blocked=false,nativeState='restorable'
  let historyGate: Promise<void> | undefined, enteredHistory: (() => void) | undefined, historyFailure = false, rejectNewProbe = false
  const source={kind:'context',requestId:'original-request',projectId:'project',taskId:'task',nodeId:'current-focus',owner,native:{sessionId:'exact-native',cwd:'/original/fixed/root'},successfulAt:'2026-11-06T08:00:00Z',ready:true}
  const sources=[source]
  const call=async(component:string,c:any):Promise<any>=>{
    calls.push({component,...c})
    if(component==='account-access'){
      if(c.action==='request-identity')return current
      assert.deepEqual(c.expectedIdentity,current)
      if(c.input.action==='task.context.get'||c.input.action==='node.context.get')return{subject:current.subject,task:{projectId:'project',taskId:c.input.scope.taskId,title:'任务标题',displayKey:'TASK-9',revision:3},node:{nodeId:c.input.scope.nodeId,title:'当前节点',revision:2}}
      if(c.input.action==='task.session.list')return{sessions:[],nextCursor:null}
      if(c.input.action==='task.continuation.get')return{subject:current.subject,plan:{owner,manifest:{inlineContext:{value:{taskId:'task',nodeId:'current-focus'}}}}}
      if(c.input.action==='project.work.context')return{subject:current.subject}
      if(c.input.action==='project.work.list')return{subject:current.subject,items:[]}
    }
    if(component==='project-management'){
      if(c.action==='project.get')return{subject:current.subject,project:{projectId:'project',name:'项目名称',revision:2}}
      if(c.action==='binding.list')return{contractVersion:1,selection:{bindingId:'binding',revision:1},bindings:[{projectId:'project',bindingId:'binding',revision,root:'/current/root'}]}
      if(c.action==='binding.selected')return{project:{projectId:'project',name:'项目名称',revision:2},contractVersion:1,valid:true,selection:{bindingId:'binding',revision:1},subject:current.subject,root:'/current/root',binding:{projectId:'project',bindingId:'binding',revision,root:'/current/root'}}
    }
    if(component==='agent-management'){
      if(c.action==='work.history'){enteredHistory?.();await historyGate;if(historyFailure)throw new Error('controlled history unavailable');return missing?[]:sources}
      if(c.action==='work.instances' && rejectNewProbe)throw new Error('recent preview must not inspect new configuration')
      if(c.action==='work.instances')return{contractVersion:1,instances:[{selected:true,owner,name:'iCode',capability:{status:'supported'}}]}
      if(c.action==='work.preview'){
        if(Array.isArray(c.items))return c.items.map((item:{native:{cwd:string}})=>blocked ? {available:false,reason:'原会话被其他进程占用',cwd:item.native.cwd} : {configuration:{role:'old-role',model:'old-model'},configurationRevision:'original-config',roleName:'原角色',modelName:'原模型',instanceName:'原实例',instanceRevision:'original-instance',cwd:item.native.cwd,title:'实际原生标题',state:nativeState})
        return c.native ? blocked ? {available:false,reason:'原会话被其他进程占用'} : {configuration:{role:'old-role',model:'old-model'},configurationRevision:'original-config',roleName:'原角色',modelName:'原模型',instanceName:'原实例',instanceRevision:'original-instance',cwd:source.native.cwd,title:'实际原生标题',state:nativeState} : {configuration:{role:'new-role',model:'new-model'},configurationRevision:configRevision,roleName:'新角色',modelName:'新模型',instanceName:'新实例',instanceRevision:'current-instance'}
      }
    }
    throw new Error('Preview must not invoke a write or launch: '+c.action)
  }
  try{
    const environment=await coordinator.environment('project',call)
    assert.equal(environment.available,true)
    if(environment.available){assert.equal(environment.root,'/current/root');assert.equal(environment.plan.modelName,'新模型');assert.equal(environment.binding.revision,revision)}
    await assert.rejects(access(dataDir),{code:'ENOENT'})
    const scope={projectId:'project',taskId:'task',nodeId:'current-focus'}
    const first=await coordinator.preview(scope,call)
    assert.equal(first.projectName,'项目名称');assert.equal(first.taskTitle,'任务标题');assert.equal(first.taskKey,'task');assert.equal(first.nodeTitle,'当前节点')
    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      assert.match(first.manualGuidance ?? '', /主动在 Linux 上启动 iCode.*自然语言.*Teams 配置管理/)
    }
    assert.equal(first.recent.exists,false);assert.equal(first.newSession.cwd,'/current/root');assert.equal(first.newSession.modelName,'新模型')
    await assert.rejects(access(dataDir),{code:'ENOENT'})
    missing=false;const recent=await coordinator.preview(scope,call)
    assert.equal(recent.recent.session?.title,'实际原生标题');assert.equal(recent.recent.session?.state,'restorable');assert.equal(recent.recent.cwd,'/original/fixed/root');assert.equal(recent.recent.modelName,'原模型');assert.equal(recent.recent.sourceRequestId,'original-request')
    sources.push({...source,requestId:'older-request',native:{...source.native,sessionId:'older-native'},successfulAt:'2026-11-05T08:00:00Z'})
    const directory = await coordinator.associatedSessions(scope, call)
    assert.deepEqual(directory.sessions.map(item=>item.requestId),['original-request','older-request'])
    assert.equal(directory.hasMore,false)
    const exact = await coordinator.preview(scope,call,'recent','older-request')
    assert.equal(exact.recent.sourceRequestId,'older-request','explicit association wins over the latest timestamp')
    const foreign = await coordinator.preview({...scope,nodeId:'other-focus'},call,'recent','older-request')
    assert.equal(foreign.recent.available,false,'a request ID alone cannot cross the business object boundary')
    assert.equal((await coordinator.associatedSessions({...scope,nodeId:'other-focus'},call)).sessions.length,0)
    await assert.rejects(coordinator.associatedSessions(scope,call,-1),/offset/)
    sources.pop()
    const recentList = await coordinator.recentSessions('project', call)
    assert.equal(recentList.sessions.length, 1)
    assert.deepEqual(recentList.sessions[0].scope, {projectId:'project',taskId:'task',nodeId:'current-focus'})
    assert.equal(recentList.sessions[0].title, '实际原生标题')
    assert.equal(recentList.sessions[0].requestId, 'original-request')
    assert.equal(recentList.sessions[0].successfulAt, source.successfulAt)
    assert.equal(recentList.sessions[0].available, true)
    await assert.rejects(access(dataDir),{code:'ENOENT'})
    const sameTask=await coordinator.preview({...scope,nodeId:'other-focus'},call);assert.equal(sameTask.recent.available,false,'a different node cannot discover the selected node session');assert.equal(sameTask.recent.sourceRequestId,undefined)
    nativeState='open';const opened=await coordinator.preview(scope,call);assert.equal(opened.recent.session?.state,'open');assert.notEqual(opened.recent.proof,recent.recent.proof)
    blocked=true;const unavailable=await coordinator.preview(scope,call);assert.equal(unavailable.recent.exists,true);assert.equal(unavailable.recent.available,false);assert.match(unavailable.recent.reason!,/其他进程/);assert.equal(unavailable.newSession.available,true)
    blocked=false
    let releaseHistory!: () => void
    historyGate = new Promise<void>(resolve => { releaseHistory = resolve })
    const historyEntered = new Promise<void>(resolve => { enteredHistory = resolve })
    let recentSettled = false
    const slowRecent = coordinator.preview(scope, call, 'recent').then(value => { recentSettled = true; return value })
    await historyEntered
    const beforeNewPart = calls.length
    const newPart = await coordinator.preview(scope, call, 'new')
    assert.equal(newPart.newSession.available, true)
    assert.equal(newPart.newSession.proof, unavailable.newSession.proof)
    assert.equal('recent' in newPart, false, 'new projection does not invent a recent-session result')
    assert.equal(recentSettled, false, 'new configuration completes while old history is still blocked')
    assert.equal(calls.slice(beforeNewPart).some(c => c.action === 'work.history' || c.action === 'work.preview' && c.native || c.input?.action === 'task.continuation.get'), false)
    releaseHistory(); historyGate = undefined; enteredHistory = undefined
    const recentPart = await slowRecent
    assert.equal(recentPart.recent.available, true)
    assert.equal(recentPart.recent.proof, opened.recent.proof, 'split and full previews share the same authorization fingerprint')
    assert.equal('newSession' in recentPart, false, 'recent projection does not invent a new-session result')
    rejectNewProbe = true
    const beforeRecentPart = calls.length
    assert.equal((await coordinator.preview(scope, call, 'recent')).recent.available, true)
    assert.equal(calls.slice(beforeRecentPart).some(c => c.action === 'binding.selected' || c.action === 'work.instances' || c.action === 'work.preview' && !c.native), false)
    rejectNewProbe = false; historyFailure = true
    await assert.rejects(coordinator.preview(scope, call, 'recent'), /controlled history unavailable/)
    assert.equal((await coordinator.preview(scope, call, 'new')).newSession.available, true)
    revision++
    const beforeStale = calls.length
    const stale=await coordinator.call({action:'icode.entry.open',scope,mode:'new',operationId:'stale-directory',previewProof:first.newSession.proof},call)
    assert.equal(stale.reason,'preview-changed');await assert.rejects(access(dataDir),{code:'ENOENT'})
    assert.equal(calls.slice(beforeStale).some(c => c.action === 'work.history' || c.action === 'work.preview' && c.native), false, 'launch validation inspects only the selected new-session configuration')
    historyFailure = false
    const config=await coordinator.preview(scope,call);configRevision='changed-model-content'
    assert.equal((await coordinator.call({action:'icode.entry.open',scope,mode:'new',operationId:'stale-model',previewProof:config.newSession.proof},call)).reason,'preview-changed')
    await assert.rejects(access(dataDir),{code:'ENOENT'})
    const project=await coordinator.preview({projectId:'project'},call);assert.equal(project.taskTitle,undefined);assert.equal(project.recent.exists,false)
    assert.equal(calls.some(c=>/prepare|\.start|\.load|\.return|\.resume|\.abandon/.test(c.action)),false)
    const before=calls.length;current={...identity,subject:'changed-user'}
    const changed=await coordinator.preview(scope,call);assert.notEqual(changed.newSession.proof,config.newSession.proof);assert.ok(calls.length>before)
    const {mkdir,writeFile} = await import('node:fs/promises')
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const pendingCommand = {action:'icode.entry.open',scope,mode:'new',operationId:'saved-pending'}
    const partition = hash([current,'device','project','task'])
    await mkdir(join(dataDir,'icode-entry'),{recursive:true})
    await writeFile(join(dataDir,'icode-entry',partition+'.json'),JSON.stringify({schema:1,partition,sequence:0,uses:{},operations:{'saved-pending':{digest:hash([scope,'new'])}},pending:{operationId:'saved-pending',entry:pendingCommand,source,phase:'check'}}))
    historyFailure = true
    const withPending = await coordinator.preview(scope,call,'new')
    assert.deepEqual(withPending.pendingOperation,pendingCommand,'new projection retains the original operation without waiting for history')
    historyFailure = false
    historyGate = new Promise<void>(resolve => { releaseHistory = resolve })
    const lateHistoryEntered = new Promise<void>(resolve => { enteredHistory = resolve })
    const lateRecent = coordinator.preview(scope,call,'recent')
    await lateHistoryEntered
    await writeFile(join(dataDir,'icode-entry',partition+'.json'),JSON.stringify({schema:1,partition,sequence:0,uses:{},operations:{'saved-pending':{digest:hash([scope,'new']),result:{status:'opened',message:'已打开'}}}}))
    releaseHistory()
    assert.equal((await lateRecent).pendingOperation,undefined,'late recent discovery cannot take ownership of an already completed operation')
    assert.equal(calls.some(c=>/prepare|\.start|\.load|\.return|\.resume|\.abandon/.test(c.action)),false)

  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('session title and time discovery retains unread provider pages and original native scope',{category:'unit',reason:'The production Task wrapper filters only authorized provider pages, pins query cursors to identity/directory and never resumes, captures or guesses sessions from disk.'},async()=>{
  const calls:any[]=[],nativeCursors:unknown[]=[];let root='/original/project',current=identity,switchAccount=false
  const call=async(component:string,c:any):Promise<any>=>{
    calls.push({component,...c})
    if(component==='account-access'){if(c.action==='request-identity')return current;return {task:{projectId:'project',taskId:'task'}}}
    if(component==='project-management')return c.action==='binding.list'?{contractVersion:1,selection:{bindingId:'binding'},bindings:[{projectId:'project',bindingId:'binding',revision:1}]}:{valid:true,root}
    if(component==='agent-management'){
      if(c.action==='work.instances')return {instances:[{owner,name:'iCode',selected:true}]}
      if(c.action==='work.defaults'){if(switchAccount)current={...identity,subject:'changed'};return {configuration:{role:'role',model:'model'}}}
      if(c.action==='work.native.list'){
        nativeCursors.push(c.cursor);assert.equal(c.cwd,root);assert.deepEqual(c.owner,owner)
        return c.cursor===undefined?{sessions:[{cwd:root,id:'unrelated',title:'部署',updatedAt:'2026-11-06T01:00:00Z'}],cursor:'provider-next'}:{sessions:[{cwd:root,id:'found',title:'接口变更讨论',updatedAt:'2026-11-06T01:00:00Z'},{cwd:root,id:'old',title:'接口变更讨论',updatedAt:'2026-11-04T01:00:00Z'},{cwd:root,id:'unknown-time',title:'接口变更讨论'}]}
      }
    }
    throw new Error('Unexpected session discovery effect')
  }
  const query={action:'task.session.options',scope:{projectId:'project',taskId:'task'},query:'接口 变更',from:'2026-11-06T00:00:00+08:00',before:'2026-11-07T00:00:00+08:00'}
  const first=await taskSessionAction(query,call,businessUrl) as any
  assert.deepEqual(first.sources,[]);assert.equal(first.hasMore,true)
  const next=await taskSessionAction({...query,cursor:first.nextCursor},call,businessUrl) as any
  assert.equal(next.sources[0].sessionId,'found');assert.equal(next.sources[0].updatedAt,'2026-11-06T01:00:00Z');assert.equal(next.timeUnknownCount,1);assert.equal(next.hasMore,false)
  assert.deepEqual(nativeCursors,[undefined,'provider-next']);assert.equal(calls.some(c=>/resume|capture|prepare|native.call/.test(c.action)),false)
  await assert.rejects(taskSessionAction({...query,query:'different',cursor:first.nextCursor},call,businessUrl),/filter changed/)
  root='/new/project';await assert.rejects(taskSessionAction({...query,cursor:first.nextCursor},call,businessUrl),/filter changed/)
  switchAccount=true;await assert.rejects(taskSessionAction(query,call,businessUrl),/identity changed/)
})

caseTest('recent iCode sessions use successful local visits and reject corrupt history or changed accounts', {category:'unit',reason:'Real durable entry records must order the original successful sessions by use, preserve their node scopes and propagate corrupt storage and account changes without launching anything.'},async()=>{
  const {ICodeEntryCoordinator}=await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const {mkdir,writeFile}=await import('node:fs/promises')
  const root=await mkdtemp(join(tmpdir(),'workbench-recent-')),deviceId='workbench-device'
  const first={kind:'context',projectId:'project',taskId:'first',nodeId:'original-node',requestId:'first-request',owner,native:{sessionId:'first-native',cwd:'/first'},successfulAt:'2026-11-06T08:00:00Z',ready:true}
  const second={...first,taskId:'second',requestId:'second-request',native:{sessionId:'second-native',cwd:'/second'},successfulAt:'2026-11-07T08:00:00Z'}
  const coordinator=new ICodeEntryCoordinator({dataDir:root,businessUrl,device:{nodeId:deviceId} as any})
  let current=identity,changeAtEnd=false,identityReads=0
  const call=async(component:string,command:any):Promise<any>=>{
    if(component==='account-access'&&command.action==='request-identity'){identityReads++;return changeAtEnd&&identityReads>1?{...current,subject:'different'}:current}
    if(component==='agent-management'&&command.action==='work.history')return [second,first]
    throw new Error('Recent history must remain read only: '+command.action)
  }
  coordinator.preview=async scope=>{const original=scope.taskId==='first'?first:second;return {projectName:'项目',taskTitle:scope.taskId,recent:{exists:true,available:true,proof:'fixed',sourceRequestId:original.requestId,session:{title:`会话 ${scope.taskId}`,state:'restorable'}},newSession:{available:false,proof:'none'},sharedSessions:[]}}
  try{
    const partition=createHash('sha256').update(JSON.stringify([identity,deviceId,'project','first'])).digest('hex')
    const file=join(root,'icode-entry',partition+'.json'),nativeKey=JSON.stringify([owner.adapterId,owner.instanceId,owner.environment,first.native.sessionId])
    await mkdir(join(root,'icode-entry'))
    await writeFile(file,JSON.stringify({schema:1,partition,sequence:1,operations:{},uses:{[nativeKey]:{at:'2026-11-12T03:00:00Z',sequence:1}}}))
    const result=await coordinator.recentSessions('project',call)
    assert.deepEqual(result.sessions.map(item=>item.requestId),['first-request','second-request'])
    assert.equal(result.sessions[0].successfulAt,'2026-11-12T03:00:00Z')
    assert.equal(result.sessions[0].scope.nodeId,'original-node')
    identityReads=0;changeAtEnd=true;await assert.rejects(coordinator.recentSessions('project',call),/identity changed/)
    changeAtEnd=false;await writeFile(file,'corrupt');await assert.rejects(coordinator.recentSessions('project',call),/JSON|Unexpected/)
    current={...identity,serviceBindingId:'sha256:'+'b'.repeat(64)};await assert.rejects(coordinator.recentSessions('project',call),/service binding/)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('project fork loads complete native history before current target task context and independently repairs association', { category: 'unit', reason: 'The production task fork wrapper must keep source provenance independent of target task, reauthorize each stage, and recover a lost association response without creating another native copy.' }, async () => {
  const targetScope = {projectId:'project',taskId:'different-task',nodeId:'different-node',linkId:'fork-link'}
  const request = {action:'task.session.fork.prepare',projectId:'project',sessionId:'source-session',snapshotId:'version-ten',requestId:'fork-request',owner,directory:{bindingId:'binding',expectedRevision:1},configuration:{role:'code',model:'model'},targetScope}
  const steps: string[] = []
  let saved: any, historyLoaded = false, loseAssociation = true, allowed = true
  const native: any = {requestId:request.requestId,projectId:'project',stage:'prepared',historyLoaded:false,sourceSnapshot:{snapshotId:'version-ten'},directory:request.directory,owner,configuration:request.configuration}
  const context: any = {requestId:request.requestId,preparation:'prepared',context:'not-loaded',start:'not-started',association:{status:'not-linked'}}
  const call = async (component: string, raw: unknown): Promise<any> => {
    const c = raw as any
    if (component === 'account-access') {
      if (c.action === 'request-identity') return identity
      assert.deepEqual(c.expectedIdentity,identity)
      if (!allowed) throw Object.assign(new Error('membership revoked'),{status:403})
      const value = c.input
      if (value.action === 'task.session.fork.bind') {saved ??= structuredClone(value.request);assert.deepEqual(value.request,saved);return saved}
      if (value.action === 'task.session.fork.binding.get') return saved
      if (value.action === 'task.continuation.get') { assert.equal(value.requireCurrent, true); return { subject: identity.subject } }
      if (value.action === 'task.continuation.prepare') {
        assert.equal(historyLoaded,true);assert.deepEqual(value.scope,targetScope);assert.equal(value.snapshotId,null);steps.push('task-context')
        return {plan:{projectId:'project',owner,directory:request.directory,configuration:request.configuration,manifest:{version:'task-version',inlineContext:{value:{...targetScope,roundId:'current-round'}}}}}
      }
      if (value.action === 'task.session.link') {
        assert.equal(context.context,'loaded');assert.equal(value.sessionId,'independent-child');assert.equal(value.roundId,'current-round');assert.deepEqual(value.scope,targetScope);steps.push('association')
        if (loseAssociation) {loseAssociation=false;throw new Error('association response lost')}
        return {}
      }
    }
    if (component === 'session-management') {
      if (c.action === 'project-session.fork.prepare') {assert.equal(c.targetScope,undefined);assert.equal(c.sessionId,'source-session');steps.push('native-prepare');return native}
      if (c.action === 'project-session.fork.load') {historyLoaded=true;steps.push('native-history');Object.assign(native,{stage:'loaded',historyLoaded:true,native:{sessionId:'new-native-id',cwd:'/recipient'},nativeImport:{mapping:[{sourceRoot:'/author',targetRoot:'/recipient'}]},projectSessionId:'independent-child'});return native}
      if (c.action === 'project-session.fork.get') return native
    }
    if (component === 'agent-management') {
      if (c.action === 'context.prepare') {assert.equal(historyLoaded,true);assert.deepEqual(c.resume,native.native);assert.equal(c.plan.manifest.inlineContext.value.taskId,'different-task');return context}
      if (c.action === 'context.load') {Object.assign(context,{context:'loaded',start:'started',native:native.native});return context}
      if (c.action === 'context.get') return context
      if (c.action === 'context.link') {context.association={status:'linked',id:c.associationId};return context}
    }
    throw new Error(`Unexpected task fork dependency ${component}:${c.action}`)
  }
  assert.equal((await taskSessionAction(request,call,businessUrl) as any).historyLoaded,false)
  assert.deepEqual(steps,['native-prepare'])
  const load = {action:'task.session.fork.load',projectId:'project',requestId:'fork-request'}
  await assert.rejects(taskSessionAction(load,call,businessUrl),/association response lost/)
  assert.deepEqual(steps.slice(0,4),['native-prepare','native-history','task-context','association'])
  const observed = await taskSessionAction({...load,action:'task.session.fork.get'},call,businessUrl) as any
  assert.equal(observed.taskContext,undefined);assert.equal(steps.filter(s=>s==='association').length,1)
  const recovered = await taskSessionAction(load,call,businessUrl) as any
  assert.equal(recovered.taskContext.association.id,'fork-link');assert.equal(recovered.projectSessionId,'independent-child')
  assert.equal(steps.filter(s=>s==='native-prepare').length,1)
  allowed=false
  await assert.rejects(taskSessionAction(load,call,businessUrl),/membership revoked/)
  assert.equal(steps.filter(s=>s==='native-history').length,2)
})

caseTest('task session boundary rejects removed sharing and import commands', {category:'unit',reason:'Removed public commands cannot bypass project visibility and the independent project fork workflow.'},async()=>{
  for (const action of ['task.session.import.prepare','task.session.capture.once','task.session.capture','task.session.sync','task.session.revoke','task.session.attach']) {
    let forwarded=false
    await assert.rejects(()=>taskSessionAction({action},async(component,raw)=>{
      if(component==='account-access' && (raw as any).action==='request-identity')return identity
      forwarded=true;throw new Error('Removed command reached a provider')
    },businessUrl),/Unsupported task context action/)
    assert.equal(forwarded,false)
  }
})

caseTest('real iCode page acknowledges durable startup and completes one native session beyond the HTTP deadline', { timeout: 60000, category: 'unit', reason: 'Chromium uses real HTTP and production modal, background receipts, profile parsing, project entry, project launch and WorkLaunchCoordinator. Production polling defaults (240 x 1500ms = 360s) are asserted while the isolated worker uses a 1.5s HTTP deadline and a 3.5s controlled model delay with 25ms UI polling to exceed both the HTTP deadline and the former 120-poll limit; project storage and native/model/terminal endpoints are isolated.' }, async () => {
  const { mkdir, writeFile, realpath, copyFile } = await import('node:fs/promises')
  const { resolveWorkConfiguration } = await import('../../../domain/agent-adapter-icode/src/client/work-launch.js')
  const { previewNativeWork } = await import('../../../domain/agent-adapter-icode/src/client/work-preview.js')
  const { disposeReadonlyConfigAcps } = await import('../../../domain/agent-adapter-icode/src/client/configuration/acp.js')
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { WorkLaunchCoordinator } = await import('../../../foundation/agent-execution/src/client/work-launch.js')
  const { AgentAdapterRegistry } = await import('../../../foundation/agent-execution/contracts/adapter-registry.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'entry-native-config-')))
  const configRoot = join(root, 'config'), entry = join(root, process.platform === 'win32' ? 'node.exe' : 'native.cjs'), entryData = join(root, 'entry')
  const nativeOwner = { adapterId: 'chrys', instanceId: entry, environment: 'local' as const }
  const binding = { projectId: 'project', bindingId: 'binding', revision: 1, root }
  const nativeDefaults = resolveWorkConfiguration([{ name: 'Code', displayName: 'Code Agent' }], [{ id: 'model', name: 'Human Model' }], [{ key: 'default_agent', baseValue: 'Code' }, { key: 'model_profile', baseValue: 'model' }], { name: 'Code' })
  assert.deepEqual(nativeDefaults, { role: 'Code', model: 'model', roleLabel: 'Code Agent', modelLabel: 'Human Model' })
  await mkdir(join(configRoot, 'agents'), { recursive: true }); await mkdir(join(configRoot, 'models'), { recursive: true })
  await writeFile(join(configRoot, 'agents', 'Code.yaml'), 'name: Code\ninstructions: Work\n')
  await writeFile(join(configRoot, 'models', 'model.yaml'), 'id: model\nname: Human Model\napi_key: isolated-test\n')
  if (process.platform === 'win32') await copyFile(process.execPath, entry)
  await writeFile(process.platform === 'win32' ? join(root, 'acp') : entry, `#!/usr/bin/env node
const rl=require('node:readline');rl.createInterface({input:process.stdin}).on('line',line=>{const v=JSON.parse(line);if(v.id===undefined)return;let result;
if(v.method==='initialize')result={protocolVersion:1,agentInfo:{name:'iCode',version:'0.29.2'},agentCapabilities:{loadSession:true}};
else if(v.method==='_profiles/agents/list')result={agents:[{name:'Code'}]};else if(v.method==='_profiles/models/list')result={models:[{id:'model',name:'Human Model'}]};
else if(v.method==='_profiles/agents/read')result={profile:{name:'Code'}};else if(v.method==='_profiles/models/read')result={profile:{id:'model',name:'Human Model'}};
else throw new Error('Unexpected native preview effect: '+v.method);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,result})+'\\n')});`, { mode: 0o700 })
  const installation = { entry, target: entry, method: 'external' as const, owner: 'test', version: '0.29.2', environment: { HOME: root }, paths: { config: { path: configRoot, confidence: 'verified' as const } } }
  const instance = { owner: nativeOwner, name: 'iCode', selected: true, capability: { status: 'supported' }, installation: { id: entry, kind: 'cli', entry, target: entry, configRoot, version: '0.29.2', checkedAt: new Date().toISOString(), status: 'available' } }
  const works = new Map<string, any>(), nativeEffects: string[] = [], executionCommands: any[] = []
  let rejectPreflight = true, modelDelay = 0, nativeSessionId = 'native-new'
  const pageDependencies: string[] = []
  const projectContext: WorkContext = { summary: 'Project task management', sources: [], basis: [], guidance: [], skills: [], reads: [], returns: [] }
  const directoryResult = () => ({ contractVersion: 1, subject: identity.subject, valid: true, root, binding, bindingState: 'unchanged' })
  const executor = new WorkLaunchCoordinator({ dataDir: join(root, 'execution'), businessUrl, device: { nodeId: 'device' } as any,
    resources: { skills: async () => [] }, launcher: { root, profile: 'source', commandPath: '/isolated/teams', invocation: { command: '/isolated/teams', args: [] } },
    dispatch: { call: async (target, raw) => {
      const c = raw as any
      if (target === 'team-collaboration' && c.action === 'work.authorize') return { subject: identity.subject, serviceBinding: businessUrl }
      if (target === 'agent-resources' && c.action === 'builtin.obtain') return []
      assert.equal(target, 'project-management')
      if (c.action === 'launch.authority') return { contractVersion: 1, subject: identity.subject }
      if (c.action === 'launch.project') return { contractVersion: 1, subject: identity.subject, project: { projectId: c.projectId }, permissions: { read: true } }
      assert.ok(['launch.directory-resolve', 'launch.directory-verify'].includes(c.action)); return directoryResult()
    } },
  }, new AgentAdapterRegistry(['agent-adapter-icode']))
  const adapter = async (target: string, raw: unknown): Promise<any> => {
    assert.equal(target, 'agent-adapter-icode'); const v = raw as any
    if (v.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: target, actions: ['work.capabilities', 'work.preflight', 'work.start'] }
    const c = v.command
    if (c.action === 'work.capabilities') return { status: 'supported' }
    if (c.action === 'work.preflight') {
      assert.deepEqual(c.plan.configuration, { role: 'Code', model: 'model' })
      return rejectPreflight ? { status: 'blocked', error: 'isolated configuration unavailable' } : { status: 'ready', requestSha256: 'a'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) } }
    }
    nativeEffects.push(c.action)
    assert.equal(c.preparation.role, 'Code'); assert.equal(c.preparation.model, 'model'); assert.equal(c.preparation.cwd, root)
    if (c.action === 'work.bootstrap.create') { nativeSessionId = nativeEffects.length === 1 ? 'native-new' : 'native-new-' + nativeEffects.length; return { stage: 'created', sessionId: nativeSessionId } }
    if (c.action === 'work.bootstrap.send') { if (modelDelay) await new Promise(resolve => setTimeout(resolve, modelDelay)); return { stage: 'prepared', sessionId: nativeSessionId } }
    if (c.action === 'work.bootstrap.open') return { stage: 'opened', sessionId: nativeSessionId }
    throw new Error(`Unexpected native effect ${c.action}`)
  }
  const call = async (target: string, c: any): Promise<any> => {
    if (target === 'account-access') {
      if (c.action === 'request-identity') return identity
      const v = c.input
      if (v.action === 'project.work.context') return { subject: identity.subject, context: projectContext }
      if (v.action === 'project.work.list') return { subject: identity.subject, items: [...works.values()] }
      if (v.action === 'project.work.reserve') { if (!works.has(v.workId)) works.set(v.workId, { ...v, actorId: identity.subject, revision: 1, attempts: [], reservedRequestId: v.requestId }); return { result: works.get(v.workId) } }
      if (v.action === 'project.work.get') return { subject: identity.subject, work: works.get(v.workId), context: projectContext }
      if (v.action === 'project.work.observe') { const work = works.get(v.workId); const i = work.attempts.findIndex((a: any) => a.requestId === v.attempt.requestId); if (i < 0) work.attempts.push(v.attempt); else work.attempts[i] = v.attempt; work.revision++; return { result: work } }
    }
    if (target === 'project-management') {
      if (c.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Test project', revision: 1 } }
      if (c.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding', revision: 1 }, bindings: [binding] }
      if (c.action === 'binding.selected') return {...directoryResult(),project:{projectId:'project',name:'Test project',revision:1},selection:{bindingId:'binding',revision:1}}
    }
    if (target === 'agent-management') {
      if (c.action === 'work.instances') return { contractVersion: 1, instances: [instance] }
      if (c.action === 'work.preview') return { ...await previewNativeWork(installation, join(root, 'terminal'), nativeDefaults), instanceRevision: 'one', instanceName: 'iCode' }
      if (c.action === 'work.history') return []
      executionCommands.push(structuredClone(c)); return executor.call('team-collaboration', c, [instance], adapter)
    }
    if (target === 'session-management' && c.action === 'project-session.assign') { assert.equal(c.projectId, 'project'); assert.equal(c.sessionId, nativeSessionId); assert.deepEqual(c.expectedIdentity, identity); return {} }
    throw new Error(`Unexpected entry dependency ${target}:${c.action}`)
  }
  const entryConfig = { dataDir: entryData, businessUrl, device: { nodeId: 'device' } as any }
  const command = { action: 'icode.entry.open', operationId: 'first', scope: { projectId: 'project' }, mode: 'new' }
  try {
    const coordinator = new ICodeEntryCoordinator(entryConfig)
    const failed = await coordinator.call(command, call)
    assert.equal(failed.status, 'attention'); assert.match(failed.message, /isolated configuration unavailable/); assert.deepEqual(nativeEffects, [])
    const originalId = failed.requestId!
    const stateFile = join(entryData, 'icode-entry', (await readdir(join(entryData, 'icode-entry'))).find(name => name.endsWith('.json'))!)
    const original = JSON.parse(await readFile(stateFile, 'utf8')).pending
    rejectPreflight = false
    const restarted = new ICodeEntryCoordinator(entryConfig)
    const opened = await restarted.call({ ...command, operationId: 'explicit-new' }, call)
    assert.equal(opened.status, 'opened'); assert.equal(opened.sessionId, 'native-new'); assert.notEqual(opened.requestId, originalId)
    assert.deepEqual(nativeEffects, ['work.bootstrap.create', 'work.bootstrap.send', 'work.bootstrap.open'])
    const state = JSON.parse(await readFile(stateFile, 'utf8'))
    assert.equal(state.pending, undefined); assert.deepEqual(state.unresolved, [original]); assert.equal(works.size, 2)
    assert.equal(executionCommands.filter(c => c.action === 'work.prepare').length, 2)
    assert.equal(executionCommands.some(c => c.action === 'work.start' && c.requestId === originalId), false)
    const duplicate = await restarted.call({ ...command, operationId: 'explicit-new' }, call)
    assert.deepEqual(duplicate, opened); assert.equal(nativeEffects.length, 3)

    const { createServer } = await import('node:http')
    const { build } = await import('esbuild')
    const { IsolatedPlugin } = await import('../../../../framework/shared/plugin-isolation/isolated-plugin.js')
    const { createPluginIsolationObservation } = await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
    const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
    const { installLogger } = await import('../../../../observability/telemetry/src/logger.js')
    const { pathToFileURL } = await import('node:url'), { symlink } = await import('node:fs/promises')
    const pluginFile = join(root, 'team-collaboration.mjs')
    await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'junction')
    await build({ entryPoints: ['business/domain/team-collaboration/src/client/index.ts'], bundle: true, packages: 'external', format: 'esm', platform: 'node', outfile: pluginFile, logLevel: 'silent', define: { BUNDLE_VERSION: '"1.0.0-test"' } })
    const observed = observedTestContext('entry-page-test')
    const logs = installLogger(observed.context, join(root, 'logs'), 'entry-page-test')
    const { ICODE_ENTRY_MAX_FOLLOWUPS, ICODE_ENTRY_POLL_INTERVAL_MS } = await import('../../../domain/team-collaboration/src/client/ui/experience-icode.js')
    assert.equal(ICODE_ENTRY_POLL_INTERVAL_MS, 1500)
    assert.equal(ICODE_ENTRY_MAX_FOLLOWUPS, 240)
    assert.ok(ICODE_ENTRY_MAX_FOLLOWUPS * ICODE_ENTRY_POLL_INTERVAL_MS > 180_000, 'production polling window must exceed the former 3-minute limit')
    const hostBudgetMs = 1_500
    const worker = await IsolatedPlugin.start(observed.context, { observation: createPluginIsolationObservation(observed.context), journalDirectory: join(root, 'worker-journal'), componentId: 'team-collaboration', version: '1.0.0-test', hostApi: '5', moduleUrl: pathToFileURL(pluginFile).href, config: { ...entryConfig, device: { nodeId: 'device' }, dependencies: true, hostDispatch: true } }, 5000, hostBudgetMs)
    worker.setBackgroundCall(async (target, value) => { pageDependencies.push(target + ':' + (value as any).action); return call(target, value) })
    worker.setDispatch(async (target, value, _headers, options) => { assert.equal(target, 'agent-management'); assert.equal(options?.timeoutMs, 300_000); return call(target, value) })
    const jobs = {
      call: (command: { action: string }, _call?: unknown) => worker.invoke('call', [command], {
        callPlugin: command.action !== 'icode.entry.status' ? call : async (target, value) => {
          assert.equal(target, 'account-access')
          assert.deepEqual(value, { action: 'request-identity' })
          return call(target, value)
        },
      }) as Promise<any>,
      dispose: () => worker.dispose(),
    }
    const ui = join(root, 'page.js'), requests: Array<{ command: any; elapsed: number }> = []
    await build({ stdin: { contents: `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {ConfigProvider} from 'antd';import {ScopedICode} from './business/domain/team-collaboration/src/client/ui/experience-icode.tsx';import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
const context={signal:new AbortController().signal,observation:browserObservation,regionInput:{requestIdentity:${JSON.stringify(identity)}}};
function Page(){const [open,setOpen]=useState(true);return <ConfigProvider theme={globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? { token: { motion: false } } : undefined}>{open?<ScopedICode context={context} input={{access:'owner',project:{id:'project',name:'Test project'}}} scope={{kind:'project'}} mode="new" pollIntervalMs={25} close={()=>setOpen(false)}/>:<div role="status">会话已打开</div>}</ConfigProvider>}createRoot(document.getElementById('root')).render(<Page/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: ui, logLevel: 'silent', define: { BUNDLE_VERSION: '"test"', 'process.env.NODE_ENV': '"production"' } })
    const server = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST') { res.setHeader('content-type', 'text/html'); res.end('<div id="root"></div><script>' + await readFile(ui, 'utf8') + '</script>'); return }
        if (req.url?.includes('/api/otlp/')) { res.end('{}'); return }
        assert.deepEqual(JSON.parse(String(req.headers['x-icode-expected-identity'])), identity)
        assert.equal(req.headers['x-icode-business-call-timeout-ms'], undefined, 'page never widens its request deadline')
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const command = JSON.parse(Buffer.concat(chunks).toString()), started = performance.now()
        const result = await jobs.call(command, call)
        requests.push({ command, elapsed: performance.now() - started }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ result }))
      } catch (error) { res.statusCode = 500; res.end(JSON.stringify({ error: String(error) })) }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const browser = await launchTestBrowser()
    try {
      modelDelay = 3_500
      const page = await browser.newPage(); page.setDefaultTimeout(30_000)
      const address = server.address() as { port: number }
      await page.goto(`http://127.0.0.1:${address.port}`)
      const button = page.getByRole('button', { name: '新建会话', exact: true })
      await button.waitFor(); await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('button[aria-label="新建会话"]')?.disabled)
      const started = performance.now(); await button.click()
      await page.getByRole('button', { name: '正在创建…', exact: true }).waitFor()
      assert.ok(performance.now() - started < hostBudgetMs, 'submission acknowledges before native/model work completes')
      await page.getByText('会话已打开', { exact: true }).waitFor()
      const elapsed = performance.now() - started
      assert.ok(elapsed >= modelDelay && modelDelay > hostBudgetMs)
      assert.equal(requests.filter(item => item.command.action === 'icode.entry.open').length, 1)
      assert.ok(requests.filter(item => item.command.action === 'icode.entry.status').length >= 10)
      assert.equal(requests.filter(item => item.command.action === 'icode.entry.check').length, 0)
      assert.deepEqual(nativeEffects.slice(3), ['work.bootstrap.create', 'work.bootstrap.send', 'work.bootstrap.open'])
      const submitted = requests.find(item => item.command.action === 'icode.entry.open')!
      assert.ok(submitted.elapsed < 5_000)
      const beforeDuplicate = nativeEffects.length
      assert.equal((await jobs.call(submitted.command, call)).status, 'opened')
      assert.equal(nativeEffects.length, beforeDuplicate)
      assert.equal(pageDependencies.filter(action => action === 'agent-management:work.preview').length, 1, 'submission reuses its freshly verified preview instead of launching a second ACP preview')
      assert.equal(pageDependencies.filter(action => action === 'project-management:binding.selected').length, 1, 'submission resolves the selected directory once')
      const evidence = { submitMs: submitted.elapsed, completionMs: elapsed, modelDelayMs: modelDelay, pollCount: requests.filter(item => item.command.action === 'icode.entry.status').length, nativeEffects: nativeEffects.slice(3), dependencies: pageDependencies }
      await writeFile(join(tmpdir(), 'icode-entry-page-budget-' + process.pid + '.json'), JSON.stringify(evidence, null, 2))
    } finally {
      const cleanup = await Promise.allSettled([jobs.dispose(), browser.close(), new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))])
      await logs.close(); await observed.context.fiber.dispose()
      for (const outcome of cleanup) if (outcome.status === 'rejected') throw outcome.reason
    }

  } finally {
    await disposeReadonlyConfigAcps(configRoot)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('entry job receipts isolate accounts, survive a worker restart and never repeat native work during status polling', { category: 'unit', reason: 'Exercises durable background admission and recovery before native effects, including duplicate payload conflicts, another account, interrupted admission, and explicit restart recovery.' }, async () => {
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const dataDir = await mkdtemp(join(tmpdir(), 'entry-jobs-'))
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  let current = identity, remote = 0
  const command = { action: 'icode.entry.open' as const, operationId: 'interrupted', mode: 'new' as const, scope: { projectId: 'project' } }
  const dependencies = { call: async (target: string, raw: unknown): Promise<unknown> => {
    const c = raw as any
    if (target === 'account-access' && c.action === 'request-identity') return current
    remote++; throw new Error('controlled permission revoked')
  } }
  const config = { dataDir, businessUrl, device: { nodeId: 'device' } as any, dependencies, dispatch: dependencies }
  const jobs = new ICodeEntryJobs(config, () => {})
  const directory = join(dataDir, 'icode-entry-jobs', hash([identity, 'device']))
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, hash(command.operationId) + '.json'), JSON.stringify({ schema: 1, identity, command, state: 'queued' }))
    assert.deepEqual(await jobs.call({ ...command, action: 'icode.entry.status' }, dependencies.call),{status:'attention',recovery:'retry',message:'后台任务已中断，请重试。'})
    assert.equal(remote, 0)
    await assert.rejects(jobs.call({ ...command, mode: 'default' }, dependencies.call), /内容已变化/)
    current = { ...identity, subject: 'another-account' }
    assert.deepEqual(await jobs.call({ ...command, action: 'icode.entry.status' }, dependencies.call),{status:'attention',recovery:'retry',message:'未找到本机会话任务，请重试。'})
    assert.equal(remote, 0)
    current = identity
    const resumed = await jobs.call({ ...command, action: 'icode.entry.check' }, dependencies.call)
    assert.equal(resumed.status, 'pending')
    let result = resumed
    for (let i = 0; i < 100 && result.status === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      result = await jobs.call({ ...command, action: 'icode.entry.status' }, dependencies.call)
    }
    assert.equal(result.status, 'attention'); assert.match(result.message, /controlled permission revoked/)
    assert.equal(remote, 1, 'interrupted admission rechecks permission instead of inventing a missing native request')
    const before = remote
    for (let i = 0; i < 3; i++) assert.deepEqual(await jobs.call({ ...command, action: 'icode.entry.status' }, dependencies.call), result)
    assert.equal(remote, before)
    const unadmitted = { ...command, operationId: 'never-admitted' }
    assert.equal((await jobs.call({ ...unadmitted, action: 'icode.entry.check' }, dependencies.call)).status, 'pending')
    let missing = await jobs.call({ ...unadmitted, action: 'icode.entry.status' }, dependencies.call)
    for (let i = 0; i < 100 && missing.status === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      missing = await jobs.call({ ...unadmitted, action: 'icode.entry.status' }, dependencies.call)
    }
    assert.equal(missing.recovery, 'retry-open', 'a missing request is positively distinguished from an unknown native outcome')
    assert.equal(remote, before, 'checking an unadmitted request grants no launch authority')
    await assert.rejects(jobs.call({ ...unadmitted, mode: 'default' }, dependencies.call), /内容已变化/)
    assert.equal((await jobs.call(unadmitted, dependencies.call)).status, 'pending')
    let denied = await jobs.call({ ...unadmitted, action: 'icode.entry.status' }, dependencies.call)
    for (let i = 0; i < 100 && denied.status === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      denied = await jobs.call({ ...unadmitted, action: 'icode.entry.status' }, dependencies.call)
    }
    assert.equal(denied.status, 'attention'); assert.match(denied.message, /controlled permission revoked/)
    assert.equal(remote, before + 1, 'explicit retry still checks current permission before any native effect')
    assert.deepEqual(await jobs.call(unadmitted, dependencies.call), denied)
    assert.equal(remote, before + 1, 'a repeated open cannot bypass the finished permission failure')
    const finishedCommand = {...command,operationId:'finished-unknown'}
    const finishedResult = {status:'attention',recovery:'verify',message:'原会话结果仍无法确认',requestId:'same-original'}
    const finishedFile = join(directory,hash(finishedCommand.operationId)+'.json')
    await writeFile(finishedFile,JSON.stringify({schema:1,identity,command:finishedCommand,state:'finished',result:finishedResult}))
    for (let i=0;i<3;i++) assert.deepEqual(await jobs.call({...finishedCommand,action:'icode.entry.status'},dependencies.call),{...finishedResult,recovery:'retry'})
    assert.equal(remote,before+1,'finished status observation never invokes reconciliation or requeues work')
    assert.deepEqual(JSON.parse(await readFile(finishedFile,'utf8')).result,finishedResult,'status projection preserves the durable diagnostic and recovery receipt')

  } finally { jobs.dispose(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('iCode restores a saved project session alongside old reservations and checks the exact original request', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Exercises the production preview and background entry with durable state, matching receipt ownership, and a gated native return.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const dataDir = await mkdtemp(join(tmpdir(), 'project-entry-recovery-'))
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const projectId = 'project', clientNodeId = 'device', projectScope = { projectId }
  const partition = hash([identity, clientNodeId, projectId, null])
  const selection = { stage: 'content', inputs: [], sourceIds: [] }
  const native = { sessionId: 'saved-native', cwd: '/original/root' }
  const saved = { kind: 'work', projectId, workId: 'saved-work', requestId: 'saved-request', owner, native, ready: true, successfulAt: '2026-11-17T05:17:00Z' }
  const unknown = { kind: 'work', projectId, workId: 'old-work', requestId: 'old-request', owner, ready: false }
  const receipt = (source: typeof saved | typeof unknown, launch: string) => ({
    authority: { subject: identity.subject, serviceBinding: businessUrl },
    intent: { projectId, owner, mode: { kind: 'new' }, business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [{ type: 'project-work', id: source.workId }] } },
    requestId: source.requestId, requestSha256: hash(source.requestId), localReference: { requestId: source.requestId, clientNodeId }, updatedAt: '2026-11-17T05:00:00Z',
    launch, preparation: 'ready', association: launch === 'confirmed' ? { status: 'saved', id: source.workId } : { status: 'not-recorded' },
    ...('native' in source ? { native: source.native } : {}),
  })
  const savedReceipt = receipt(saved, 'confirmed'), oldReceipt = receipt(unknown, 'unknown')
  const works = [
    { workId: 'orphan-reservation', attempts: [] },
    { workId: unknown.workId, attempts: [{ requestId: unknown.requestId, requestDigest: oldReceipt.requestSha256, localReference: oldReceipt.localReference, mode: oldReceipt.intent.mode, launch: 'unknown', association: oldReceipt.association, observedAt: oldReceipt.updatedAt }] },
    { workId: saved.workId, attempts: [{ requestId: saved.requestId, requestDigest: savedReceipt.requestSha256, launch: 'confirmed', association: savedReceipt.association }] },
  ].map(work => ({ ...work, projectId, selection, actorId: identity.subject, bindingDigest: hash(businessUrl), clientNodeId }))
  const originalCommand = { action: 'icode.entry.open', scope: projectScope, operationId: 'old-operation', mode: 'new' } as const
  const original = { operationId: originalCommand.operationId, entry: originalCommand, source: unknown, phase: 'start' }
  const state = { schema: 1, partition, sequence: 0, uses: {}, operations: { [original.operationId]: { digest: hash([projectScope, 'new']) } } }
  const directory = join(dataDir, 'icode-entry'), file = join(directory, partition + '.json')
  const project = { projectId, name: 'iCode Teams', revision: 1 }
  const effects: string[] = [], reported: unknown[] = []
  let enteredReturn!: () => void, releaseReturn!: () => void
  const entered = new Promise<void>(resolve => { enteredReturn = resolve })
  const returnGate = new Promise<void>(resolve => { releaseReturn = resolve })
  const call = async (target: string, command: any): Promise<any> => {
    if (target === 'account-access') {
      if (command.action === 'request-identity') return identity
      assert.deepEqual(command.expectedIdentity, identity)
      const input = command.input
      if (input.action === 'project.work.list') return { subject: identity.subject, items: works }
      if (input.action === 'project.work.get') return { subject: identity.subject, work: works.find(work => work.workId === input.workId) }
      if (input.action === 'project.work.context') return { subject: identity.subject }
    }
    if (target === 'project-management') {
      if (command.action === 'binding.selected') return { contractVersion: 1, project, subject: identity.subject, valid: false }
      if (command.action === 'project.get') return { subject: identity.subject, project }
    }
    if (target === 'agent-management') {
      if (command.action === 'work.history') return [unknown, saved]
      if (command.action === 'work.preview') return { cwd: native.cwd, title: '已保存的会话', state: 'restorable' }
      if (command.action === 'work.get') {
        assert.ok([saved.requestId, unknown.requestId].includes(command.requestId))
        return command.requestId === saved.requestId ? savedReceipt : oldReceipt
      }
      if (command.action === 'work.native.return') {
        assert.deepEqual(command, { action: 'work.native.return', owner, ...native })
        effects.push('return'); enteredReturn(); await returnGate
        return { status: 'resumed' }
      }
      if (command.action === 'work.reconcile') {
        assert.equal(command.requestId, unknown.requestId)
        effects.push('reconcile')
        return oldReceipt
      }
    }
    throw new Error('Unexpected recovery dependency: ' + target + ':' + command.action)
  }
  const config = { dataDir, businessUrl, device: { nodeId: clientNodeId } as any, dependencies: { call }, dispatch: { call } }
  const coordinator = new ICodeEntryCoordinator(config)
  const jobs = new ICodeEntryJobs(config, error => reported.push(error))
  const status = async (command: import('../../../domain/team-collaboration/contracts/icode-entry.js').ICodeEntryCommand) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await jobs.call({ ...command, action: 'icode.entry.status' }, call)
      if (result.status !== 'pending') return result
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('Entry job did not finish')
  }
  try {
    await mkdir(directory)
    await writeFile(file, JSON.stringify({ ...state, pending: original }))
    const pending = await coordinator.preview(projectScope, call)
    assert.equal(pending.recent.available, false)
    assert.deepEqual(pending.pendingOperation, originalCommand)
    assert.match((await coordinator.resume({ ...originalCommand, operationId: 'missing' }, call)).message, /上次请求/)
    assert.deepEqual(effects, [])

    await writeFile(file, JSON.stringify({ ...state, unresolved: [original] }))
    const preview = await coordinator.preview(projectScope, call)
    assert.equal(preview.recent.available, true)
    assert.equal(preview.recent.sourceRequestId, saved.requestId)
    assert.deepEqual(preview.unresolvedOperations, [originalCommand])

    const jobDirectory = join(dataDir, 'icode-entry-jobs', hash([identity, clientNodeId]))
    await mkdir(jobDirectory, { recursive: true })
    const interruptedArchive = JSON.stringify({ schema: 1, identity, command: { ...originalCommand, action: 'icode.entry.check' }, state: 'running' })
    await writeFile(join(jobDirectory, hash(originalCommand.operationId) + '.json'), interruptedArchive)
    await writeFile(join(jobDirectory, 'scope-' + hash([projectId, null]) + '.json'), interruptedArchive)
    assert.equal(await jobs.current(projectScope, call), undefined, 'a restarted archived check does not become the active request')

    const command = { ...originalCommand, mode: 'default' as const, operationId: 'return-saved', previewProof: preview.recent.proof }
    assert.equal((await jobs.call({ ...command, action: 'icode.entry.check' }, call)).status, 'pending')
    const unadmitted = await status(command)
    assert.equal(unadmitted.recovery, 'retry-open')
    assert.deepEqual(effects, [], 'a missing request check cannot open or reconcile another native session')
    await assert.rejects(jobs.call({ ...command, previewProof: 'f'.repeat(64) }, call), /内容已变化/)
    assert.equal((await jobs.call(command, call)).status, 'pending')
    await entered
    assert.equal((await jobs.call(command, call)).status, 'pending', 'a duplicate uses the same in-flight job')
    assert.equal((await jobs.call({ ...originalCommand, action: 'icode.entry.check' }, call)).status, 'attention')
    assert.deepEqual(effects, ['return'])
    releaseReturn()
    const opened = await status(command)
    assert.equal(opened.sessionId, native.sessionId)
    assert.deepEqual(await jobs.call(command, call), opened)

    assert.equal((await jobs.call({ ...originalCommand, action: 'icode.entry.check' }, call)).status, 'pending')
    const checked = await status(originalCommand)
    assert.equal(checked.status, 'attention')
    assert.equal(checked.requestId, unknown.requestId)
    assert.deepEqual(effects, ['return', 'reconcile'])
    assert.equal((await coordinator.preview(projectScope, call)).recent.available, true)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).unresolved[0].source.requestId, unknown.requestId)
    oldReceipt.launch = 'failed'
    assert.equal((await jobs.call({ ...originalCommand, action: 'icode.entry.check' }, call)).status, 'pending')
    const ended = await status(originalCommand)
    assert.equal(ended.reason, 'request-ended')
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).unresolved, [])
    assert.deepEqual(effects, ['return', 'reconcile'])
    assert.deepEqual(reported, [])
  } finally { releaseReturn(); jobs.dispose(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('iCode entry preview preserves verified cwd on Agent failure without leaking internal binding state', {
  category: 'unit',
  reason: 'Exercises production ICodeEntryCoordinator.preview + projectExecutionEnvironment across setup=agent, unexpected agent errors, and setup=directory.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-entry-cwd-preserve-'))
  const coordinator = new ICodeEntryCoordinator({ dataDir, businessUrl, device: { nodeId: 'device' } as any })
  let mode: 'agent-preview-fail' | 'agent-throw' | 'directory-missing' = 'agent-preview-fail'
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access' && command.action === 'request-identity') return identity
    if (component === 'project-management' && command.action === 'binding.selected') {
      const project = { projectId: 'project', name: 'Project', revision: 1 }
      if (mode === 'directory-missing') return { contractVersion: 1, valid: false, diagnostic: '请先设置本机项目根目录。', project, subject: identity.subject, selection: { bindingId: null, revision: 0 } }
      return { contractVersion: 1, valid: true, subject: identity.subject, root: '/verified/project-root', binding: { projectId: 'project', bindingId: 'binding-1', revision: 2, root: '/verified/project-root' }, selection: { bindingId: 'binding-1', revision: 3 }, project }
    }
    if (component === 'agent-management' && command.action === 'work.instances') {
      return { contractVersion: 1, instances: [{ selected: true, name: 'iCode · 0.29.1', owner, capability: { status: 'supported' } }] }
    }
    if (component === 'agent-management' && command.action === 'work.preview') {
      if (mode === 'agent-throw') throw new Error('ACP transport crashed')
      return { available: false, reason: '当前 iCode 版本尚未验证会话准备或恢复能力。', instanceName: 'iCode · 0.29.1' }
    }
    throw new Error(`Unexpected call ${component}:${command.action}`)
  }
  try {
    const blocked = await coordinator.preview({ projectId: 'project' }, call, 'new')
    assert.equal(blocked.newSession.available, false)
    assert.equal(blocked.newSession.setup, 'agent')
    assert.equal(blocked.newSession.cwd, '/verified/project-root')
    assert.equal(blocked.newSession.instanceName, 'iCode · 0.29.1')
    assert.equal(blocked.newSession.reason, '当前 iCode 版本尚未验证会话准备或恢复能力。')
    assert.equal(Object.hasOwn(blocked.newSession, 'binding'), false)
    assert.equal(Object.hasOwn(blocked.newSession, 'selectionRevision'), false)

    mode = 'agent-throw'
    const crashed = await coordinator.preview({ projectId: 'project' }, call, 'new')
    assert.equal(crashed.newSession.available, false)
    assert.equal(crashed.newSession.setup, 'agent')
    assert.equal(crashed.newSession.cwd, '/verified/project-root')
    assert.match(crashed.newSession.reason ?? '', /Agent 配置/)

    mode = 'directory-missing'
    const missing = await coordinator.preview({ projectId: 'project' }, call, 'new')
    assert.equal(missing.newSession.available, false)
    assert.equal(missing.newSession.setup, 'directory')
    assert.equal(missing.newSession.cwd, undefined)
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('project iCode entry converges an uncreated request after Official Skill upgrade and allows a fresh launch', {
  category: 'unit',
  reason: 'Reproduces the Windows production deadlock through real ICodeEntryCoordinator, projectWorkLaunch, and WorkLaunchCoordinator with controlled adapter responses.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { WorkLaunchCoordinator } = await import('../../../foundation/agent-execution/src/client/work-launch.js')
  const { AgentAdapterRegistry } = await import('../../../foundation/agent-execution/contracts/adapter-registry.js')
  const { mkdir, readdir, readFile, realpath, writeFile } = await import('node:fs/promises')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-entry-skill-upgrade-')))
  const entryData = join(root, 'entry-data'), configRoot = join(root, 'icode-config'), workspace = join(root, 'workspace')
  await mkdir(configRoot, { recursive: true }); await mkdir(workspace, { recursive: true })
  let skillVersion = '1.0.15', skillSha = '1'.repeat(64), contentSha = '2'.repeat(64)
  const official = () => ({ componentId: 'skill-teams-collaboration', version: skillVersion, name: 'teams-collaboration', sha256: skillSha, contentSha256: contentSha })
  const nativeOwner = { adapterId: 'chrys', instanceId: '/isolated/icode', environment: 'local' as const }
  const binding = { projectId: 'project', bindingId: 'binding', revision: 1, root: workspace }
  const instance = { owner: nativeOwner, name: 'iCode · 0.36.0', selected: true, capability: { status: 'supported' }, installation: { id: nativeOwner.instanceId, kind: 'external', entry: nativeOwner.instanceId, target: nativeOwner.instanceId, configRoot, version: '0.36.0', checkedAt: new Date().toISOString(), status: 'available' } }
  const projectContext = { summary: 'Project overview', sources: [], basis: [], guidance: [{ componentId: 'skill-teams-collaboration', kind: 'business-guidance', id: 'teams-collaboration' }], skills: [], reads: [], returns: [] }
  const works = new Map<string, any>()
  let createStage: 'not-created' | 'created' = 'not-created'
  let sessionSeq = 0
  const executor = new WorkLaunchCoordinator({
    dataDir: join(root, 'execution'),
    businessUrl,
    device: { nodeId: 'device' } as any,
    resources: { skills: async () => [{ artifact: { schemaVersion: 1, type: 'skill', hostApi: 'skill-v1', dependencies: [], componentId: 'skill-teams-collaboration', version: skillVersion, name: 'teams-collaboration', files: [{ path: 'SKILL.md', sha256: contentSha, executable: false, content: '' }] }, sha256: skillSha }] },
    launcher: { root, profile: 'test', commandPath: '/isolated/teams', invocation: { command: '/isolated/teams', args: [] } },
    dispatch: {
      call: async (target, raw) => {
        const c = raw as any
        if (target === 'team-collaboration' && c.action === 'work.authorize') return { subject: identity.subject, serviceBinding: businessUrl }
        if (target === 'agent-resources' && c.action === 'builtin.obtain') {
          const off = official()
          return [{ componentId: off.componentId, version: off.version, name: off.name, sha256: off.sha256, directory: '/resource/cache' }]
        }
        if (target === 'project-management') {
          if (c.action === 'launch.authority') return { contractVersion: 1, subject: identity.subject }
          if (c.action === 'launch.project') return { contractVersion: 1, subject: identity.subject, project: { projectId: c.projectId }, permissions: { read: true } }
          return { contractVersion: 1, subject: identity.subject, valid: true, root: workspace, binding, bindingState: 'unchanged' }
        }
        throw new Error(`Unexpected dispatch ${target}:${c.action}`)
      },
    },
  }, new AgentAdapterRegistry(['agent-adapter-icode']))

  let activeSessionId = ''
  const adapter = async (target: string, raw: unknown): Promise<any> => {
    const v = raw as any
    if (v.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: target, actions: ['work.capabilities', 'work.preflight', 'work.start'] }
    const c = v.command, off = official()
    const pin = { ...off, directory: join(configRoot, 'skills', 'teams-collaboration'), files: [{ path: 'SKILL.md', sha256: off.contentSha256, executable: false }] }
    if (c.action === 'work.capabilities') return { status: 'supported' }
    if (c.action === 'work.builtin.install') return [pin]
    if (c.action === 'work.preflight') return { status: 'ready', requestSha256: 'a'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, ...(c.plan.builtinSkills?.length ? { builtinSkills: [{ ...off, discovery: 'verified', reading: 'unverified' }] } : {}) }
    if (c.action === 'work.bootstrap.create') {
      if (createStage === 'not-created') return { stage: 'not-created', diagnostic: 'iCode configuration process exited (1): config error' }
      activeSessionId = `native-${++sessionSeq}`
      return { stage: 'created', sessionId: activeSessionId }
    }
    if (c.action === 'work.bootstrap.inspect') return { stage: 'not-created' }
    if (c.action === 'work.bootstrap.send') return { stage: 'prepared', sessionId: activeSessionId }
    if (c.action === 'work.bootstrap.open') return { stage: 'opened', sessionId: activeSessionId }
    if (c.action === 'work.bootstrap.abort') return { status: 'released' }
    throw new Error(`Unexpected adapter command ${c.action}`)
  }

  const call = async (target: string, c: any): Promise<any> => {
    if (target === 'account-access') {
      if (c.action === 'request-identity') return identity
      const v = c.input
      if (v.action === 'project.work.context') return { subject: identity.subject, context: projectContext }
      if (v.action === 'project.work.list') return { subject: identity.subject, items: [...works.values()] }
      if (v.action === 'project.work.reserve') { works.set(v.workId, { ...v, actorId: identity.subject, revision: 1, attempts: [], reservedRequestId: v.requestId }); return { result: works.get(v.workId) } }
      if (v.action === 'project.work.get') return { subject: identity.subject, work: works.get(v.workId), context: projectContext }
      if (v.action === 'project.work.observe') { const work = works.get(v.workId); const i = work.attempts.findIndex((a: any) => a.requestId === v.attempt.requestId); if (i < 0) work.attempts.push(v.attempt); else work.attempts[i] = v.attempt; work.revision++; return { result: work } }
    }
    if (target === 'project-management') {
      if (c.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
      if (c.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding', revision: 1 }, bindings: [binding] }
      if (c.action === 'binding.selected') return { contractVersion: 1, subject: identity.subject, valid: true, root: workspace, binding, selection: { bindingId: 'binding', revision: 1 }, project: { projectId: 'project', name: 'Project', revision: 1 } }
    }
    if (target === 'agent-management') {
      if (c.action === 'work.instances') return { contractVersion: 1, instances: [instance] }
      if (c.action === 'work.preview') return { available: true, configuration: { role: 'Code', model: 'model' }, configurationRevision: 'rev-1', roleName: 'Code', modelName: 'Model', instanceName: instance.name, instanceRevision: 'inst-1' }
      if (c.action === 'work.history') return []
      return executor.call('team-collaboration', c, [instance], adapter)
    }
    if (target === 'session-management' && c.action === 'project-session.assign') return {}
    throw new Error(`Unexpected call ${target}:${c.action}`)
  }

  try {
    const coordinator = new ICodeEntryCoordinator({ dataDir: entryData, businessUrl, device: { nodeId: 'device' } as any })
    const firstCmd = { action: 'icode.entry.open' as const, operationId: 'op-old', scope: { projectId: 'project' }, mode: 'new' as const }
    const firstResult = await coordinator.call(firstCmd, call)
    assert.equal(firstResult.status, 'attention')
    assert.equal(firstResult.recovery, 'retry', 'pre-create failure must remain retryable instead of verify/unknown')
    assert.match(firstResult.message, /config error/)

    const [partition] = await readdir(join(root, 'execution', 'work-launches'))
    const receiptFile = join(root, 'execution', 'work-launches', partition!, createHash('sha256').update(firstResult.requestId!).digest('hex') + '.json')
    const stuck = JSON.parse(await readFile(receiptFile, 'utf8'))
    stuck.receipt.launch = 'unknown'
    stuck.receipt.nativePreparation = { stage: 'create-unknown' }
    await writeFile(receiptFile, JSON.stringify(stuck))

    skillVersion = '1.0.16'; skillSha = '3'.repeat(64); contentSha = '4'.repeat(64)
    createStage = 'created'

    const ended = await coordinator.call({ ...firstCmd, action: 'icode.entry.check' }, call)
    assert.equal(ended.status, 'attention')
    assert.equal(ended.reason, 'request-ended')
    assert.match(ended.message, /官方 Skill 版本已更新/)

    const afterEndPreview = await coordinator.preview({ projectId: 'project' }, call)
    assert.equal(afterEndPreview.pendingOperation, undefined, 'ended request must clear pendingOperation')
    assert.equal(afterEndPreview.newSession.available, true)

    const fresh = await coordinator.call({ action: 'icode.entry.open', operationId: 'op-fresh', scope: { projectId: 'project' }, mode: 'new', previewProof: afterEndPreview.newSession.proof }, call)
    assert.equal(fresh.status, 'opened')
    assert.equal(fresh.sessionId, 'native-1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function taskEntryPeer() {
  const plans = new Map<string, any>(), receipts = new Map<string, any>(), histories: any[] = []
  const nativeReturnCalls: any[] = []
  const state = { creates: 0, contextPrepares: 0, contextLoads: 0, linked: true, returnOutcome: 'error' as 'error' | 'unknown' | 'resumed' | 'already-open' }
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') return identity
      assert.deepEqual(command.expectedIdentity, identity)
      const c = command.input
      if (c.action === 'task.context.get' || c.action === 'node.context.get') return { subject: identity.subject, task: { projectId: c.scope.projectId, taskId: c.scope.taskId, title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: c.scope.nodeId, title: 'Node', revision: 1 } }
      if (c.action === 'task.continuation.prepare') {
        const plan = { projectId: c.scope.projectId, owner: c.owner, directory: c.directory, configuration: c.configuration, manifest: { inlineContext: { value: { ...c.scope } } } }
        plans.set(c.requestId, plan)
        return { plan }
      }
      if (c.action === 'task.continuation.get') return { subject: identity.subject, requestId: c.requestId, plan: plans.get(c.requestId), sourceSnapshot: null }
      if (c.action === 'task.session.link') return {}
      if (c.action === 'task.session.get') return state.linked ? { projectSessionId: c.scope.linkId } : {}
    }
    if (component === 'project-management') {
      if (command.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
      if (command.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding', revision: 1 }, bindings: [{ bindingId: 'binding', projectId: 'project', revision: 1, root: '/original' }] }
      if (command.action === 'binding.selected') return { project: { projectId: 'project', name: 'Project', revision: 1 }, contractVersion: 1, valid: true, subject: identity.subject, root: '/original', binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: '/original' }, selection: { bindingId: 'binding', revision: 1 } }
      if (command.action === 'binding.verify-snapshot') return { contractVersion: 1, valid: true, subject: identity.subject, root: '/original', binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: '/original' } }
    }
    if (component === 'session-management') {
      if (command.action === 'project-session.get') return { ownerId: identity.subject, streamId: 'original' }
      return { bindingId: 'proj-session' }
    }
    if (component === 'data-platform') {
      if (command.action === 'shared-session.queue.status') return { sources: { original: { streamId: 'original', identity: { nativeOwner: owner, nativeSessionId: 'native-1' } } } }
    }
    if (component === 'agent-management') {
      if (command.action === 'work.history') return histories
      if (command.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
      if (command.action === 'work.preview') return command.native
        ? { configuration: { role: 'code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model', cwd: '/original', title: 'Original', state: 'restorable' }
        : { configuration: { role: 'code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' }
      if (command.action === 'work.native.directory') return { sessionId: command.sessionId, cwd: '/original' }
      if (command.action === 'context.prepare') {
        state.contextPrepares++
        receipts.set(command.requestId, { requestId: command.requestId, resume: command.resume, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' } })
        return receipts.get(command.requestId)
      }
      const r = receipts.get(command.requestId)
      if (command.action === 'context.load') {
        state.contextLoads++
        if (!r.resume) state.creates++
        Object.assign(r, { context: 'loaded', start: 'started', native: r.resume ?? { sessionId: `native-${state.creates}`, cwd: '/original' }, nativePreparation: { stage: 'opened' } })
        return r
      }
      if (command.action === 'context.get') return r
      if (command.action === 'context.link') {
        r.association = { status: 'linked', id: command.associationId }
        const value = plans.get(command.requestId).manifest.inlineContext.value
        histories.push({ kind: 'context', projectId: value.projectId, taskId: value.taskId, nodeId: value.nodeId, requestId: command.requestId, owner, native: r.native, ready: true, successfulAt: new Date().toISOString(), associationId: command.associationId })
        return r
      }
      if (command.action === 'work.native.configuration') {
        nativeReturnCalls.push(command)
        if (state.returnOutcome === 'error') throw new Error('原生终端暂时不可用')
        if (state.returnOutcome === 'unknown') return { status: 'unknown', message: '原会话状态暂不可核验' }
        return state.returnOutcome === 'already-open'
          ? { status: 'already-open', sessionId: command.sessionId, cwd: command.cwd, focus: 'manual', message: '原 iCode 会话已在终端中打开，请切回原终端窗口继续。' }
          : { configuration: { role: 'code', model: 'model' } }
      }
    }
    throw new Error(`Unexpected dependency ${component}:${command.action}`)
  }
  return { call, state, nativeReturnCalls }
}

caseTest('a lost prepare reply stays pending until the same entry job is checked and opened once', {
  category: 'trace-contract',
  reason: 'The same timeout before and after a pending request is persisted has different business outcomes. The job receipt and feature analysis must agree.',
}, async t => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const lookup = t.mock.method(ICodeEntryCoordinator.prototype, 'hasPendingOperation')
  const { waitFor } = await import('../../../../engineering/testing/async.js')
  const { analyzeBusinessInstances } = await import('../../../../observability/diagnostics/src/feature-analysis.js')
  const { generatedFeatureCatalog } = await import('../../../../observability/diagnostics/src/feature-catalog.generated.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-entry-lost-reply-'))
  const peer = taskEntryPeer()
  const lostReply = Object.assign(new Error('prepare reply timed out'), { code: 'ETIMEDOUT' })
  const requests: string[] = []
  const errors: unknown[] = []
  let failBeforePrepare = false
  const call = async (component: string, command: any) => {
    if (failBeforePrepare && command.action !== 'request-identity') throw lostReply
    const result = await peer.call(component, command)
    if (component === 'account-access' && command.input?.action === 'task.continuation.prepare') {
      requests.push(command.input.requestId)
      if (requests.length === 1) throw lostReply
    }
    return result
  }
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'team-collaboration', record: record => { records.push(record) } })
  const jobs = new ICodeEntryJobs({ dataDir, businessUrl, device: { nodeId: 'device' } as any, dependencies: { call }, dispatch: { call } },
    error => errors.push(error), (command, run, hasPending) => observeEntryJob(telemetry.observe, '1', command, run, hasPending))
  const command = { mode: 'new', operationId: 'prepare-timeout', scope: { projectId: 'project', taskId: 'task', nodeId: 'node' } } as const
  const poll = (operationId: string) => waitFor(() => jobs.call({ ...command, operationId, action: 'icode.entry.status' }, call), result => result.status !== 'pending', 'entry job receipt')
  const analyze = (operationId: string) => analyzeBusinessInstances(records.filter(record => record.operationId === operationId), generatedFeatureCatalog)
    .filter(item => item.featureId === 'collab-icode-entry')
  try {
    assert.equal((await jobs.call({ ...command, action: 'icode.entry.open' }, call)).status, 'pending')
    const first = await poll(command.operationId)
    assert.equal(first.status, 'attention')
    assert.notEqual(first.disposition, 'failed')
    assert.equal(errors.length, 1)
    assert.equal(errors[0], lostReply)
    assert.equal(lookup.mock.callCount(), 1)
    assert.deepEqual(analyze(command.operationId).map(item => item.status), ['pending'])
    assert.equal(peer.state.contextLoads, 0)
    assert.equal((await jobs.call({ ...command, action: 'icode.entry.check' }, call)).status, 'pending')
    const checked = await poll(command.operationId)
    assert.equal(checked.status, 'opened')
    assert.ok(checked.requestId)
    assert.deepEqual(requests, [checked.requestId, checked.requestId])
    assert.equal(peer.state.creates, 1)
    assert.equal(errors.length, 1)
    assert.equal(lookup.mock.callCount(), 1)
    const resolved = analyze(command.operationId)
    assert.deepEqual(resolved.map(item => item.status), ['completed'])
    assert.equal(resolved[0]!.traceIds.length, 2)
    assert.ok(resolved[0]!.firstFailure)
    failBeforePrepare = true
    const unadmitted = { ...command, operationId: 'before-prepare-timeout', action: 'icode.entry.open' } as const
    assert.equal((await jobs.call(unadmitted, call)).status, 'pending')
    const failed = await poll(unadmitted.operationId)
    assert.equal(failed.reason, 'request-ended')
    assert.equal(failed.disposition, 'failed')
    assert.equal(errors.length, 2)
    assert.equal(errors[1], lostReply)
    assert.equal(lookup.mock.callCount(), 2)
    assert.deepEqual(analyze(unadmitted.operationId).map(item => item.status), ['failed'])
    assert.equal(peer.state.creates, 1)
    const unreadable = new Error('pending state unavailable')
    lookup.mock.mockImplementationOnce(async () => { throw unreadable })
    const uncertain = { ...unadmitted, operationId: 'pending-unavailable' }
    assert.equal((await jobs.call(uncertain, call)).status, 'pending')
    const unknown = await poll(uncertain.operationId)
    assert.deepEqual(unknown, { status: 'attention', message: lostReply.message })
    assert.deepEqual(errors.slice(2), [unreadable, lostReply])
    assert.equal(lookup.mock.callCount(), 3)
    assert.deepEqual(analyze(uncertain.operationId).map(item => item.status), ['pending'])
  } finally {
    jobs.dispose()
    await telemetry.shutdown()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('cold resume refreshes task context, supports retry and new-session switch on failure, and status polling is lock-free', {
  category: 'unit',
  reason: 'Resuming a closed task session refreshes its context in place. An occupied terminal leaves the user in control. Unlinked sources fail before native work.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const { acquireFileLock } = await import('../../../../framework/shared/file-lock/file-lock.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-cold-resume-recovery-'))
  const coordinator = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device' } as any })
  const { call, state, nativeReturnCalls } = taskEntryPeer()
  const nodeScope = { projectId: 'project', taskId: 'task', nodeId: 'node' }
  try {
    const first = await coordinator.call({ action: 'icode.entry.open', operationId: 'init-1', mode: 'new', scope: nodeScope }, call)
    assert.equal(first.status, 'opened')
    assert.equal(first.sessionId, 'native-1')
    assert.equal(state.contextPrepares, 1)
    assert.equal(state.contextLoads, 1)

    state.returnOutcome = 'error'
    const failed1 = await coordinator.call({ action: 'icode.entry.open', operationId: 'resume-fail-1', mode: 'default', scope: nodeScope }, call)
    assert.equal(failed1.status, 'attention')
    assert.equal(failed1.recovery, 'verify')
    assert.match(failed1.message, /原生终端暂时不可用/)
    assert.equal(state.contextPrepares, 1, 'failed recovery stops before context.prepare')
    assert.equal(state.contextLoads, 1, 'failed recovery stops before context.load')
    const previewAfterFail1 = await coordinator.preview(nodeScope, call)
    assert.equal(previewAfterFail1.pendingOperation?.operationId, 'resume-fail-1')

    const freshNew = await coordinator.call({ action: 'icode.entry.open', operationId: 'new-after-fail', mode: 'new', scope: nodeScope, previewProof: previewAfterFail1.newSession.proof }, call)
    assert.equal(freshNew.status, 'opened')
    assert.equal(freshNew.sessionId, 'native-2')

    state.returnOutcome = 'resumed'
    const retried = await coordinator.call({ action: 'icode.entry.check', operationId: 'resume-fail-1', mode: 'default', scope: nodeScope }, call)
    assert.equal(retried.status, 'opened')
    assert.equal(retried.sessionId, 'native-1')
    assert.notEqual(retried.requestId, first.requestId)
    assert.equal(retried.message, '已恢复原会话。')

    state.returnOutcome = 'already-open'
    const focused = await coordinator.call({ action: 'icode.entry.open', operationId: 'resume-open', mode: 'default', scope: nodeScope, sourceRequestId: first.requestId }, call)
    assert.equal(focused.status, 'attention')
    assert.equal(focused.context, 'not-refreshed')
    assert.equal(focused.sessionId, 'native-1')
    assert.equal(focused.message, '原会话已打开，无法确认是否已加载最新任务进展')
    assert.equal(state.contextPrepares, 3)
    assert.equal(state.contextLoads, 3)
    assert.equal(state.creates, 2)
    assert.equal(nativeReturnCalls.every(c => c.sessionId === 'native-1' && c.returnToTerminal === true), true)
    assert.equal(nativeReturnCalls.length, 3)

    state.linked = false
    await assert.rejects(coordinator.call({ action: 'icode.entry.open', operationId: 'resume-unlinked', mode: 'default', scope: nodeScope, sourceRequestId: first.requestId }, call), /任务关联已变化/)
    assert.equal(nativeReturnCalls.length, 3)

    const { acquireProcessLock } = await import('../../../../framework/shared/async-control/async-control.js')
    const jobsDir = join(root, 'jobs-data')
    const jobs = new ICodeEntryJobs({ dataDir: jobsDir, businessUrl, device: { nodeId: 'device' } as any, dependencies: { call } as any, dispatch: { call } as any } as any, () => {})
    const partitionDir = join(jobsDir, 'icode-entry-jobs', createHash('sha256').update(JSON.stringify([identity, 'device'])).digest('hex'))
    const opFile = join(partitionDir, createHash('sha256').update(JSON.stringify('locked-op')).digest('hex') + '.json')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(partitionDir, { recursive: true })
    const releaseJobLock = await acquireFileLock(opFile + '.lock')
    const releaseProcessJobLock = await acquireProcessLock(join(partitionDir, '.jobs.lock'))
    try {
      const status = await jobs.call({ action: 'icode.entry.status', operationId: 'locked-op', mode: 'new', scope: nodeScope }, call)
      assert.equal(status.status, 'attention')
      assert.match(status.message, /未找到本机会话任务/)
    } finally {
      releaseProcessJobLock()
      await releaseJobLock()
      jobs.dispose()
    }

    const agentManagementManifest = JSON.parse(await readFile(join(process.cwd(), 'business/foundation/agent-management/manifest.json'), 'utf8')) as { client?: { dispatchActions?: string[] } }
    assert.ok(agentManagementManifest.client?.dispatchActions?.includes('work.native.return'), 'agent-management manifest must open work.native.return in dispatchActions')
    const teamCollaborationManifest = JSON.parse(await readFile(join(process.cwd(), 'business/domain/team-collaboration/manifest.json'), 'utf8')) as { client?: { dispatchActions?: string[] } }
    assert.ok(teamCollaborationManifest.client?.dispatchActions?.includes('task.context.materials'), 'team-collaboration manifest must open task.context.materials in dispatchActions for agent-execution fixed-context bind')
    state.linked = true
    state.returnOutcome = 'resumed'
    let resumeDispatchCalls = 0
    let resumeDependencyHits = 0
    let markResumeStarted!: () => void
    const resumeStarted = new Promise<void>(resolve => { markResumeStarted = resolve })
    let releaseResume!: () => void
    const waitResume = new Promise<void>(done => { releaseResume = done })
    const depsCall = async (target: string, command: unknown) => {
      if (target === 'agent-management' && (command as { action?: string } | undefined)?.action === 'context.load') {
        resumeDependencyHits++
        throw new Error('context.load must use dispatch.call with long timeout budget')
      }
      return call(target, command)
    }
    const dispatchCall = async (target: string, command: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }) => {
      if (target === 'agent-management' && (command as { action?: string } | undefined)?.action === 'context.load') {
        resumeDispatchCalls++
        assert.equal(options?.timeoutMs, 300_000, 'context.load must request 300s budget')
        assert.ok(options?.signal instanceof AbortSignal)
        markResumeStarted()
        await waitResume
        return call(target, command)
      }
      return call(target, command)
    }
    const resumeJobsDir = join(root, 'resume-jobs-data')
    const resumeJobs = new ICodeEntryJobs(
      { dataDir: resumeJobsDir, businessUrl, device: { nodeId: 'device' } as any, dependencies: { call: depsCall } as any, dispatch: { call: dispatchCall } as any } as any,
      () => {},
    )
    try {
      const submitted = await resumeJobs.call({ action: 'icode.entry.open', operationId: 'resume-dispatch-budget', mode: 'default', scope: nodeScope, sourceRequestId: first.requestId }, depsCall)
      assert.equal(submitted.status, 'pending')
      await resumeStarted
      const inFlight = await resumeJobs.call({ action: 'icode.entry.status', operationId: 'resume-dispatch-budget', mode: 'default', scope: nodeScope, sourceRequestId: first.requestId }, depsCall)
      assert.equal(inFlight.status, 'pending')
      assert.match(inFlight.message, /正在恢复并打开原会话/)
      releaseResume()
      let finished = inFlight
      for (let attempt = 0; attempt < 50 && finished.status === 'pending'; attempt++) {
        await new Promise(r => setTimeout(r, 20))
        finished = await resumeJobs.call({ action: 'icode.entry.status', operationId: 'resume-dispatch-budget', mode: 'default', scope: nodeScope, sourceRequestId: first.requestId }, depsCall)
      }
      assert.equal(finished.status, 'opened')
      assert.equal(finished.sessionId, 'native-1')
      assert.equal(resumeDependencyHits, 0)
      assert.equal(resumeDispatchCalls, 1)
    } finally {
      releaseResume()
      resumeJobs.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('node launch orchestration keeps account-access calls strictly bounded while enforcing mid-load identity checks', {
  category: 'unit',
  reason: 'Measures real account-access and verify-preparation-session call counts across ICodeEntryCoordinator + taskSessionAction + ContextPackageCoordinator + ContextPackages during a full node launch, and proves mid-load account switching still fails closed.',
}, async () => {
  const { realpath, mkdir } = await import('node:fs/promises')
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { ContextPackageCoordinator } = await import('../../../foundation/agent-execution/src/client/context-coordinator.js')
  const { AgentAdapterRegistry } = await import('../../../foundation/agent-execution/contracts/adapter-registry.js')
  const { packBuiltinSkill } = await import('../../../../engineering/release/build/builtin-skills.js')
  const { obtainBuiltinSkill } = await import('../../../domain/agent-resources/src/client/builtin-skills.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-launch-perf-budget-')))
  const workDir = join(root, 'work')
  await mkdir(workDir, { recursive: true })
  const artifact = await packBuiltinSkill(process.cwd(), 'teams-collaboration', '1.0.0')
  const officialSha = createHash('sha256').update(JSON.stringify(artifact)).digest('hex')
  const contentSha = artifact.files.find(file => file.path === 'SKILL.md')!.sha256
  const pin = { componentId: artifact.componentId, version: artifact.version, name: artifact.name, sha256: officialSha, contentSha256: contentSha, directory: '/icode/skills/teams-collaboration', files: artifact.files.map(({ content: _, ...f }) => f) }
  const preparedSource = await obtainBuiltinSkill(join(root, 'resources'), { artifact, sha256: officialSha })
  const localOwner = { ...owner, environment: 'local' as const }
  const instances = [{ owner: localOwner, selected: true, name: 'iCode', installation: { id: localOwner.instanceId, kind: 'external', entry: localOwner.instanceId, target: localOwner.instanceId, configRoot: '/icode-config', version: '0.36.0', checkedAt: '', status: 'ready' } }]

  const plans = new Map<string, any>()
  let currentIdentity = identity
  let switchDuringLoad = false
  let accountAccessCalls = 0
  let verifyNativeCalls = 0
  let builtinObtainCalls = 0
  let directoryVerifyCalls = 0
  let readerEndpoint: { url: string; token: string } | undefined

  const executionConfig: any = {
    dataDir: join(root, 'execution'),
    businessUrl,
    device: { nodeId: 'device' },
    launcher: { commandPath: '/bound/teams' },
    resources: { skills: async () => [{ artifact, sha256: officialSha }] },
    dispatch: {
      call: async (component: string, input: any): Promise<any> => {
        if (component === 'team-collaboration') return taskSessionAction(input, call, businessUrl)
        if (component === 'agent-resources' && input.action === 'builtin.obtain') { builtinObtainCalls++; return [preparedSource] }
        if (component === 'project-management') {
          if (input.action === 'launch.directory-verify') directoryVerifyCalls++
          return { contractVersion: 1, subject: currentIdentity.subject, valid: true, root: workDir, binding: { bindingId: 'binding', revision: 1 } }
        }
        throw new Error(`Unexpected dispatch ${component}:${input.action}`)
      },
    },
  }
  const contextCoordinator = new ContextPackageCoordinator(executionConfig, new AgentAdapterRegistry(['agent-adapter-icode']))
  const coordinator = new ICodeEntryCoordinator({ dataDir: join(root, 'entry'), businessUrl, device: { nodeId: 'device' } as any })

  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      accountAccessCalls++
      if (command.action === 'request-identity') return currentIdentity
      if (JSON.stringify(command.expectedIdentity) !== JSON.stringify(currentIdentity)) throw new Error('Account request identity changed')
      const c = command.input
      if (c.action === 'node.context.get' || c.action === 'task.context.get') return { subject: currentIdentity.subject, task: { projectId: 'project', taskId: 'task', title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node', title: 'Node', revision: 1 } }
      if (c.action === 'task.continuation.prepare') {
        const plan = { projectId: 'project', owner, directory: c.directory, configuration: c.configuration, manifest: { contractVersion: 1, packageId: c.requestId, version: 'v1', inlineContext: { version: 'v1', value: { ...c.scope, opening: '开始处理节点任务。', guidance: { componentId: artifact.componentId, id: artifact.name } } }, materials: [] } }
        plans.set(c.requestId, plan)
        return { plan }
      }
      if (c.action === 'task.continuation.get') return { subject: currentIdentity.subject, requestId: c.requestId, plan: plans.get(c.requestId), sourceSnapshot: null }
      if (c.action === 'task.session.link') return {}
    }
    if (component === 'project-management') {
      if (command.action === 'binding.selected') return { contractVersion: 1, valid: true, subject: currentIdentity.subject, root: workDir, project: { projectId: 'project', name: 'Project', revision: 1 }, binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: workDir }, selection: { bindingId: 'binding', revision: 1 } }
    }
    if (component === 'session-management') {
      assert.deepEqual(command.expectedIdentity, currentIdentity)
      return { bindingId: 'proj-binding-1' }
    }
    if (component === 'agent-management') {
      if (command.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, name: 'iCode', capability: { status: 'supported' } }] }
      if (command.action === 'work.preview') return { configuration: { role: 'Code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' }
      if (['context.prepare', 'context.load', 'context.get', 'context.link'].includes(command.action)) {
        return contextCoordinator.call('team-collaboration', command, instances, call)
      }
    }
    if (component === 'agent-adapter-icode') {
      if (command.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: component, actions: [] }
      const sub = command.command
      if (sub.action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
      if (sub.action === 'work.builtin.install' || sub.action === 'work.builtin.inspect') return [pin]
      if (sub.action === 'work.preflight') return { status: 'ready', requestSha256: 'a'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, builtinSkills: [{ ...pin, discovery: 'verified', reading: 'unverified' }] }
      if (sub.action === 'work.bootstrap.create') { readerEndpoint = sub.reader; return { stage: 'created', sessionId: 'native-perf-1' } }
      if (sub.action === 'work.bootstrap.send') {
        const rpc = async (args: Record<string, unknown>) => {
          const res = await fetch(readerEndpoint!.url, { method: 'POST', headers: { authorization: `Bearer ${readerEndpoint!.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_fixed_context', arguments: args } }) })
          return res.json() as Promise<any>
        }
        const bound = JSON.parse((await rpc({ operation: 'bind' })).result.content[0].text)
        assert.equal(bound.mode, 'inline')
        assert.equal(bound.allRequiredMaterialsDelivered, true)
        assert.equal(typeof bound.nextStep, 'string')
        const tokens = Object.fromEntries(bound.pages.filter((p: any) => p.acknowledge).map((p: any) => [p.materialId, p.acknowledge]))
        const confirmed = JSON.parse((await rpc({ operation: 'confirm', acknowledgements: tokens })).result.content[0].text)
        assert.equal(confirmed.context, 'loaded')
        const redundant = JSON.parse((await rpc({ operation: 'bind' })).result.content[0].text)
        assert.equal(redundant.context, 'loaded')
        assert.equal(redundant.alreadyConfirmed, true)
        return { stage: 'prepared', sessionId: 'native-perf-1' }
      }
      if (sub.action === 'work.bootstrap.open') {
        if (switchDuringLoad) currentIdentity = { ...identity, subject: 'switched-user' }
        return { stage: 'opened', sessionId: 'native-perf-1' }
      }
      if (sub.action === 'context.verify-preparation-session') { verifyNativeCalls++; return { verified: true } }
      if (sub.action === 'work.bootstrap.abort') return { status: 'released' }
    }
    throw new Error(`Unexpected perf test dependency ${component}:${JSON.stringify(command)}`)
  }

  const nodeScope = { projectId: 'project', taskId: 'task', nodeId: 'node' }
  try {
    const preview = await coordinator.preview(nodeScope, call, 'new')
    accountAccessCalls = 0
    verifyNativeCalls = 0
    builtinObtainCalls = 0
    directoryVerifyCalls = 0
    const opened = await coordinator.call({ action: 'icode.entry.open', operationId: 'perf-node-1', mode: 'new', scope: nodeScope, previewProof: preview.newSession.proof }, call)
    assert.equal(opened.status, 'opened')
    assert.equal(opened.sessionId, 'native-perf-1')
    assert.ok(accountAccessCalls <= 18, `expected <= 18 account-access calls for a full node launch, got ${accountAccessCalls}`)
    assert.equal(verifyNativeCalls, 2, 'batched inline bind + confirm (plus idempotent post-confirm call) must invoke verify-preparation-session only twice')
    assert.equal(builtinObtainCalls, 2, 'pinContext must reuse freezeBasis builtin.obtain sources without duplicating acquisition')
    assert.equal(directoryVerifyCalls, 2, 'create launch verifies directory at context.load entry and pre-open without a redundant post-open roundtrip')

    const preview2 = await coordinator.preview(nodeScope, call, 'new')
    switchDuringLoad = true
    const switched = await coordinator.call({ action: 'icode.entry.open', operationId: 'perf-node-switch', mode: 'new', scope: nodeScope, previewProof: preview2.newSession.proof }, call)
    assert.equal(switched.status, 'attention')
    assert.match(switched.message, /permission changed|identity changed|account/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Track B: task.session.fork.get executes single live binding check concurrently with session-management and task-session-query projects fork lineage', {
  category: 'unit',
  reason: 'Verifies fork status polling avoids redundant double server round-trips, loops multi-material context.prepare steps, and projects continuedFrom/originSession/originAuthor metadata cleanly for Task UI.',
}, async () => {
  const { formatForkOriginLabel, projectTaskSessionWithLineage, resolveTaskSessionLineage } = await import('../../../domain/team-collaboration/src/client/task-session-query.js')
  const targetScope = { projectId: 'project', taskId: 'task-1', nodeId: 'node-1', linkId: 'fork-link-1' }
  const saved = { action: 'task.session.fork.prepare', projectId: 'project', sessionId: 'ps-parent', snapshotId: 'snap-1', requestId: 'fork-fast-req', owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: { role: 'code', model: 'model' }, targetScope }
  let bindingGetCalls = 0, identityCalls = 0, contextPrepareCalls = 0, allowBinding = true
  const nativeReceipt: any = { requestId: 'fork-fast-req', projectId: 'project', stage: 'loaded', historyLoaded: true, native: { sessionId: 'new-native', cwd: '/dst' }, nativeImport: { mapping: [{ sourceRoot: '/src', targetRoot: '/dst' }] }, projectSessionId: 'ps-child' }
  const call = async (component: string, raw: unknown): Promise<any> => {
    const c = raw as any
    if (component === 'account-access') {
      if (c.action === 'request-identity') { identityCalls++; return identity }
      if (c.input.action === 'task.session.fork.binding.get') {
        bindingGetCalls++
        if (!allowBinding) throw Object.assign(new Error('membership revoked'), { status: 403 })
        return saved
      }
      if (c.input.action === 'task.continuation.get') { assert.equal(c.input.requireCurrent, true); return { subject: identity.subject } }
      if (c.input.action === 'task.continuation.prepare') {
        return { plan: { projectId: 'project', owner, directory: saved.directory, configuration: saved.configuration, manifest: { version: 'v1', inlineContext: { value: { ...targetScope, roundId: 'round-1' } } } } }
      }
      if (c.input.action === 'task.session.link') return {}
    }
    if (component === 'session-management') {
      if (c.action === 'project-session.fork.get') return nativeReceipt
      if (c.action === 'project-session.fork.load') return nativeReceipt
    }
    if (component === 'agent-management') {
      if (c.action === 'context.prepare') {
        contextPrepareCalls++
        return { requestId: c.requestId, preparation: contextPrepareCalls < 2 ? 'preparing' : 'prepared', context: 'not-loaded', start: 'not-started', association: { status: 'not-linked' } }
      }
      if (c.action === 'context.load') return { requestId: c.requestId, preparation: 'prepared', context: 'loaded', start: 'started', native: nativeReceipt.native, association: { status: 'not-linked' } }
      if (c.action === 'context.link') return { requestId: c.requestId, preparation: 'prepared', context: 'loaded', start: 'started', native: nativeReceipt.native, association: { status: 'linked', id: c.associationId } }
    }
    throw new Error(`Unexpected fork perf call ${component}:${String(c.action)}`)
  }

  const polled = await taskSessionAction({ action: 'task.session.fork.get', projectId: 'project', requestId: 'fork-fast-req' }, call, businessUrl) as any
  assert.equal(polled.stage, 'loaded')
  assert.equal(bindingGetCalls, 1, 'task.session.fork.get must not issue duplicate binding.get round-trips')
  assert.equal(identityCalls, 1, 'task.session.fork.get must check request-identity once at entry')

  allowBinding = false
  await assert.rejects(taskSessionAction({ action: 'task.session.fork.get', projectId: 'project', requestId: 'fork-fast-req' }, call, businessUrl), /membership revoked/)
  allowBinding = true

  const opened = await taskSessionAction({ action: 'task.session.fork.open', projectId: 'project', requestId: 'fork-fast-req' }, call, businessUrl) as any
  assert.equal(contextPrepareCalls, 2)
  assert.equal(opened.taskContext.association.status, 'linked')

  const members = [{ id: 'u-member', name: '成员 A' }, { id: 'u-owner', name: 'Owner' }]
  const enrichedProjectSessions = new Map<string, unknown>([
    ['ps-child', {
      sessionId: 'ps-child',
      continuedFrom: { sessionId: 'ps-parent', snapshotId: 'snap-1', streamId: 'stream-parent', sourceRevision: 3, originAuthorId: 'u-member', originTitle: '前期方案调研', origin: 'import', recordedAt: '2026-11-27T01:00:00Z' },
    }],
    ['ps-parent', { sessionId: 'ps-parent' }],
  ])
  const projectedChild = projectTaskSessionWithLineage({ projectSessionId: 'ps-child', title: '续作会话' }, enrichedProjectSessions, members)
  assert.equal(projectedChild.originAuthor, '成员 A')
  assert.deepEqual(projectedChild.originSession, { sessionId: 'ps-parent', title: '前期方案调研', sourceRevision: 3 })
  assert.equal(projectedChild.continuedFrom?.originAuthor, '成员 A')
  assert.equal(formatForkOriginLabel(projectedChild), '派生自 成员 A')

  const projectedParent = projectTaskSessionWithLineage({ projectSessionId: 'ps-parent', title: '原会话' }, enrichedProjectSessions, members)
  assert.equal(projectedParent.continuedFrom, undefined)
  assert.equal(formatForkOriginLabel(resolveTaskSessionLineage(enrichedProjectSessions.get('ps-parent'), members)), undefined)
})

caseTest('D8/D9/D10-B: fork requires confirmed task context after native import, rejects inherited for normal sessions, and keeps request-identity IPC strictly bounded', {
  category: 'unit',
  reason: 'A native import must load the current task context before linking and preserve identity checks across prepare, load and retry.',
}, async () => {
  const { mkdir, realpath } = await import('node:fs/promises')
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0-test' })
  const { default: projectManagement } = await import('../../../foundation/project-management/src/client/index.js')
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')

  let inheritOnly = false
  const crossTaskScope = { projectId: 'project', taskId: 'target-task-2', nodeId: 'target-node-2', linkId: 'fork-link-2' }
  const savedFork = {
    action: 'task.session.fork.prepare',
    projectId: 'project',
    sessionId: 'ps-origin-task-1',
    snapshotId: 'snap-7',
    requestId: 'fork-direct-open-1',
    owner,
    directory: { bindingId: 'binding', expectedRevision: 1 },
    configuration: { role: 'Code', model: 'model-1' },
    targetScope: crossTaskScope,
  }
  const nativeForkReceipt = {
    requestId: 'fork-direct-open-1',
    projectId: 'project',
    stage: 'loaded',
    historyLoaded: true,
    native: { sessionId: 'fork-native-inherited', cwd: '/recipient/repo' },
    nativeImport: { mapping: [{ sourceRoot: '/origin/repo', targetRoot: '/recipient/repo' }] },
    projectSessionId: 'ps-fork-child',
  }
  const seenPrepareCommands: any[] = []
  let forkCurrentIdentity = identity
  let switchDuringForkLoad = false
  let forkLinked = false
  const forkCall = async (component: string, raw: unknown): Promise<any> => {
    const c = raw as any
    if (component === 'account-access') {
      if (c.action === 'request-identity') return forkCurrentIdentity
      assert.deepEqual(c.expectedIdentity, identity)
      if (JSON.stringify(forkCurrentIdentity) !== JSON.stringify(c.expectedIdentity)) throw new Error('Account request identity changed')
      if (c.input.action === 'task.session.fork.binding.get') return savedFork
      if (c.input.action === 'task.continuation.get') { assert.equal(c.input.requireCurrent, true); return { subject: identity.subject } }
      if (c.input.action === 'task.continuation.prepare') {
        assert.deepEqual(c.input.scope, crossTaskScope)
        return { plan: { projectId: 'project', owner, directory: savedFork.directory, configuration: savedFork.configuration, manifest: { version: 'v1', inlineContext: { value: { ...crossTaskScope, roundId: 'round-2' } } } } }
      }
      if (c.input.action === 'task.session.link') {
        assert.deepEqual(c.input.scope, crossTaskScope)
        assert.equal(c.input.sessionId, 'ps-fork-child')
        forkLinked = true
        return {}
      }
    }
    if (component === 'session-management') {
      if (c.action === 'project-session.fork.load') return nativeForkReceipt
    }
    if (component === 'agent-management') {
      if (c.action === 'context.prepare') {
        seenPrepareCommands.push(c)
        return { requestId: c.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', association: { status: 'not-linked' } }
      }
      if (c.action === 'context.load') {
        if (switchDuringForkLoad) forkCurrentIdentity = { ...identity, subject: 'other-user' }
        return { requestId: c.requestId, preparation: 'prepared', context: inheritOnly ? 'inherited' : 'loaded', start: 'started', native: nativeForkReceipt.native, association: { status: 'not-linked' } }
      }
      if (c.action === 'context.link') {
        return { requestId: c.requestId, preparation: 'prepared', context: inheritOnly ? 'inherited' : 'loaded', start: 'started', native: nativeForkReceipt.native, association: { status: 'linked', id: c.associationId } }
      }
    }
    throw new Error(`Unexpected fork directOpen call ${component}:${String(c.action)}`)
  }

  const forked = await taskSessionAction({ action: 'task.session.fork.open', projectId: 'project', requestId: 'fork-direct-open-1' }, forkCall, businessUrl) as any
  assert.equal(seenPrepareCommands.length, 1)
  assert.equal(seenPrepareCommands[0].directOpen, undefined, 'import must prepare and confirm the current task context')
  assert.equal(forkLinked, true)
  assert.equal(forked.taskContext.context, 'loaded')
  assert.equal(forked.taskContext.association.status, 'linked')
  assert.equal(forked.taskContext.association.id, crossTaskScope.linkId)

  forkLinked = false
  inheritOnly = true
  await assert.rejects(
    taskSessionAction({ action: 'task.session.fork.open', projectId: 'project', requestId: 'fork-direct-open-1' }, forkCall, businessUrl),
    /尚未确认读取最新任务上下文/,
  )
  assert.equal(forkLinked, false)
  inheritOnly = false
  switchDuringForkLoad = true
  await assert.rejects(
    taskSessionAction({ action: 'task.session.fork.open', projectId: 'project', requestId: 'fork-direct-open-1' }, forkCall, businessUrl),
    /Account changed/,
  )
  assert.equal(forkLinked, false)

  const normalInheritedCall = async (component: string, raw: unknown): Promise<any> => {
    const c = raw as any
    if (component === 'account-access') {
      if (c.action === 'request-identity') return identity
      if (c.input.action === 'task.continuation.get') return { subject: identity.subject, plan: { manifest: { inlineContext: { value: { taskId: 't1', linkId: 'l1' } } } } }
    }
    if (component === 'agent-management') {
      return { requestId: 'normal-req', preparation: 'prepared', context: 'inherited', start: 'started', native: { sessionId: 's1', cwd: '/work' }, nativePreparation: { stage: 'opened' }, owner, association: { status: 'not-linked' } }
    }
    throw new Error(`Unexpected normal inherited call ${component}:${String(c.action)}`)
  }
  await assert.rejects(
    taskSessionAction({ action: 'task.context.reconcile', projectId: 'project', requestId: 'normal-req' }, normalInheritedCall, businessUrl),
    /read and confirmed/,
  )

  let authIdentityReads = 0
  const authForwards: any[] = []
  const authCall = async (component: string, raw: unknown): Promise<any> => {
    const c = raw as any
    assert.equal(component, 'account-access')
    if (c.action === 'request-identity') { authIdentityReads++; return identity }
    assert.equal(c.action, 'invoke-bound')
    assert.deepEqual(c.expectedIdentity, identity)
    authForwards.push(c.input)
    return { subject: identity.subject }
  }
  const authFast = await taskSessionAction({ action: 'context.authorize', projectId: 'project', requestId: 'req-1', expectedIdentity: identity }, authCall, businessUrl)
  assert.deepEqual(authFast, { subject: identity.subject, serviceBinding: businessUrl })
  assert.equal(authIdentityReads, 0, 'context.authorize with expectedIdentity must not call request-identity')
  assert.deepEqual(authForwards[0], { action: 'task.continuation.get', projectId: 'project', requestId: 'req-1' }, 'expectedIdentity must not leak into server task.continuation.get payload')

  const authLegacy = await taskSessionAction({ action: 'context.authorize', projectId: 'project', requestId: 'req-1' }, authCall, businessUrl)
  assert.deepEqual(authLegacy, { subject: identity.subject, serviceBinding: businessUrl })
  assert.equal(authIdentityReads, 1, 'context.authorize without expectedIdentity preserves legacy request-identity read')

  const pmRoot = await realpath(await mkdtemp(join(tmpdir(), 'pm-d8-ipc-')))
  const repoDir = join(pmRoot, 'repo')
  await mkdir(repoDir, { recursive: true })
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0-test' })
  const carrier = observedTestContext('pm-d8-test')
  projectManagement(carrier.context, { dataDir: join(pmRoot, 'pm-data'), businessUrl, device: { nodeId: 'device' } as any } as any)
  try {
    const pm = carrier.context.get('project-management') as unknown as { call(value: unknown, callPlugin: any, caller?: any): Promise<any> }
    let pmCurrentIdentity = identity
    let pmIdentityReads = 0
    let pmInvokeBoundCalls = 0
    let switchAfterLaunchView = false
    const pmPeer = async (component: string, raw: unknown): Promise<any> => {
      const c = raw as any
      assert.equal(component, 'account-access')
      if (c.action === 'request-identity') { pmIdentityReads++; return pmCurrentIdentity }
      if (c.action === 'invoke-bound') {
        pmInvokeBoundCalls++
        if (JSON.stringify(c.expectedIdentity) !== JSON.stringify(pmCurrentIdentity)) {
          throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
        }
        if (switchAfterLaunchView) pmCurrentIdentity = { ...identity, subject: 'switched-mid-write' }
        return { contractVersion: 1, subject: identity.subject, project: { projectId: 'project', teamId: 'team', name: 'Project', visibility: 'team', revision: 1, repositories: [], resources: [] }, permissions: { read: true, write: true } }
      }
      throw new Error(`Unexpected pm peer call ${component}:${String(c.action)}`)
    }
    const setRes = await pm.call({ action: 'binding.set', projectId: 'project', bindingId: 'default', operationId: 'op-set-1', expectedRevision: 0, expectedSelectionRevision: 0, root: repoDir, expectedIdentity: identity }, pmPeer)
    assert.equal(setRes.root, repoDir)
    assert.equal(pmIdentityReads, 1, 'binding.set with expectedIdentity skips entry & zero-gap checks but keeps tail checkIdentity()')
    assert.equal(pmInvokeBoundCalls, 1)

    switchAfterLaunchView = true
    await assert.rejects(
      pm.call({ action: 'binding.set', projectId: 'project', bindingId: 'default', operationId: 'op-set-2', expectedRevision: 1, root: repoDir, expectedIdentity: identity }, pmPeer),
      /account-request-identity-changed/,
    )
    switchAfterLaunchView = false
    pmCurrentIdentity = identity

    pmIdentityReads = 0
    pmInvokeBoundCalls = 0
    const selectedRes = await pm.call({ action: 'binding.selected', projectId: 'project', expectedIdentity: identity }, pmPeer)
    assert.equal(selectedRes.valid, true)
    assert.equal(selectedRes.root, repoDir)
    assert.equal(pmIdentityReads, 0, 'binding.selected with expectedIdentity must emit 0 request-identity calls')
    assert.equal(pmInvokeBoundCalls, 1)

    const currentRev = selectedRes.binding.revision
    const resolveRes = await pm.call({ action: 'launch.directory-resolve', projectId: 'project', bindingId: 'default', expectedRevision: currentRev, expectedIdentity: identity }, pmPeer, { componentId: 'agent-execution' })
    assert.equal(resolveRes.valid, true)
    assert.equal(pmIdentityReads, 0, 'launch.directory-resolve with expectedIdentity must emit 0 request-identity calls')

    const verifyRes = await pm.call({ action: 'launch.directory-verify', projectId: 'project', bindingId: 'default', revision: currentRev, root: repoDir, expectedIdentity: identity }, pmPeer, { componentId: 'agent-execution' })
    assert.equal(verifyRes.valid, true)
    assert.equal(pmIdentityReads, 0, 'launch.directory-verify with expectedIdentity must emit 0 request-identity calls')
    assert.equal(pmInvokeBoundCalls, 3)

    const d9Dir = join(pmRoot, 'entry-d9')
    const d9Coordinator = new ICodeEntryCoordinator({ dataDir: d9Dir, businessUrl, device: { nodeId: 'device' } as any })
    const d9Plans = new Map<string, any>()
    const d9Receipts = new Map<string, any>()
    const d9Histories: any[] = []
    let continuationGets = 0
    const currentRequests: string[] = []
    let workHistoryCalls = 0
    const d9Call = async (component: string, raw: unknown): Promise<any> => {
      const c = raw as any
      if (component === 'account-access') {
        if (c.action === 'request-identity') return identity
        const input = c.input
        if (input.action === 'node.context.get' || input.action === 'task.context.get') return { subject: identity.subject, task: { projectId: 'project', taskId: 'task', title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node', title: 'Node', revision: 1 } }
        if (input.action === 'task.continuation.prepare') {
          const plan = { projectId: 'project', owner, directory: input.directory, configuration: input.configuration, manifest: { inlineContext: { value: { ...input.scope } } } }
          d9Plans.set(input.requestId, plan)
          return { plan }
        }
        if (input.action === 'task.continuation.get') {
          continuationGets++
          if (input.requireCurrent) currentRequests.push(input.requestId)
          return { subject: identity.subject, requestId: input.requestId, plan: d9Plans.get(input.requestId), sourceSnapshot: null }
        }
        if (input.action === 'task.session.link') return {}
        if (input.action === 'task.session.get') return { projectSessionId: 'ps-d9' }
      }
      if (component === 'project-management') {
        if (c.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
        if (c.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'default', revision: 1 }, bindings: [{ bindingId: 'default', projectId: 'project', revision: 1, root: repoDir }] }
        if (c.action === 'binding.verify-snapshot') return { contractVersion: 1, valid: true, subject: identity.subject, root: repoDir }
        if (c.action === 'binding.selected') return { contractVersion: 1, valid: true, subject: identity.subject, root: repoDir, project: { projectId: 'project', name: 'Project', revision: 1 }, binding: { projectId: 'project', bindingId: 'default', revision: 1, root: repoDir }, selection: { bindingId: 'default', revision: 1 } }
      }
      if (component === 'session-management') {
        if (c.action === 'project-session.get') return { ownerId: identity.subject, streamId: 'd9-stream' }
        return { bindingId: 'ps-d9' }
      }
      if (component === 'data-platform') {
        if (c.action === 'shared-session.queue.status') return { sources: { original: { streamId: 'd9-stream', identity: { nativeOwner: owner, nativeSessionId: 'd9-native-1' } } } }
      }
      if (component === 'agent-management') {
        if (c.action === 'work.history') { workHistoryCalls++; return d9Histories }
        if (c.action === 'work.native.directory') return { sessionId: 'd9-native-1', cwd: repoDir }
        if (c.action === 'work.native.configuration') return { configuration: { role: 'Code', model: 'model' } }
        if (c.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
        if (c.action === 'work.preview') return { configuration: { role: 'Code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model', cwd: repoDir, title: 'D9 Session', state: 'restorable' }
        if (c.action === 'context.prepare') {
          d9Receipts.set(c.requestId, { requestId: c.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' } })
          return d9Receipts.get(c.requestId)
        }
        const r = d9Receipts.get(c.requestId)
        if (c.action === 'context.load') {
          Object.assign(r, { context: 'loaded', start: 'started', native: { sessionId: 'd9-native-1', cwd: repoDir }, nativePreparation: { stage: 'opened' } })
          return r
        }
        if (c.action === 'context.get') return r
        if (c.action === 'context.link') {
          r.association = { status: 'linked', id: c.associationId }
          const v = d9Plans.get(c.requestId).manifest.inlineContext.value
          d9Histories.push({ kind: 'context', projectId: v.projectId, taskId: v.taskId, nodeId: v.nodeId, requestId: c.requestId, owner, native: r.native, ready: true, successfulAt: new Date().toISOString() })
          return r
        }
        if (c.action === 'work.native.return') return { status: 'resumed' }
      }
      throw new Error(`Unexpected D9 dependency ${component}:${String(c.action)}`)
    }
    const d9Scope = { projectId: 'project', taskId: 'task', nodeId: 'node' }
    const newPreview = await d9Coordinator.preview(d9Scope, d9Call, 'new')
    continuationGets = 0
    const created = await d9Coordinator.call({ action: 'icode.entry.open', operationId: 'd9-new-1', mode: 'new', scope: d9Scope, previewProof: newPreview.newSession.proof }, d9Call)
    assert.equal(created.status, 'opened')
    assert.equal(continuationGets, 1, 'the initial context is checked once just before loading')
    assert.deepEqual(currentRequests, [created.requestId])

    const tampered = await d9Coordinator.call({ action: 'icode.entry.open', operationId: 'd9-tampered', mode: 'new', scope: d9Scope, previewProof: '0'.repeat(64) }, d9Call)
    assert.equal(tampered.status, 'attention')
    assert.equal(tampered.reason, 'preview-changed')

    const recentPreview = await d9Coordinator.preview(d9Scope, d9Call, 'recent')
    assert.equal(recentPreview.recent.available, true)
    workHistoryCalls = 0
    continuationGets = 0
    const returned = await d9Coordinator.call({ action: 'icode.entry.open', operationId: 'd9-return-1', mode: 'default', scope: d9Scope, previewProof: recentPreview.recent.proof }, d9Call)
    assert.equal(returned.status, 'opened')
    assert.equal(workHistoryCalls, 1, 'validatePreview + returnTo must fetch work.history only once')
    assert.equal(continuationGets, 4, 'validate preview, observe, pin the original directory and check the new context before loading')
    assert.notEqual(returned.requestId, created.requestId)
    assert.deepEqual(currentRequests, [created.requestId, returned.requestId])
  } finally {
    await carrier.context.fiber.dispose()
    await rm(pmRoot, { recursive: true, force: true })
  }
})

caseTest('terminal nativePreparation stage=attention ends pending iCode entry request and allows immediate fresh session launch', {
  category: 'unit',
  reason: 'Regression for uc-e2e-01 deadlock: when restricted preparation releases its connection with stage=attention (e.g. read_fixed_context confirm incomplete), ICodeEntryCoordinator must end state.pending with reason=request-ended instead of looping indefinitely on retry or cancel+reopen.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { mkdir } = await import('node:fs/promises')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-entry-attention-end-'))
  const repoDir = join(dataDir, 'repo')
  await mkdir(repoDir, { recursive: true })
  const coordinator = new ICodeEntryCoordinator({ dataDir, businessUrl, device: { nodeId: 'device' } as any })
  const plans = new Map<string, any>()
  const receipts = new Map<string, any>()
  let loadAttempt = 0
  const call = async (component: string, c: any): Promise<any> => {
    if (component === 'account-access') {
      if (c.action === 'request-identity') return identity
      const input = c.input
      if (input.action === 'node.context.get' || input.action === 'task.context.get') return { subject: identity.subject, task: { projectId: 'project', taskId: 'task', title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node', title: '开发实现', revision: 1 } }
      if (input.action === 'task.continuation.prepare') {
        const plan = { projectId: 'project', owner, directory: input.directory, configuration: input.configuration, manifest: { inlineContext: { value: { ...input.scope } } } }
        plans.set(input.requestId, plan)
        return { plan }
      }
      if (input.action === 'task.continuation.get') return { subject: identity.subject, requestId: input.requestId, plan: plans.get(input.requestId), sourceSnapshot: null }
      if (input.action === 'task.session.link') return {}
      if (input.action === 'task.session.get') return { projectSessionId: 'ps-attn' }
    }
    if (component === 'project-management') {
      const binding = { projectId: 'project', bindingId: 'b1', revision: 1, root: repoDir }
      if (c.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
      if (c.action === 'binding.selected') return { contractVersion: 1, subject: identity.subject, valid: true, root: repoDir, binding, selection: { bindingId: 'b1', revision: 1 }, project: { projectId: 'project', name: 'Project', revision: 1 } }
    }
    if (component === 'session-management') return { bindingId: 'ps-attn' }
    if (component === 'agent-management') {
      if (c.action === 'work.history') return []
      if (c.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
      if (c.action === 'work.preview') return { available: true, configuration: { role: 'Code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model', cwd: repoDir, title: '开发实现' }
      if (c.action === 'context.prepare') {
        receipts.set(c.requestId, { requestId: c.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' } })
        return receipts.get(c.requestId)
      }
      const r = receipts.get(c.requestId)
      if (c.action === 'context.load') {
        loadAttempt++
        if (loadAttempt === 1) {
          Object.assign(r, {
            context: 'awaiting-read',
            start: 'unknown',
            native: { sessionId: 'stuck-session', cwd: repoDir },
            nativePreparation: { stage: 'attention', diagnostic: '模型在准备轮中未完成必读上下文确认（read_fixed_context confirm），连接已释放；请重试或新建会话。' },
            diagnostic: '模型在准备轮中未完成必读上下文确认（read_fixed_context confirm），连接已释放；请重试或新建会话。',
          })
          return r
        }
        Object.assign(r, { context: 'loaded', start: 'started', native: { sessionId: 'fresh-session', cwd: repoDir }, nativePreparation: { stage: 'opened' } })
        return r
      }
      if (c.action === 'context.get') return r
      if (c.action === 'context.link') {
        r.association = { status: 'linked', id: c.associationId }
        return r
      }
    }
    if (component === 'session-management' && c.action === 'project-session.assign') return {}
    throw new Error(`Unexpected call ${component}:${String(c.action)}`)
  }
  const scope = { projectId: 'project', taskId: 'task', nodeId: 'node' }
  try {
    const before = await coordinator.preview(scope, call, 'new')
    const oversized = await coordinator.call({ action: 'icode.entry.open', operationId: 'op-capacity', mode: 'new', scope, previewProof: before.newSession.proof }, async (component, command: any) => {
      if (component === 'account-access' && command.input?.action === 'task.continuation.prepare') {
        throw Object.assign(new Error('task context too large'), { status: 413, code: 'capacity-exceeded' })
      }
      return call(component, command)
    })
    assert.equal(oversized.reason, 'request-ended')
    assert.equal(loadAttempt, 0)
    const firstPreview = await coordinator.preview(scope, call, 'new')
    assert.equal(firstPreview.pendingOperation, undefined)
    const failed = await coordinator.call({ action: 'icode.entry.open', operationId: 'op-attention-1', mode: 'new', scope, previewProof: firstPreview.newSession.proof }, call)
    assert.equal(failed.status, 'attention')
    assert.equal(failed.reason, 'request-ended', 'stage=attention after disposed preparation must end the entry request cleanly')
    assert.match(failed.message, /read_fixed_context confirm/)

    const nextPreview = await coordinator.preview(scope, call)
    assert.equal(nextPreview.pendingOperation, undefined, 'pendingOperation must be cleared so cancel+reopen does not re-adopt the failed request')
    assert.equal(nextPreview.newSession.available, true)

    const fresh = await coordinator.call({ action: 'icode.entry.open', operationId: 'op-attention-2', mode: 'new', scope, previewProof: nextPreview.newSession.proof }, call)
    assert.equal(fresh.status, 'opened')
    assert.equal(fresh.sessionId, 'fresh-session')
    assert.notEqual(fresh.requestId, failed.requestId)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('recent iCode sessions skip missing server tasks or nodes while backfilling valid sessions up to four', { category: 'unit', reason: 'Exercises the real ICodeEntryCoordinator.recentSessions and previewWithIdentity paths with isolated local history and controlled server 404 responses for deleted tasks, retired nodes, project-level sessions, and large stale histories without mutating local receipts.' }, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'workbench-recent-skip-404-'))
  const deviceId = 'device-404'
  const coordinator = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: deviceId } as any })
  const bindingDigest = createHash('sha256').update(JSON.stringify(new URL(businessUrl).href)).digest('hex')

  const makeTaskEntry = (taskId: string, requestId: string, successfulAt: string, nodeId?: string) => ({
    kind: 'context' as const,
    projectId: 'project',
    taskId,
    ...(nodeId ? { nodeId } : {}),
    requestId,
    owner,
    native: { sessionId: `native-${requestId}`, cwd: `/work/${requestId}` },
    successfulAt,
    ready: true,
  })
  const projectWork = {
    workId: 'work-project-1',
    projectId: 'project',
    actorId: identity.subject,
    bindingDigest,
    clientNodeId: deviceId,
    selection: { stage: 'content', inputs: [], sourceIds: [] },
    attempts: [{ requestId: 'req-project-1', launch: 'confirmed', association: { status: 'saved', id: 'work-project-1' } }],
  }
  const projectEntry = {
    kind: 'work' as const,
    projectId: 'project',
    workId: projectWork.workId,
    requestId: 'req-project-1',
    owner,
    native: { sessionId: 'native-project-1', cwd: '/work/project-1' },
    successfulAt: '2026-11-10T06:00:00Z',
    ready: true,
  }

  let history: any[] = [
    makeTaskEntry('task-deleted', 'req-deleted-new', '2026-11-10T10:00:00Z', 'node-gone'),
    makeTaskEntry('task-deleted', 'req-deleted-old', '2026-11-10T01:00:00Z', 'node-other'),
    makeTaskEntry('task-node-moved', 'req-removed-node', '2026-11-10T09:00:00Z', 'node-removed'),
    makeTaskEntry('task-node-moved', 'req-kept-node', '2026-11-10T05:00:00Z', 'node-kept'),
    makeTaskEntry('task-only-removed-node', 'req-only-removed-node', '2026-11-10T08:30:00Z', 'node-removed'),
    makeTaskEntry('task-valid-1', 'req-valid-1', '2026-11-10T08:00:00Z', 'node-1'),
    makeTaskEntry('task-valid-2', 'req-valid-2', '2026-11-10T07:00:00Z'),
    projectEntry,
    makeTaskEntry('task-valid-3', 'req-valid-3', '2026-11-10T04:00:00Z', 'node-3'),
  ]
  const probedScopes: Array<{ action: string; taskId?: string; nodeId?: string }> = []
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') return identity
      assert.deepEqual(command.expectedIdentity, identity)
      const c = command.input
      if (c.action === 'task.context.get' || c.action === 'node.context.get') {
        probedScopes.push({ action: c.action, taskId: c.scope.taskId, nodeId: c.scope.nodeId })
        if (c.scope.taskId.startsWith('task-deleted')) {
          throw Object.assign(new Error('business request failed (404): task not found'), { status: 404, code: 'not-found' })
        }
        if (c.scope.nodeId === 'node-removed') {
          throw Object.assign(new Error('business request failed (404): node not found'), { status: 404, code: 'not-found' })
        }
        return {
          subject: identity.subject,
          task: { projectId: 'project', taskId: c.scope.taskId, title: `任务 ${c.scope.taskId}`, displayKey: `T-${c.scope.taskId}`, revision: 1 },
          ...(c.scope.nodeId ? { node: { nodeId: c.scope.nodeId, title: `节点 ${c.scope.nodeId}`, revision: 1 } } : {}),
        }
      }
      if (c.action === 'task.continuation.get') {
        const entry = history.find(item => item.requestId === c.requestId)
        assert.ok(entry)
        return {
          subject: identity.subject,
          plan: { owner, manifest: { inlineContext: { value: { taskId: entry.taskId, ...(entry.nodeId ? { nodeId: entry.nodeId } : {}) } } } },
        }
      }
      if (c.action === 'project.work.list') return { subject: identity.subject, items: [projectWork] }
      if (c.action === 'project.work.get') return { subject: identity.subject, work: projectWork }
    }
    if (component === 'project-management' && command.action === 'project.get') {
      return { subject: identity.subject, project: { projectId: 'project', name: '项目', revision: 1 } }
    }
    if (component === 'agent-management') {
      if (command.action === 'work.history') return history
      if (command.action === 'work.preview') {
        return { available: true, cwd: command.native.cwd, title: `原生 ${command.native.sessionId}`, state: 'restorable', instanceName: 'iCode', roleName: '角色', modelName: '模型' }
      }
    }
    throw new Error(`Unexpected call ${component}:${String(command.action)}`)
  }

  try {
    const deletedPartition = createHash('sha256').update(JSON.stringify([identity, deviceId, 'project', 'task-deleted'])).digest('hex')
    const entryDir = join(root, 'icode-entry')
    const deletedStateFile = join(entryDir, `${deletedPartition}.json`)
    await mkdir(entryDir, { recursive: true })
    await writeFile(deletedStateFile, JSON.stringify({ schema: 1, partition: deletedPartition, sequence: 0, uses: {}, operations: {} }))

    const result = await coordinator.recentSessions('project', call)
    assert.deepEqual(
      result.sessions.map(item => item.requestId),
      ['req-valid-1', 'req-valid-2', 'req-project-1', 'req-kept-node'],
      'deleted tasks and removed nodes are skipped while remaining valid node, task, and project sessions backfill up to 4 in chronological order',
    )
    assert.equal(result.sessions[0].taskTitle, '任务 task-valid-1')
    assert.equal(result.sessions[0].nodeTitle, '节点 node-1')
    assert.equal(result.sessions[2].scope.taskId, undefined, 'project-level session remains intact')
    assert.deepEqual(result.sessions[3].scope, { projectId: 'project', taskId: 'task-node-moved', nodeId: 'node-kept' })
    assert.equal(probedScopes.some(item => item.taskId === 'task-deleted' && item.nodeId === 'node-other'), false, 'a deleted task never probes older node receipts for that task')
    assert.deepEqual(await readdir(entryDir), [`${deletedPartition}.json`], 'local entry state files are preserved without deletion')

    await assert.rejects(
      coordinator.preview({ projectId: 'project', taskId: 'task-deleted', nodeId: 'node-gone' }, call, 'recent', 'req-deleted-new'),
      /business request failed \(404\): task not found/,
    )

    probedScopes.length = 0
    history = Array.from({ length: 25 }, (_, index) =>
      makeTaskEntry(`task-deleted-${index}`, `req-deleted-${index}`, `2026-11-10T${String(23 - Math.floor(index / 2)).padStart(2, '0')}:${String((index % 2) * 30).padStart(2, '0')}:00Z`),
    )
    history.push(makeTaskEntry('task-valid-late', 'req-valid-late', '2026-11-01T00:00:00Z'))
    const bounded = await coordinator.recentSessions('project', call)
    assert.deepEqual(bounded.sessions, [])
    assert.equal(probedScopes.length, 20, 'probing stops at the bounded candidate limit for large stale histories')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('recent iCode sessions still reject missing projects, non-404 failures, and unrelated 404 responses', { category: 'unit', reason: 'Ensures missing-task skipping never swallows project 404 errors (even when task context rejects faster), permission denials, server 5xx errors, network errors, or unexpected 404 details.' }, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const root = await mkdtemp(join(tmpdir(), 'workbench-recent-errors-'))
  const coordinator = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device-err' } as any })
  const history = [{
    kind: 'context' as const,
    projectId: 'project',
    taskId: 'task-1',
    nodeId: 'node-1',
    requestId: 'req-1',
    owner,
    native: { sessionId: 'native-1', cwd: '/work/1' },
    successfulAt: '2026-11-10T10:00:00Z',
    ready: true,
  }]

  let projectError: Error | undefined
  let projectDelayMs = 0
  let contextError: Error | undefined
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') return identity
      if (command.input.action === 'node.context.get' || command.input.action === 'task.context.get') {
        if (contextError) throw contextError
        return { subject: identity.subject, task: { projectId: 'project', taskId: 'task-1', title: '任务', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node-1', title: '节点', revision: 1 } }
      }
    }
    if (component === 'project-management' && command.action === 'project.get') {
      if (projectDelayMs > 0) await new Promise(resolve => setTimeout(resolve, projectDelayMs))
      if (projectError) throw projectError
      return { subject: identity.subject, project: { projectId: 'project', name: '项目', revision: 1 } }
    }
    if (component === 'agent-management' && command.action === 'work.history') return history
    throw new Error(`Unexpected call ${component}:${String(command.action)}`)
  }

  try {
    projectError = Object.assign(new Error('business request failed (404): project does not exist'), { status: 404, code: 'project-missing' })
    projectDelayMs = 15
    contextError = Object.assign(new Error('business request failed (404): task not found'), { status: 404, code: 'not-found' })
    await assert.rejects(coordinator.recentSessions('project', call), /project does not exist/)

    projectError = undefined
    projectDelayMs = 0
    contextError = Object.assign(new Error('business request failed (404): project does not exist'), { status: 404, code: 'project-missing' })
    await assert.rejects(coordinator.recentSessions('project', call), /project does not exist/)

    contextError = Object.assign(new Error('business request failed (404): version not found'), { status: 404, code: 'not-found' })
    await assert.rejects(coordinator.recentSessions('project', call), /version not found/)

    contextError = Object.assign(new Error('business request failed (401): session expired'), { status: 401, code: 'unauthorized' })
    await assert.rejects(coordinator.recentSessions('project', call), /business request failed \(401\)/)

    contextError = Object.assign(new Error('business request failed (403): project member context access is required'), { status: 403, code: 'permission-denied' })
    await assert.rejects(coordinator.recentSessions('project', call), /business request failed \(403\)/)

    contextError = Object.assign(new Error('business request failed (500): internal database error'), { status: 500 })
    await assert.rejects(coordinator.recentSessions('project', call), /business request failed \(500\)/)

    contextError = Object.assign(new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:45832'), { code: 'ECONNREFUSED' })
    await assert.rejects(coordinator.recentSessions('project', call), /ECONNREFUSED/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('structured basis-changed drift converges uncreated unknown requests to request-ended while preserving created native sessions and localizing feedback', {
  category: 'unit',
  reason: 'Verifies stuck context/work requests with structured diagnosticCode=basis-changed terminate cleanly when no native session exists yet, never discard an already-created native session, keep pre-create not-started receipts retryable, and localize multi-adapter drift feedback.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const { localizeSessionLaunchError } = await import('@icode-teams/internal-collab-ui/assistant')

  for (const [raw, pattern] of [
    ['Selected iCode role or model changed during preparation', /所选角色或模型配置在准备期间发生变化/],
    ['Selected Claude Code role or model changed during preparation', /所选角色或模型配置在准备期间发生变化/],
    ['Selected model changed before restricted preparation', /所选角色或模型配置在准备期间发生变化/],
    ['Native role or model changed after preparation', /所选角色或模型配置在准备期间发生变化/],
    ['The selected OpenCode shared Skill root changed after preparation; prepare a new request', /共享 Skill 目录在准备期间发生变化/],
    ['Official Skill selection changed after the context request was prepared', /官方 Skill 或指导版本在准备期间发生变化/],
    ['plugin agent-resources startup failed: client operation lock failed (1): Access is denied.', /本机插件启动失败，客户端数据目录或锁文件无写入权限/],
    ['plugin agent-management startup failed: unexpected failure', /本机插件启动失败，请检查客户端健康状态或重启客户端后重试/],
    ['client operation lock failed (75): busy', /本机客户端操作锁获取失败/],
  ] as const) {
    const localized = localizeSessionLaunchError(raw)
    assert.equal(localized.detail, raw)
    assert.match(localized.summary ?? '', pattern)
  }

  const root = await mkdtemp(join(tmpdir(), 'icode-config-drift-converge-'))
  const coordinator = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device-drift' } as any })
  const plans = new Map<string, any>()
  const receipts = new Map<string, any>()
  let loadMode: 'pre-create-drift' | 'unknown-drift-with-native' | 'unknown-drift' | 'succeed' = 'pre-create-drift'
  let created = 0
  const scope = { projectId: 'project', taskId: 'task-1', nodeId: 'node-1' }

  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') return identity
      const c = command.input
      if (c.action === 'task.context.get' || c.action === 'node.context.get') {
        return { subject: identity.subject, task: { projectId: 'project', taskId: 'task-1', title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node-1', title: 'Node', revision: 1 } }
      }
      if (c.action === 'task.continuation.prepare') {
        const plan = { projectId: 'project', owner, directory: c.directory, configuration: c.configuration, manifest: { inlineContext: { value: { ...scope } } } }
        plans.set(c.requestId, plan)
        return { plan }
      }
      if (c.action === 'task.continuation.get') return { subject: identity.subject, requestId: c.requestId, plan: plans.get(c.requestId), sourceSnapshot: null }
      if (c.action === 'task.session.link') return {}
      if (c.action === 'task.session.get') return {}
    }
    if (component === 'project-management') {
      if (command.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
      if (command.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding', revision: 1 }, bindings: [{ bindingId: 'binding', projectId: 'project', revision: 1, root: '/work' }] }
      if (command.action === 'binding.selected') return { project: { projectId: 'project', name: 'Project', revision: 1 }, contractVersion: 1, valid: true, subject: identity.subject, root: '/work', binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: '/work' }, selection: { bindingId: 'binding', revision: 1 } }
      if (command.action === 'binding.verify-snapshot') return { contractVersion: 1, valid: true, subject: identity.subject, root: '/work', binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: '/work' } }
    }
    if (component === 'session-management') return { bindingId: 'proj-session' }
    if (component === 'agent-management') {
      if (command.action === 'work.history') return []
      if (command.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
      if (command.action === 'work.preview') return { available: true, configuration: { role: 'code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' }
      if (command.action === 'context.prepare') {
        const receipt = { requestId: command.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' } }
        receipts.set(command.requestId, receipt)
        return receipt
      }
      const r = receipts.get(command.requestId)
      if (command.action === 'context.load') {
        if (loadMode === 'pre-create-drift') {
          Object.assign(r, { context: 'not-loaded', start: 'not-started', diagnostic: 'Selected Claude Code role or model changed during preparation', diagnosticCode: 'basis-changed' })
          return r
        }
        if (loadMode === 'unknown-drift-with-native') {
          Object.assign(r, { context: 'awaiting-read', start: 'unknown', native: { sessionId: 'native-existing', cwd: '/work' }, diagnostic: 'Official guidance changed before preparation', diagnosticCode: 'basis-changed' })
          return r
        }
        if (loadMode === 'unknown-drift') {
          delete r.native
          Object.assign(r, { context: 'awaiting-read', start: 'unknown', diagnostic: 'The selected OpenCode shared Skill root changed after preparation; prepare a new request', diagnosticCode: 'basis-changed' })
          return r
        }
        created++
        Object.assign(r, { context: 'loaded', start: 'started', native: { sessionId: `native-${created}`, cwd: '/work' }, nativePreparation: { stage: 'opened' }, diagnostic: undefined, diagnosticCode: undefined })
        return r
      }
      if (command.action === 'context.get') {
        if (loadMode === 'unknown-drift') {
          delete r.native
          Object.assign(r, { context: 'awaiting-read', start: 'unknown', diagnostic: 'The selected OpenCode shared Skill root changed after preparation; prepare a new request', diagnosticCode: 'basis-changed' })
        }
        return r
      }
      if (command.action === 'context.link') {
        r.association = { status: 'linked', id: command.associationId }
        return r
      }
    }
    throw new Error(`Unexpected call ${component}:${String(command.action)}`)
  }

  try {
    const firstCmd = { action: 'icode.entry.open' as const, operationId: 'op-pre-create', scope, mode: 'new' as const }
    const preCreate = await coordinator.call(firstCmd, call)
    assert.equal(preCreate.status, 'attention')
    assert.equal(preCreate.reason, undefined)
    assert.equal(preCreate.recovery, 'retry')

    loadMode = 'unknown-drift-with-native'
    const preserved = await coordinator.call({ ...firstCmd, action: 'icode.entry.check' }, call)
    assert.equal(preserved.status, 'attention')
    assert.equal(preserved.reason, undefined, 'already-created native session must not be auto-ended on basis-changed')
    assert.equal(preserved.recovery, 'verify')

    loadMode = 'unknown-drift'
    const ended = await coordinator.call({ ...firstCmd, action: 'icode.entry.check' }, call)
    assert.equal(ended.status, 'attention')
    assert.equal(ended.reason, 'request-ended')
    assert.match(ended.message, /shared Skill root changed after preparation/)

    const afterEndPreview = await coordinator.preview(scope, call)
    assert.equal(afterEndPreview.pendingOperation, undefined, 'request-ended drift must clear pendingOperation')
    assert.equal(afterEndPreview.newSession.available, true)

    loadMode = 'succeed'
    const fresh = await coordinator.call({ action: 'icode.entry.open', operationId: 'op-fresh', scope, mode: 'new', previewProof: afterEndPreview.newSession.proof }, call)
    assert.equal(fresh.status, 'opened')
    assert.equal(fresh.sessionId, 'native-1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('read_fixed_context bind delivers published task materials (file, repo, url) alongside task-context-basis and task.context.materials filters unpublished items', {
  category: 'unit',
  reason: 'Regression for uc-tc-04: verifies task.context.materials queries task.material.list with expectedIdentity, projects only active published materials across all three kinds plus current links, and ContextPackageCoordinator attaches taskMaterials to the initial read_fixed_context bind response.',
}, async () => {
  const { mkdir, realpath, writeFile } = await import('node:fs/promises')
  const { ContextPackageCoordinator } = await import('../../../foundation/agent-execution/src/client/context-coordinator.js')
  const { AgentAdapterRegistry } = await import('../../../foundation/agent-execution/contracts/adapter-registry.js')
  const { packBuiltinSkill } = await import('../../../../engineering/release/build/builtin-skills.js')
  const { obtainBuiltinSkill } = await import('../../../domain/agent-resources/src/client/builtin-skills.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'task-fixed-materials-')))
  const workDir = join(root, 'workspace')
  const basisBody = Buffer.from(JSON.stringify({
    task: { projectId: 'project', taskId: 'task', title: '双会话材料验收', status: 'in-progress' },
    upstreamMaterials: [],
    materialQuery: { action: 'task.material.list', scope: { projectId: 'project', taskId: 'task' }, input: { limit: 20 } },
  }), 'utf8')
  const basisSha = createHash('sha256').update(basisBody).digest('hex')
  const basisFile = join(root, 'task-context-basis.json')
  await mkdir(workDir, { recursive: true })
  await writeFile(basisFile, basisBody)
  const artifact = await packBuiltinSkill(process.cwd(), 'teams-collaboration', '1.0.0')
  const officialSha = createHash('sha256').update(JSON.stringify(artifact)).digest('hex')
  const contentSha = artifact.files.find(file => file.path === 'SKILL.md')!.sha256
  const preparedSource = await obtainBuiltinSkill(join(root, 'resources'), { artifact, sha256: officialSha })
  const businessUrl = 'https://teams.example/'
  const identity = { contractVersion: 1 as const, subject: 'member-1', serviceBindingId: 'sha256:' + createHash('sha256').update(businessUrl).digest('hex') }
  const owner = { adapterId: 'chrys', instanceId: '/icode', environment: 'local' as const }
  const pin = { componentId: artifact.componentId, name: artifact.name, version: artifact.version, sha256: officialSha, contentSha256: contentSha, directory: '/icode/skills/teams-collaboration', files: artifact.files.map(({ content: _, ...f }) => f) }

  const rawMaterialPage = {
    contractVersion: 1,
    materials: [
      { materialId: 'local-note', version: 1, name: '本地验收记录.txt', kind: 'file', state: 'published', createdBy: 'owner', createdAt: '2026-12-10T10:50:00.000Z', file: { contentType: 'text/plain', sizeBytes: 128, sha256: '1'.repeat(64) } },
      { materialId: 'repository-verifier', version: 1, name: '仓库固定校验器.mjs', kind: 'file', state: 'published', createdBy: 'owner', createdAt: '2026-12-10T10:51:00.000Z', sourcePath: 'verify.mjs', file: { contentType: 'application/javascript', sizeBytes: 256, sha256: '2'.repeat(64) } },
      { materialId: 'external-reference', version: 1, name: '外部验收资料', kind: 'url', state: 'published', createdBy: 'owner', createdAt: '2026-12-10T10:52:00.000Z', url: 'https://docs.example.internal/spec' },
      { materialId: 'draft-hidden', version: 1, name: '未发布草稿.md', kind: 'file', state: 'ready', createdBy: 'owner', createdAt: '2026-12-10T10:52:30.000Z' },
      { materialId: 'removed-hidden', version: 1, name: '已移除材料.md', kind: 'file', state: 'published', removedAt: '2026-12-10T10:52:45.000Z', createdBy: 'owner', createdAt: '2026-12-10T10:52:40.000Z' },
    ],
    links: [
      { linkId: 'lnk-1', materialId: 'local-note', version: 1, nodeId: 'node', roundId: 'round-1', current: true, createdBy: 'owner', createdAt: '2026-12-10T10:50:05.000Z' },
      { linkId: 'lnk-old', materialId: 'local-note', version: 1, nodeId: 'node', roundId: 'round-0', current: false, createdBy: 'owner', createdAt: '2026-12-10T10:49:00.000Z' },
    ],
    nextCursor: null,
    hasMore: false,
  }

  let identityReads = 0
  const directCall = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access') {
      if (command.action === 'request-identity') { identityReads++; return identity }
      if (command.action === 'invoke-bound') {
        assert.deepEqual(command.expectedIdentity, identity)
        assert.equal(command.input.action, 'task.material.list')
        assert.deepEqual(command.input.scope, { projectId: 'project', taskId: 'task' })
        return rawMaterialPage
      }
      if (command.action === 'content.download') return { downloadId: 'dl-basis', path: basisFile, sizeBytes: basisBody.length, sha256: basisSha }
      if (command.action === 'content.release') return { released: true }
    }
    throw new Error(`Unexpected direct call ${component}:${String(command.action)}`)
  }

  try {
    const snapshot = await taskSessionAction({ action: 'task.context.materials', projectId: 'project', taskId: 'task', expectedIdentity: identity }, directCall, businessUrl) as { materials: Array<Record<string, unknown>>; links: Array<Record<string, unknown>>; hasMore: boolean }
    assert.equal(identityReads, 0, 'task.context.materials with expectedIdentity skips redundant request-identity')
    assert.deepEqual(snapshot.materials.map(item => item.materialId), ['local-note', 'repository-verifier', 'external-reference'])
    assert.equal(snapshot.materials[1]?.sourcePath, 'verify.mjs')
    assert.equal(snapshot.materials[2]?.url, 'https://docs.example.internal/spec')
    assert.deepEqual(snapshot.links.map(item => item.linkId), ['lnk-1'])
    assert.equal(snapshot.hasMore, false)

    let readerEndpoint: { url: string; token: string } | undefined
    let boundPayload: any
    const plan: any = {
      projectId: 'project',
      owner,
      directory: { bindingId: 'binding', expectedRevision: 1 },
      configuration: { role: 'Code', model: 'model' },
      manifest: {
        contractVersion: 1,
        packageId: 'req-mat-1',
        version: 'v1',
        inlineContext: { version: 'v1', value: { projectId: 'project', taskId: 'task', nodeId: 'node', opening: '开始处理节点任务。', guidance: { componentId: artifact.componentId, id: artifact.name } } },
        materials: [{ id: 'task-context-basis', version: basisSha, sha256: basisSha, bytes: basisBody.length, mediaType: 'application/json', required: true, reference: { kind: 'task-context-basis', scope: { projectId: 'project', taskId: 'task', nodeId: 'node', linkId: 'initial-1' }, requestId: 'req-mat-1', sha256: basisSha } }],
      },
    }
    const instances: any[] = [{ selected: true, owner, name: 'iCode', installation: { id: '/icode', version: '0.36.0' } }]
    const executionConfig: any = {
      dataDir: join(root, 'exec'),
      businessUrl,
      device: { nodeId: 'device', pending: false },
      launcher: { commandPath: '/usr/local/bin/icode-teams' },
      resources: { skills: async () => [{ artifact, sha256: officialSha }] },
      dispatch: {
        call: async (component: string, input: any) => {
          if (component === 'agent-resources' && input.action === 'builtin.obtain') return [preparedSource]
          if (component === 'team-collaboration' && input.action === 'context.authorize') return { subject: identity.subject, serviceBinding: businessUrl }
          if (component === 'team-collaboration' && input.action === 'task.context.materials') {
            return taskSessionAction(input, directCall, businessUrl)
          }
          if (component === 'project-management' && (input.action === 'launch.directory-resolve' || input.action === 'launch.directory-verify')) {
            return { contractVersion: 1, subject: identity.subject, valid: true, root: workDir, binding: { bindingId: 'binding', revision: 1 } }
          }
          throw new Error(`Unexpected dispatch ${component}:${String(input.action)}`)
        },
      },
    }
    const contextCoordinator = new ContextPackageCoordinator(executionConfig, new AgentAdapterRegistry(['agent-adapter-icode']))
    const adapterCall = async (component: string, command: any): Promise<any> => {
      if (component === 'account-access') return directCall(component, command)
      if (component === 'agent-adapter-icode') {
        if (command.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: component, actions: [] }
        const sub = command.command
        if (sub.action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
        if (sub.action === 'work.builtin.install' || sub.action === 'work.builtin.inspect') return [pin]
        if (sub.action === 'work.preflight') return { status: 'ready', requestSha256: 'a'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, builtinSkills: [{ ...pin, discovery: 'verified', reading: 'unverified' }] }
        if (sub.action === 'work.bootstrap.create') { readerEndpoint = sub.reader; return { stage: 'created', sessionId: 'native-mat-1' } }
        if (sub.action === 'work.bootstrap.send') {
          const rpc = async (args: Record<string, unknown>) => {
            const res = await fetch(readerEndpoint!.url, { method: 'POST', headers: { authorization: `Bearer ${readerEndpoint!.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_fixed_context', arguments: args } }) })
            return res.json() as Promise<any>
          }
          boundPayload = JSON.parse((await rpc({ operation: 'bind' })).result.content[0].text)
          const tokens = Object.fromEntries(boundPayload.pages.filter((p: any) => p.acknowledge).map((p: any) => [p.materialId, p.acknowledge]))
          const confirmed = JSON.parse((await rpc({ operation: 'confirm', acknowledgements: tokens })).result.content[0].text)
          assert.equal(confirmed.context, 'loaded')
          return { stage: 'prepared', sessionId: 'native-mat-1' }
        }
        if (sub.action === 'work.bootstrap.open') return { stage: 'opened', sessionId: 'native-mat-1' }
        if (sub.action === 'context.verify-preparation-session') return { verified: true }
        if (sub.action === 'work.bootstrap.abort') return { status: 'released' }
      }
      throw new Error(`Unexpected adapter call ${component}:${JSON.stringify(command)}`)
    }
    const expectedAuthority = { subject: identity.subject, serviceBinding: businessUrl }
    await contextCoordinator.call('team-collaboration', { action: 'context.prepare', requestId: 'req-mat-1', expectedAuthority, plan }, instances, adapterCall)
    const loaded = await contextCoordinator.call('team-collaboration', { action: 'context.load', requestId: 'req-mat-1', expectedAuthority }, instances, adapterCall)
    assert.equal(loaded.context, 'loaded')
    assert.equal(loaded.start, 'started')
    assert.deepEqual(boundPayload.taskMaterials.materials.map((item: any) => item.materialId), ['local-note', 'repository-verifier', 'external-reference'])
    assert.deepEqual(boundPayload.taskMaterials.links.map((item: any) => item.linkId), ['lnk-1'])
    assert.match(boundPayload.nextStep, /taskMaterials/)
    assert.match(boundPayload.preparationContext, /未发现可用协作技能资源/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('launch modal stepper progression and ICodeEntryJobs initial progress stay strictly monotonic', {
  category: 'unit',
  reason: 'Verifies both backend initial pending progress (never bare 正在创建 causing Step 2->Step 1 regression) and frontend creatingSessionSteps positive phase detection across new and restore flows.',
}, async () => {
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const { creatingSessionSteps } = await import('../../../domain/team-collaboration/src/client/ui/experience-icode-view.js')

  const stepSignature = (steps: ReturnType<typeof creatingSessionSteps>) => steps.map(step => step.state)
  assert.deepEqual(stepSignature(creatingSessionSteps('new', undefined)), ['active', 'pending', 'pending'])
  assert.deepEqual(stepSignature(creatingSessionSteps('new', '正在创建')), ['active', 'pending', 'pending'])
  assert.deepEqual(stepSignature(creatingSessionSteps('new', '正在检查工作目录和 iCode 配置…')), ['active', 'pending', 'pending'])
  assert.deepEqual(
    stepSignature(creatingSessionSteps('new', '正在创建会话并等待模型完成初始回复，首次准备可能需要几分钟，无需重复创建。')),
    ['done', 'active', 'pending'],
  )
  assert.deepEqual(stepSignature(creatingSessionSteps('default', undefined)), ['active', 'pending'])
  assert.deepEqual(stepSignature(creatingSessionSteps('default', '正在核验原会话状态…')), ['active', 'pending'])
  assert.deepEqual(stepSignature(creatingSessionSteps('default', '正在恢复并打开原会话，请稍候…')), ['done', 'active'])

  const dataDir = await mkdtemp(join(tmpdir(), 'entry-jobs-stepper-'))
  let releaseCheck!: () => void
  const checkGate = new Promise<void>(resolve => { releaseCheck = resolve })
  let enteredCheck!: () => void
  const checkEntered = new Promise<void>(resolve => { enteredCheck = resolve })
  const dependencies = {
    call: async (target: string, raw: unknown): Promise<unknown> => {
      const c = raw as { action?: string }
      if (target === 'account-access' && c.action === 'request-identity') return identity
      enteredCheck()
      await checkGate
      throw new Error('controlled stop after progress observation')
    },
  }
  const jobs = new ICodeEntryJobs(
    { dataDir, businessUrl, device: { nodeId: 'device' } as any, dependencies, dispatch: dependencies },
    () => {},
  )
  try {
    const newCommand = { action: 'icode.entry.open' as const, operationId: 'stepper-new-1', mode: 'new' as const, scope: { projectId: 'project' } }
    const initial = await jobs.call(newCommand, dependencies.call)
    assert.equal(initial.status, 'pending')
    assert.equal(initial.message, '正在检查工作目录和 iCode 配置…')
    assert.deepEqual(stepSignature(creatingSessionSteps('new', initial.message)), ['active', 'pending', 'pending'])

    await checkEntered
    const running = await jobs.call({ ...newCommand, action: 'icode.entry.status' }, dependencies.call)
    assert.equal(running.status, 'pending')
    assert.equal(running.message, '正在检查工作目录和 iCode 配置…')
    assert.deepEqual(stepSignature(creatingSessionSteps('new', running.message)), ['active', 'pending', 'pending'])

    releaseCheck()
    let settled = running
    for (let i = 0; i < 100 && settled.status === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      settled = await jobs.call({ ...newCommand, action: 'icode.entry.status' }, dependencies.call)
    }
    assert.equal(settled.status, 'attention')

    const restoreCommand = { action: 'icode.entry.open' as const, operationId: 'stepper-restore-1', mode: 'default' as const, scope: { projectId: 'project' }, sourceRequestId: 'orig-1' }
    const restoreInitial = await jobs.call(restoreCommand, dependencies.call)
    assert.equal(restoreInitial.status, 'pending')
    assert.equal(restoreInitial.message, '正在核验原会话状态…')
    assert.deepEqual(stepSignature(creatingSessionSteps('default', restoreInitial.message)), ['active', 'pending'])

    const checkCommand = { action: 'icode.entry.check' as const, operationId: 'stepper-check-1', mode: 'new' as const, scope: { projectId: 'project-check' } }
    const checkInitial = await jobs.call(checkCommand, dependencies.call)
    assert.equal(checkInitial.status, 'pending')
    assert.equal(checkInitial.message, '正在核对原请求，请稍候…')

    for (const command of [restoreCommand, checkCommand]) {
      let current = await jobs.call({ ...command, action: 'icode.entry.status' }, dependencies.call)
      for (let i = 0; i < 100 && current.status === 'pending'; i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
        current = await jobs.call({ ...command, action: 'icode.entry.status' }, dependencies.call)
      }
      assert.equal(current.status, 'attention')
    }
  } finally {
    releaseCheck()
    jobs.dispose()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('pending entry observation wakes on durable completion, expires and rechecks the caller identity', {
  category: 'unit', reason: 'Waiting for a state change must avoid repeated status calls without disclosing a result after account changes.',
}, async t => {
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'entry-status-change-'))
  const timer = holdTimeout(t, 750)
  let finish!: () => void
  const work = new Promise<void>(resolve => { finish = resolve })
  const call = async () => identity
  const jobs = new ICodeEntryJobs({ dataDir, businessUrl, device: { nodeId: 'device' } as any,
    dependencies: { call }, dispatch: { call } }, error => assert.fail(String(error)), async () => {
    await work
    return { status: 'setup', message: 'done' }
  })
  const command = { action: 'icode.entry.open', operationId: 'watch-1', mode: 'new', scope: { projectId: 'project', taskId: 'task' } } as const
  const watch = { ...command, action: 'icode.entry.status', waitForUpdate: true } as const
  try {
    await assert.rejects(jobs.call({ ...command, waitForUpdate: true }, call), /Invalid iCode/)
    assert.equal((await jobs.call(command, call)).status, 'pending')
    await assert.rejects(jobs.call({ ...watch, mode: 'default' }, call), /身份或内容/)
    const expired = jobs.call(watch, call)
    await timer()
    assert.equal((await expired).status, 'pending')
    const waiting = Array.from({ length: 32 }, () => jobs.call(watch, call))
    await waitFor(timer.pending, count => count === waiting.length, 'bounded status waiters')
    await assert.rejects(jobs.call(watch, call), /等待队列已满/)
    timer.releaseAll()
    assert.ok((await Promise.all(waiting)).every(result => result.status === 'pending'))
    let checks = 0
    const changed = assert.rejects(jobs.call(watch, async () => ++checks === 1 ? identity : { ...identity, subject: 'other' }), /身份已变化/)
    const completed = jobs.call(watch, call)
    await waitFor(timer.pending, count => count === 2, 'two status waiters')
    finish()
    await changed
    assert.deepEqual(await completed, { status: 'setup', message: 'done' })
    assert.equal(timer.pending(), 0)
    assert.equal((await jobs.call(watch, call)).status, 'setup')
    assert.equal(timer.scheduled(), waiting.length + 3)
  } finally {
    finish()
    jobs.dispose()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('user-waiting entry attention is recorded as waiting without a failure event', {
  category: 'unit', reason: 'Preview changes and pending checks need user action; they are not system failures.',
}, async () => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'test-entry-waiting', emit: record => { records.push(record) } })
  const command = { action: 'icode.entry.open', mode: 'new', operationId: 'cafebabe-03cd-4455-9999-0123456789ac',
    scope: { projectId: 'private-project' } } as const
  try {
    await observeEntryJob(telemetry.observe, '1', command, async () => ({
      status: 'attention', reason: 'preview-changed', disposition: 'waiting_user', message: 'private-preview',
    }))
  } finally { await telemetry.shutdown() }
  const phase = records.find(record => record.name === 'agent.execution.phase')
  assert.equal(phase?.attributes?.['result.outcome'], 'waiting')
  assert.equal(records.some(record => record.name === 'agent.execution.phase.failed' || record.name === 'collab.icode.attention'), false)
})

caseTest('an attention result produces searchable error evidence without exporting session contents', {
  category: 'unit', reason: 'An asynchronous native failure can resolve its job promise and still require diagnosis.',
}, async () => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'test-entry-job', emit: record => { records.push(record) } })
  const command = { action: 'icode.entry.open', mode: 'new', operationId: 'cafebabe-03cd-4455-9999-0123456789ab',
    scope: { projectId: 'private-project', taskId: 'private-task' } } as const
  const result = { status: 'attention', requestId: '12345678-03cd-4455-9999-0123456789ab', message: 'private-message', recovery: 'verify' } as const
  try {
    assert.equal(await observeEntryJob(telemetry.observe, '1', command, async () => result), result)
    await observeEntryJob(telemetry.observe, '1', { ...command, action: 'icode.entry.check' },
      async () => ({ status: 'opened', message: 'private-notice', sessionId: 'private-session' }))
  } finally { await telemetry.shutdown() }
  const failures = records.filter(record => record.status === 'error')
  assert.equal(failures.length, 1)
  assert.equal(failures[0]!.name, 'collab.icode.attention')
  assert.equal(failures[0]!.operationId, command.operationId)
  assert.equal(failures[0]!.attributes?.['request.id'], result.requestId)
  assert.equal(failures[0]!.attributes?.recovery, 'verify')
  const phases = records.filter(record => record.name === 'agent.execution.phase')
  assert.equal(phases.length, 2)
  assert.ok(phases.every(phase => phase.operationId === command.operationId
    && phase.attributes?.['execution.phase'] === 'request' && phase.attributes?.['execution.operationKey']))
  assert.deepEqual(phases.map(phase => phase.attributes?.['result.outcome']), ['unknown', 'completed'])
  assert.doesNotMatch(JSON.stringify(records), /private-/)
})

caseTest('entry observation separates attempts without disclosing request or session contents', {
  category: 'unit', reason: 'A background check may resume an existing operation without launching another process.',
}, async () => {
  const events: AgentRun[] = []
  const command = { action: 'icode.entry.open', operationId: 'private-op', mode: 'default',
    scope: { projectId: 'private-project', taskId: 'private-task', nodeId: 'private-node' } } as const
  const emit = (snapshot: AgentRun) => { events.push(snapshot) }
  const error = new Error('private-message')
  await assert.rejects(observeEntry(command, async () => { throw error }, emit), error)
  const result = { status: 'opened', message: 'private-message', sessionId: 'private-session' } as const
  assert.equal(await observeEntry({ ...command, action: 'icode.entry.check' }, async () => result, emit), result)
  assert.ok(events.every(isAgentRun))
  assert.deepEqual(events.map(item => item.entry?.status), ['running', 'failed', 'running', 'opened'])
  assert.deepEqual(events.map(item => item.sequence), [1, 2, 1, 2])
  assert.equal(events[0].runId, events[1].runId)
  assert.notEqual(events[0].runId, events[2].runId)
  assert.deepEqual(events[0].entry, events[2].entry)
  assert.ok(events[0].entry?.stepKey)
  assert.doesNotMatch(JSON.stringify(events), /private-/)
})

caseTest('entry job concurrency is bounded across independent tasks without overlapping the same task', {
  category: 'unit', reason: 'Exercise file-based admission, per-task ownership and queue draining with controlled completion gates.',
}, async () => {
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'entry-concurrency-'))
  const path = join(root, 'icode-entry-jobs', 'limits.json')
  const call = async () => identity
  const config = { dataDir: root, businessUrl, device: { nodeId: 'device-limits' } as any, dependencies: { call } as any, dispatch: { call } as any }
  const releases: Array<() => void> = []
  const started: string[] = []
  const reported: unknown[] = []
  const jobs = new ICodeEntryJobs(config, error => reported.push(error), async command => {
    started.push(command.operationId)
    await new Promise<void>(resolve => releases.push(resolve))
    return { status: 'setup', message: 'done' }
  })
  const command = (i: number) => ({
    action: 'icode.entry.open' as const, mode: 'new' as const, operationId: 'op-' + i, scope: { projectId: 'project', taskId: 'task-' + i },
  })
  const wait = async (ready: () => Promise<boolean>) => {
    const until = Date.now() + 10_000
    while (!await ready()) {
      if (Date.now() > until) throw new Error('entry job did not reach its next state')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  const settled = (i: number) => wait(async () => (await jobs.call({ ...command(i), action: 'icode.entry.status' }, call)).status === 'setup')
  try {
    await mkdir(join(root, 'icode-entry-jobs'))
    for (const invalid of ['{}', '{"maxConcurrent":0}', '{"maxConcurrent":5}', '{"maxConcurrent":2.5}', '{"maxConcurrent":"3"}', '{"maxConcurrent":3,"extra":1}']) {
      await writeFile(path, invalid)
      await assert.rejects(jobs.call(command(1), call), /并发配置/)
    }
    await writeFile(path, '{')
    await assert.rejects(jobs.call(command(1), call), SyntaxError)
    await rm(path)
    for (let i = 1; i <= 3; i++) assert.equal((await jobs.call(command(i), call)).status, 'pending')
    await wait(async () => started.length >= 2)
    assert.equal((await jobs.call({ ...command(1), operationId: 'same-task' }, call)).status, 'attention')
    assert.deepEqual(started, ['op-1', 'op-2'])
    for (const limit of [3, 4]) {
      await writeFile(path, JSON.stringify({ maxConcurrent: limit }))
      assert.equal((await jobs.call(command(limit + 1), call)).status, 'pending')
      await wait(async () => started.length >= limit)
      assert.equal(started.length, limit)
    }
    assert.equal((await jobs.call({ ...command(3), operationId: 'same-task-again' }, call)).status, 'attention')
    await writeFile(path, '{"maxConcurrent":1}')
    assert.equal((await jobs.call(command(6), call)).status, 'pending')
    for (let i = 1; i <= 6; i++) {
      await wait(async () => started.length >= i)
      assert.equal(started.length, Math.max(4, i))
      releases[i - 1]!()
      await settled(i)
    }
    assert.deepEqual(started, Array.from({ length: 6 }, (_, i) => 'op-' + (i + 1)))
    assert.deepEqual(reported, [])
  } finally {
    jobs.dispose()
    for (const release of releases) release()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ICodeEntryJobs marks pre-pending startup failures as ended failed attention instead of stuck unknown', {
  category: 'unit',
  reason: 'Verifies deterministic failures thrown before any pending session is recorded (such as plugin startup lock ACL denial) return reason request-ended and disposition failed so the launch modal presents explicit failure and allows immediate retry without repeating the failed operationId.',
}, async () => {
  const { ICodeEntryJobs } = await import('../../../domain/team-collaboration/src/client/icode-entry-jobs.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-entry-pre-pending-fail-'))
  const reported: unknown[] = []
  const call = async (component: string, command: any): Promise<any> => {
    if (component === 'account-access' && command.action === 'request-identity') return identity
    throw new Error('plugin agent-resources startup failed: client operation lock failed (1): Access is denied.')
  }
  const jobs = new ICodeEntryJobs({
    dataDir: root,
    businessUrl,
    device: { nodeId: 'device-acl-fail' } as any,
    dependencies: { call } as any,
    dispatch: { call } as any,
  }, error => reported.push(error))
  try {
    const command = {
      action: 'icode.entry.open' as const,
      mode: 'new' as const,
      operationId: 'op-pre-pending-acl-fail',
      scope: { projectId: 'project-1', taskId: 'task-1' },
    }
    const first = await jobs.call(command, call)
    assert.equal(first.status, 'pending')
    let settled = first
    for (let i = 0; i < 40 && settled.status === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      settled = await jobs.call({ ...command, action: 'icode.entry.status' }, call)
    }
    assert.equal(settled.status, 'attention')
    assert.equal(settled.reason, 'request-ended')
    assert.equal(settled.disposition, 'failed')
    assert.equal(settled.recovery, undefined)
    assert.match(settled.message, /Access is denied/)
    assert.deepEqual(await jobs.call(command, call), settled)
    assert.equal(reported.length, 1)
  } finally {
    jobs.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ICodeEntryCoordinator completes opened task sessions without session-management and preserves sessionId plus failure reason when association fails', {
  category: 'unit',
  reason: 'Verifies optional session-management absence completes opened task sessions cleanly without pending deadlock, while active session-management association failure preserves native sessionId, concrete diagnostic, check recovery, and fresh-launch escape hatch.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const makeComponents = (entries: Array<{ id: string; active: boolean }>) => ({
    getSnapshot: () => ({
      contractVersion: 1 as const,
      revision: 1,
      ready: true,
      components: entries.map(entry => ({ id: entry.id, type: 'feature' as const, version: '1.0.0', active: entry.active })),
    }),
    subscribe: () => () => {},
  })

  const rootOffline = await mkdtemp(join(tmpdir(), 'icode-entry-sm-offline-'))
  const rootActive = await mkdtemp(join(tmpdir(), 'icode-entry-sm-assoc-fail-'))
  const nodeScope = { projectId: 'project', taskId: 'task', nodeId: 'node' }
  try {
    const plansOffline = new Map<string, any>()
    const receiptsOffline = new Map<string, any>()
    let offlineCreates = 0
    let smCallsOffline = 0
    const callOffline = async (component: string, command: any): Promise<any> => {
      if (component === 'account-access') {
        if (command.action === 'request-identity') return identity
        const c = command.input
        if (c.action === 'node.context.get' || c.action === 'task.context.get') return { subject: identity.subject, task: { projectId: 'project', taskId: 'task', title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node', title: 'Node', revision: 1 } }
        if (c.action === 'task.continuation.prepare') {
          const plan = { projectId: 'project', owner, directory: c.directory, configuration: c.configuration, manifest: { inlineContext: { value: { ...c.scope } } } }
          plansOffline.set(c.requestId, plan)
          return { plan }
        }
        if (c.action === 'task.continuation.get') return { subject: identity.subject, requestId: c.requestId, plan: plansOffline.get(c.requestId), sourceSnapshot: null }
      }
      if (component === 'project-management') {
        if (command.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
        if (command.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding', revision: 1 }, bindings: [{ bindingId: 'binding', projectId: 'project', revision: 1, root: '/work' }] }
        if (command.action === 'binding.selected') return { project: { projectId: 'project', name: 'Project', revision: 1 }, contractVersion: 1, valid: true, subject: identity.subject, root: '/work', binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: '/work' }, selection: { bindingId: 'binding', revision: 1 } }
      }
      if (component === 'session-management') {
        smCallsOffline++
        throw new Error('session-management must not be invoked when inactive')
      }
      if (component === 'agent-management') {
        if (command.action === 'work.history') return []
        if (command.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
        if (command.action === 'work.preview') return { available: true, configuration: { role: 'code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' }
        if (command.action === 'context.prepare') {
          const r = { requestId: command.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' } }
          receiptsOffline.set(command.requestId, r)
          return r
        }
        const r = receiptsOffline.get(command.requestId)
        if (command.action === 'context.load') {
          offlineCreates++
          Object.assign(r, { context: 'loaded', start: 'started', native: { sessionId: `native-offline-${offlineCreates}`, cwd: '/work' }, nativePreparation: { stage: 'opened' } })
          return r
        }
        if (command.action === 'context.get') return r
      }
      throw new Error(`Unexpected offline call ${component}:${String(command.action)}`)
    }

    const offlineConfig = { dataDir: rootOffline, businessUrl, device: { nodeId: 'device' } as any, components: makeComponents([{ id: 'session-management', active: false }]) }
    const offlineCoordinator = new ICodeEntryCoordinator(offlineConfig)
    const openedOffline = await offlineCoordinator.call({ action: 'icode.entry.open', operationId: 'op-offline-1', mode: 'new', scope: nodeScope }, callOffline)
    assert.equal(openedOffline.status, 'opened')
    assert.equal(openedOffline.sessionId, 'native-offline-1')
    assert.equal(openedOffline.message, '会话已打开（当前未启用会话管理插件，暂不自动关联云端会话）')
    assert.equal(smCallsOffline, 0)
    assert.equal(offlineCreates, 1)

    const restartedOffline = new ICodeEntryCoordinator(offlineConfig)
    const previewAfterOffline = await restartedOffline.preview(nodeScope, callOffline)
    assert.equal(previewAfterOffline.pendingOperation, undefined, 'no pending deadlock remains after offline session open')
    const secondOffline = await restartedOffline.call({ action: 'icode.entry.open', operationId: 'op-offline-2', mode: 'new', scope: nodeScope, previewProof: previewAfterOffline.newSession.proof }, callOffline)
    assert.equal(secondOffline.status, 'opened')
    assert.equal(secondOffline.sessionId, 'native-offline-2')
    assert.equal(offlineCreates, 2)

    const plansActive = new Map<string, any>()
    const receiptsActive = new Map<string, any>()
    let activeCreates = 0
    let assignMode: 'throw' | 'unlinked' | 'succeed' = 'throw'
    const callActive = async (component: string, command: any): Promise<any> => {
      if (component === 'account-access') {
        if (command.action === 'request-identity') return identity
        const c = command.input
        if (c.action === 'node.context.get' || c.action === 'task.context.get') return { subject: identity.subject, task: { projectId: 'project', taskId: 'task', title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node', title: 'Node', revision: 1 } }
        if (c.action === 'task.continuation.prepare') {
          const plan = { projectId: 'project', owner, directory: c.directory, configuration: c.configuration, manifest: { inlineContext: { value: { ...c.scope } } } }
          plansActive.set(c.requestId, plan)
          return { plan }
        }
        if (c.action === 'task.continuation.get') return { subject: identity.subject, requestId: c.requestId, plan: plansActive.get(c.requestId), sourceSnapshot: null }
        if (c.action === 'task.session.link') return {}
      }
      if (component === 'project-management') {
        if (command.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
        if (command.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding', revision: 1 }, bindings: [{ bindingId: 'binding', projectId: 'project', revision: 1, root: '/work' }] }
        if (command.action === 'binding.selected') return { project: { projectId: 'project', name: 'Project', revision: 1 }, contractVersion: 1, valid: true, subject: identity.subject, root: '/work', binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: '/work' }, selection: { bindingId: 'binding', revision: 1 } }
      }
      if (component === 'session-management' && command.action === 'project-session.assign') {
        if (assignMode === 'throw') throw new Error('session-management capture failed')
        return { bindingId: 'proj-session-1' }
      }
      if (component === 'agent-management') {
        if (command.action === 'work.history') return []
        if (command.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, owner, capability: { status: 'supported' } }] }
        if (command.action === 'work.preview') return { available: true, configuration: { role: 'code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' }
        if (command.action === 'context.prepare') {
          const r = { requestId: command.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' } }
          receiptsActive.set(command.requestId, r)
          return r
        }
        const r = receiptsActive.get(command.requestId)
        if (command.action === 'context.load') {
          activeCreates++
          Object.assign(r, { context: 'loaded', start: 'started', native: { sessionId: `native-active-${activeCreates}`, cwd: '/work' }, nativePreparation: { stage: 'opened' } })
          return r
        }
        if (command.action === 'context.get') return r
        if (command.action === 'context.link') {
          if (assignMode === 'succeed') r.association = { status: 'linked', id: command.associationId }
          return r
        }
      }
      throw new Error(`Unexpected active call ${component}:${String(command.action)}`)
    }

    const activeConfig = { dataDir: rootActive, businessUrl, device: { nodeId: 'device' } as any, components: makeComponents([{ id: 'session-management', active: true }]) }
    const activeCoordinator = new ICodeEntryCoordinator(activeConfig)
    const failedAssoc = await activeCoordinator.call({ action: 'icode.entry.open', operationId: 'op-assoc-1', mode: 'new', scope: nodeScope }, callActive)
    assert.equal(failedAssoc.status, 'attention')
    assert.equal(failedAssoc.sessionId, 'native-active-1')
    assert.equal(failedAssoc.recovery, 'retry')
    assert.equal(failedAssoc.disposition, 'waiting_user')
    assert.match(failedAssoc.message, /会话已打开.*session-management capture failed/)
    assert.doesNotMatch(failedAssoc.message, /会话启动结果待核对；不会重复创建/)

    assignMode = 'unlinked'
    const stillUnlinked = await activeCoordinator.call({ action: 'icode.entry.check', operationId: 'op-assoc-1', mode: 'new', scope: nodeScope }, callActive)
    assert.equal(stillUnlinked.status, 'attention')
    assert.equal(stillUnlinked.sessionId, 'native-active-1')
    assert.equal(stillUnlinked.recovery, 'retry')
    assert.match(stillUnlinked.message, /会话已打开/)
    assert.doesNotMatch(stillUnlinked.message, /会话启动结果待核对；不会重复创建/)

    assignMode = 'succeed'
    const recoveredCheck = await activeCoordinator.call({ action: 'icode.entry.check', operationId: 'op-assoc-1', mode: 'new', scope: nodeScope }, callActive)
    assert.equal(recoveredCheck.status, 'opened')
    assert.equal(recoveredCheck.sessionId, 'native-active-1')
    assert.equal(recoveredCheck.message, '已打开协作会话。')
    assert.equal(activeCreates, 1, 'checking recovers linking without duplicating the opened session')

    assignMode = 'throw'
    const stuckAgain = await activeCoordinator.call({ action: 'icode.entry.open', operationId: 'op-assoc-2', mode: 'new', scope: nodeScope }, callActive)
    assert.equal(stuckAgain.status, 'attention')
    assert.equal(stuckAgain.sessionId, 'native-active-2')
    const stuckPreview = await activeCoordinator.preview(nodeScope, callActive)
    assert.equal(stuckPreview.pendingOperation?.operationId, 'op-assoc-2')

    assignMode = 'succeed'
    const freshStart = await activeCoordinator.call({ action: 'icode.entry.open', operationId: 'op-assoc-fresh', mode: 'new', scope: nodeScope, previewProof: stuckPreview.newSession.proof }, callActive)
    assert.equal(freshStart.status, 'opened')
    assert.equal(freshStart.sessionId, 'native-active-3')
    assert.equal(freshStart.message, '已打开协作会话。')
    const afterFreshPreview = await new ICodeEntryCoordinator(activeConfig).preview(nodeScope, callActive)
    assert.equal(afterFreshPreview.pendingOperation, undefined, 'fresh launch clears pendingOperation across restarts')
  } finally {
    await rm(rootOffline, { recursive: true, force: true })
    await rm(rootActive, { recursive: true, force: true })
  }
})

caseTest('ICodeEntryCoordinator uses provider-declared instanceName instead of hardcoding iCode on new session open', {
  category: 'unit',
  reason: 'Verifies opened receipt message and instanceName reflect non-iCode provider names without adapterId whitelists.',
}, async () => {
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')
  const makeComponents = (entries: Array<{ id: string; active: boolean }>) => ({
    getSnapshot: () => ({
      contractVersion: 1 as const,
      revision: 1,
      ready: true,
      components: entries.map(entry => ({ id: entry.id, type: 'feature' as const, version: '1.0.0', active: entry.active })),
    }),
    subscribe: () => () => {},
  })
  const root = await mkdtemp(join(tmpdir(), 'icode-entry-non-icode-name-'))
  const businessUrl = 'http://127.0.0.1:43299'
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(new URL(businessUrl).href).digest('hex') }
  const owner = { adapterId: 'codex-adapter', instanceId: 'default', environment: 'local' as const }
  const nodeScope = { projectId: 'project', taskId: 'task', nodeId: 'node' }
  const plans = new Map<string, any>()
  const receipts = new Map<string, any>()
  try {
    const call = async (component: string, command: any): Promise<any> => {
      if (component === 'account-access') {
        if (command.action === 'request-identity') return identity
        const c = command.input
        if (c.action === 'node.context.get' || c.action === 'task.context.get') return { subject: identity.subject, task: { projectId: 'project', taskId: 'task', title: 'Task', displayKey: 'T-1', revision: 1 }, node: { nodeId: 'node', title: 'Node', revision: 1 } }
        if (c.action === 'task.continuation.prepare') {
          const plan = { projectId: 'project', owner, directory: c.directory, configuration: c.configuration, manifest: { inlineContext: { value: { ...c.scope } } } }
          plans.set(c.requestId, plan)
          return { plan }
        }
        if (c.action === 'task.continuation.get') return { subject: identity.subject, requestId: c.requestId, plan: plans.get(c.requestId), sourceSnapshot: null }
        if (c.action === 'task.session.link') return {}
      }
      if (component === 'project-management') {
        if (command.action === 'project.get') return { subject: identity.subject, project: { projectId: 'project', name: 'Project', revision: 1 } }
        if (command.action === 'binding.list') return { contractVersion: 1, selection: { bindingId: 'binding', revision: 1 }, bindings: [{ bindingId: 'binding', projectId: 'project', revision: 1, root: '/work' }] }
        if (command.action === 'binding.selected') return { project: { projectId: 'project', name: 'Project', revision: 1 }, contractVersion: 1, valid: true, subject: identity.subject, root: '/work', binding: { projectId: 'project', bindingId: 'binding', revision: 1, root: '/work' }, selection: { bindingId: 'binding', revision: 1 } }
      }
      if (component === 'session-management' && command.action === 'project-session.assign') {
        return { bindingId: 'proj-session-codex-1' }
      }
      if (component === 'agent-management') {
        if (command.action === 'work.history') return []
        if (command.action === 'work.instances') return { contractVersion: 1, instances: [{ selected: true, name: 'Codex · 0.9.0', owner, capability: { status: 'supported' } }] }
        if (command.action === 'work.preview') return { available: true, configuration: { role: 'code', model: 'model' }, configurationRevision: 'r1', instanceRevision: 'i1', instanceName: 'Codex · 0.9.0', roleName: 'Code', modelName: 'Model' }
        if (command.action === 'context.prepare') {
          const r = { requestId: command.requestId, preparation: 'prepared', context: 'not-loaded', start: 'not-started', owner, association: { status: 'not-linked' } }
          receipts.set(command.requestId, r)
          return r
        }
        const r = receipts.get(command.requestId)
        if (command.action === 'context.load') {
          Object.assign(r, { context: 'loaded', start: 'started', native: { sessionId: 'native-codex-1', cwd: '/work' }, nativePreparation: { stage: 'opened' } })
          return r
        }
        if (command.action === 'context.get') return r
        if (command.action === 'context.link') {
          r.association = { status: 'linked', id: command.associationId }
          return r
        }
      }
      throw new Error(`Unexpected call ${component}:${String(command.action)}`)
    }
    const coordinator = new ICodeEntryCoordinator({ dataDir: root, businessUrl, device: { nodeId: 'device' } as any, components: makeComponents([{ id: 'session-management', active: true }]) })
    const opened = await coordinator.call({ action: 'icode.entry.open', operationId: 'op-codex-name-1', mode: 'new', scope: nodeScope }, call)
    assert.equal(opened.status, 'opened')
    assert.equal(opened.instanceName, 'Codex · 0.9.0')
    assert.equal(opened.message, '已打开协作会话。')
    assert.equal(opened.message.includes('iCode'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
