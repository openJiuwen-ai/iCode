// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { Context } from '@deepseek-ai/cordis'
import {
  caseTest,
  checkpoint as artifactAssert,
  flowTest,
  type Assertions
} from '../../../../engineering/testing/flow-test.js'
import { rm } from 'node:fs/promises'
import { fixture } from './coordinator-fixture.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { analyzeBusinessInstances } from '../../../../observability/diagnostics/src/feature-analysis.js'
import { generatedFeatureCatalog } from '../../../../observability/diagnostics/src/feature-catalog.generated.js'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import { bundleFiles } from '../../../../framework/shared/plugin-contracts/bundle-manifest.js'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { realpath, writeFile } from 'node:fs/promises'

caseTest('shared work Skills use the selected runtime root and preserve required and optional outcomes', { category: 'unit', reason: 'Exercises the packaged coordinator through its public command boundary: one capability call supplies the root, sequential preparation binds it into the persisted plan, and a changed root blocks start before opening a terminal.' }, async () => {
  const { root, plugin } = await fixture(), ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'shared-work-preparation', nodeId: 'fixture', emit: () => {} }); telemetry.provide(ctx)
  const sharedRoot = join(root, 'selected-home', '.agents'), serviceBinding = 'https://service.example.test/tenant-one'
  const owner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' }
  const instances = [{ owner, name: 'iCode', installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
  const expectedAuthority = { subject: 'alice', serviceBinding }
  let rootAvailable = true, oldAdapter = false, oldResource = false, changedRoot = false, subjectMismatch = false, wrongProofRoot = false, starts = 0
  const calls: string[] = [], requested: any[] = [], plans: any[] = []
  const call = async (component: string, input: any): Promise<unknown> => {
    if (component === 'team-collaboration' && input.action === 'work.authorize') return expectedAuthority
    if (component === 'project-management') {
      if (input.action === 'launch.authority') return { contractVersion: 1, subject: 'alice' }
      if (input.action === 'launch.project') return { contractVersion: 1, subject: 'alice', project: { projectId: 'project' }, permissions: { read: true } }
      return { contractVersion: 1, subject: 'alice', valid: true, root, bindingState: 'unchanged', binding: { bindingId: 'binding', revision: 1, root } }
    }
    if (component === 'agent-resources' && input.action === 'skill.prepare') {
      requested.push(input); calls.push('prepare:' + input.resourceId)
      return { contractVersion: oldResource ? 1 : 2, subject: subjectMismatch ? 'other-account' : 'alice', resourceId: input.resourceId, version: input.version, packageSha256: input.sha256,
        name: input.resourceId, sourceDirectory: join(root, 'work-skills', input.resourceId), contentSha256: 'b'.repeat(64), files: [{ path: 'SKILL.md', sha256: 'b'.repeat(64), executable: false }],
        sharedVerification: { status: input.resourceId === 'missing' ? 'missing' : 'matched', message: 'Shared Skill is missing', syncable: input.resourceId === 'missing' },
        ...(input.resourceId === 'missing' ? {} : { application: { instanceId: owner.instanceId, configRoot: '/icode-config', sharedRoot: wrongProofRoot ? join(root, 'wrong') : sharedRoot, directory: join(sharedRoot, 'skills', input.resourceId), installationDigest: 'c'.repeat(64) } }) }
    }
    if (input.action === 'adapter.describe') return { id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
    const command = input.command
    if (command.action === 'work.capabilities') {
      calls.push('capabilities'); requested.push(command)
      return { status: 'supported', ...(!oldAdapter && command.sharedSkills ? { sharedSkills: rootAvailable ? { status: 'available', root: sharedRoot } : { status: 'unavailable', reason: 'Selected shared root is unavailable' } } : {}) }
    }
    if (command.action === 'work.skill-plan') { calls.push('plan:' + command.skill.resourceId); return { status: 'planned', plan: { existing: true, target: command.skill.application.directory, digest: command.skill.application.installationDigest } } }
    if (command.action === 'work.preflight') {
      plans.push(command.plan)
      return changedRoot && command.plan.sharedSkillRoot ? { status: 'configuration-unavailable', code: 'configuration-unavailable', error: 'Shared root changed' } : { status: 'ready', requestSha256: 'd'.repeat(64) }
    }
    if (command.action === 'work.start') { starts++; return { status: 'requested' } }
    throw new Error('Unexpected shared work dependency: ' + component + '/' + (command?.action ?? input.action))
  }
  try {
    await ctx.plugin(plugin, { extensions: testAgentExtensions(), dataDir: join(root, 'execution'), businessUrl: serviceBinding, resources: { skills: async () => [] }, dispatch: { call } })
    const service = ctx.get('agent-execution') as any
    const invoke = (command: Record<string, unknown>) => service.call({ action: 'work.dispatch', businessComponentId: 'team-collaboration', command: { ...command, expectedAuthority }, instances }, call, { componentId: 'agent-management' })
    const intent = { contractVersion: 1, requestId: 'shared-work', projectId: 'project', business: { componentId: 'team-collaboration', purpose: 'Review', objects: [{ type: 'node', id: 'node' }] }, directory: { bindingId: 'binding', expectedRevision: 1 }, owner, configuration: {}, mode: { kind: 'new' } }
    const skill = (resourceId: string, required = true) => ({ source: 'shared', resourceId, name: resourceId, required, version: '1', sha256: 'a'.repeat(64), requestedBy: { componentId: 'team-collaboration', kind: 'node', id: 'node', revision: { kind: 'object-revision', value: 1 } } })
    const prepare = (requestId: string, skills: unknown[]) => invoke({ action: 'work.prepare', intent: { ...intent, requestId }, context: { summary: 'Review node', sources: [], basis: [], guidance: [], reads: [], returns: [], skills } })
    const ready = await prepare('shared-work', [skill('first'), skill('second')])
    artifactAssert.equal(ready.preparation, 'verification-required')
    artifactAssert.deepEqual(ready.skills.map((item: any) => [item.acquisition, item.discovery, item.reading]), [['obtained', 'unverified', 'unverified'], ['obtained', 'unverified', 'unverified']])
    artifactAssert.deepEqual(calls, ['capabilities', 'prepare:first', 'plan:first', 'prepare:second', 'plan:second'])
    artifactAssert.deepEqual(requested[0], { action: 'work.capabilities', sharedSkills: true })
    artifactAssert.ok(requested.slice(1).every(request => request.contractVersion === 2 && request.target.agentsRoot === sharedRoot))
    artifactAssert.equal(plans.at(-1).sharedSkillRoot, sharedRoot)
    changedRoot = true
    const blockedStart = await invoke({ action: 'work.start', requestId: 'shared-work' })
    artifactAssert.equal(blockedStart.preparation, 'blocked')
    artifactAssert.match(blockedStart.diagnostics.at(-1).message, /root changed/)
    artifactAssert.equal(starts, 0)
    changedRoot = false
    calls.length = 0
    artifactAssert.equal((await prepare('required-missing', [skill('missing'), skill('second')])).preparation, 'blocked')
    artifactAssert.deepEqual(calls, ['capabilities', 'prepare:missing'])
    calls.length = 0
    const optional = await prepare('optional-missing', [skill('missing', false), skill('second', false)])
    artifactAssert.equal(optional.preparation, 'ready')
    artifactAssert.deepEqual(calls, ['capabilities', 'prepare:missing', 'prepare:second', 'plan:second'])
    artifactAssert.equal(optional.skills[0].discovery, 'unavailable')
    artifactAssert.equal(optional.skills[1].reading, 'unverified')
    rootAvailable = false
    artifactAssert.equal((await prepare('root-required', [skill('first')])).preparation, 'blocked')
    artifactAssert.equal((await prepare('root-optional', [skill('first', false)])).preparation, 'ready')
    artifactAssert.equal(plans.at(-1).sharedSkillRoot, undefined)
    artifactAssert.equal((await prepare('no-skills', [])).preparation, 'ready')
    artifactAssert.deepEqual(requested.at(-1), { action: 'work.capabilities' })
    rootAvailable = true; oldAdapter = true
    artifactAssert.match((await prepare('old-adapter', [skill('first')])).diagnostics.at(-1).message, /upgrade the adapter/)
    oldAdapter = false; oldResource = true
    artifactAssert.match((await prepare('old-resource', [skill('first')])).diagnostics.at(-1).message, /incompatible/)
    oldResource = false; subjectMismatch = true
    artifactAssert.match((await prepare('wrong-subject', [skill('first')])).diagnostics.at(-1).message, /origin mismatch/)
    subjectMismatch = false; wrongProofRoot = true
    artifactAssert.match((await prepare('wrong-root', [skill('first')])).diagnostics.at(-1).message, /proof root/)
  } finally { await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

for (const sharedAuthoring of [false, true]) {
caseTest(sharedAuthoring ? 'shared authoring delivers fixed WorkContext through its native reader and preserves the formal locator' : 'project preparation opens only its saved native session and never repeats uncertain sends', { category: 'unit', reason: 'Exercises the packaged coordinator with controlled adapter outcomes, authority changes and durable local request receipts.' }, async () => {
  const { root: temporaryRoot, plugin } = await fixture(), root = await realpath(temporaryRoot), ctx = new Context(), records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'scoped-preparation', nodeId: 'fixture', emit: record => { records.push(record) } }); telemetry.provide(ctx)
  const componentId = sharedAuthoring ? 'collaboration-workflow' : 'team-collaboration', guide = sharedAuthoring ? 'teams-configuration' : 'teams-collaboration'
  const serviceBinding = 'https://service.example.test/tenant-one', owner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' }
  const official = { componentId: 'skill-' + guide, version: '1.0.0-dev.client-build', name: guide, sha256: 'e'.repeat(64), contentSha256: 'f'.repeat(64) }
  const source = { componentId: official.componentId, version: official.version, name: official.name, sha256: official.sha256, directory: '/resource/source' }
  const pin = { ...official, directory: '/icode-config/skills/' + guide, files: [{ path: 'SKILL.md', sha256: official.contentSha256, executable: false }] }
  let installed = true, invalidIdentity = false, preflightBlocked = false
  const resources = { skills: async () => installed ? [{ artifact: { componentId: official.componentId, version: official.version, name: official.name, files: pin.files }, sha256: invalidIdentity ? 'invalid-digest' : official.sha256 }] : [] }
  const instances = [{ owner, selected: true, name: 'iCode', installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectLaunchInput } = await import('../../../foundation/project-management/src/shared/validation.js')
  const { mkdir, readdir, readFile } = await import('node:fs/promises'), { execFile } = await import('node:child_process'), { promisify } = await import('node:util')
  const project = { projectId: 'project', teamId: 'team', revision: 1, name: 'multi-repository', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [{ repositoryId: 'source', remoteUrl: 'https://github.com/example/source', identity: 'github.com/example/source' }], resources: [], createdAt: '', updatedAt: '' }
  const store = bindingStore(join(root, 'project-state'), serviceBinding, 'alice'), plain = join(root, 'ordinary')
  await mkdir(plain); await mkdir(join(root, 'documents'))
  for (const child of ['frontend', 'backend']) await promisify(execFile)('git', ['init', join(root, child)])
  await store.call({ action: 'binding.set', projectId: 'project', bindingId: 'binding', operationId: 'initial', expectedRevision: 0, expectedSelectionRevision: 0, root }, project)
  let preflightCwd = '', currentSubject = 'alice', currentBusinessService = serviceBinding
  let workReader: {url:string;token:string} | undefined
  let revoked = false, behavior: 'normal' | 'revoke' | 'unknown-send' = 'normal', creates = 0, sends = 0, opens = 0, reviews = 0, aborts = 0, stage = ''
  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'agent-resources' && input.action === 'builtin.obtain') return [source]
    if (component === 'project-management') {
      if (input.action === 'launch.authority') return { contractVersion: 1, subject: currentSubject }
      if (input.action === 'launch.project') return { contractVersion: 1, subject: 'alice', project: { projectId: 'project' }, permissions: { read: true } }
      return store.call(projectLaunchInput(input) as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
    }
    if (component === componentId && input.action === 'work.authorize') { if (revoked) throw new Error('business permission revoked'); return { subject: currentSubject, serviceBinding: currentBusinessService } }
    if (component === 'hook-management' && input.action === 'hooks.list') return { registrations: [], revision: 'a'.repeat(64) }
    if (input.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: component, actions: [] }
    const action = input.command?.action
    if (action === 'work.capabilities') return { status: 'supported' }
    if (action === 'work.builtin.install') return [pin]
    if (action === 'work.preflight') { if (preflightBlocked) return { status: 'blocked', error: 'controlled preflight failure' }; preflightCwd = input.command.plan.cwd; return { status: 'ready', requestSha256: 'd'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, ...(input.command.plan.builtinSkills?.length ? { builtinSkills: [{ ...official, discovery: 'verified', reading: 'unverified' }] } : {}) } }
    if (action === 'work.bootstrap.create') { workReader = input.command.reader; creates++; artifactAssert.equal(input.command.preparation.guidance.contentSha256, official.contentSha256); stage = 'created'; if (behavior === 'revoke') revoked = true; return { stage, sessionId: 'native-one' } }
    if (action === 'work.bootstrap.send') {
      sends++; artifactAssert.match(input.command.prompt, /Project scope/); artifactAssert.doesNotMatch(input.command.prompt, /project-one|sha256|readCurrentContextArgv|componentId/)
      if (!workReader) throw new Error('Fixed work reader was not attached')
      const response = await fetch(workReader.url, {method:'POST',headers:{authorization:`Bearer ${workReader.token}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'read_fixed_context',arguments:{operation:'bind'}}})})
      const transport = await response.json() as any, delivered = JSON.parse(transport.result.content[0].text), runtime = JSON.parse(delivered.preparationContext)
      artifactAssert.equal(runtime.context.details, 'Private exact runtime basis'); artifactAssert.equal(runtime.business.objects[0].id, 'work'); artifactAssert.equal(delivered.reading, 'unverified')
      artifactAssert.equal(runtime.readCurrentContextArgv[0], '/fixture/teams')
      artifactAssert.equal(runtime.readCurrentContextArgv.filter((value: string) => value === '--json').length, 1)
      artifactAssert.equal(runtime.invocation.componentId, componentId); artifactAssert.equal(runtime.invocation.scope.projectId, 'project')
      artifactAssert.equal(JSON.parse(runtime.readCurrentContextArgv.at(-1)).componentId, componentId)
      if (sharedAuthoring) { artifactAssert.equal(runtime.context.reads[0].commandId, 'shared-authoring-read'); artifactAssert.equal(runtime.context.returns[0].commandId, 'shared-draft-save') }
      if (behavior === 'unknown-send') { stage = 'send-unknown'; throw new Error('send response lost') }; stage = 'prepared'; return { stage, sessionId: 'native-one' } }
    if (action === 'work.bootstrap.open') { opens++; artifactAssert.equal(input.command.invocation.ICODE_TEAMS_CLI, '/fixture/teams'); const invocation = JSON.parse(input.command.invocation.ICODE_TEAMS_INVOCATION_CONTEXT); artifactAssert.equal(invocation.componentId, componentId); artifactAssert.equal(invocation.scope.projectId, 'project'); artifactAssert.deepEqual(invocation.locator, JSON.parse(input.command.invocation.ICODE_TEAMS_WORK_CONTEXT)); stage = 'opened'; return { stage, sessionId: 'native-one' } }
    if (action === 'work.bootstrap.inspect') return { stage, sessionId: 'native-one' }
    if (action === 'work.bootstrap.review') { reviews++; return { stage, sessionId: 'native-one', review: 'opened' } }
    if (action === 'work.bootstrap.abort') { aborts++; return { status: 'released' } }
    if (action === 'work.recovery') return { status: 'available', sessionId: input.command.plan.sessionId, checkedAt: new Date().toISOString() }
    if (action === 'work.start') return { status: 'requested', terminalStatus: 'already-open', message: 'Existing session is open' }
    throw new Error(`Unexpected peer action ${String(action)}`)
  }
  try {
    await ctx.plugin(plugin, { extensions: testAgentExtensions(), dataDir: join(root, 'execution'), businessUrl: serviceBinding, resources, device: { nodeId: 'fixture-device', bind: async () => ({}) }, launcher: { root, profile: 'test', commandPath: '/fixture/teams', invocation: { command: process.execPath, args: [] } }, dispatch: { call } })
    const api = ctx.get('agent-execution') as any, expectedAuthority = { subject: 'alice', serviceBinding }
    const invoke = (command: Record<string, unknown>) => api.call({ action: 'work.dispatch', businessComponentId: componentId, command: { ...command, expectedAuthority }, instances }, call, { componentId: 'agent-management' })
    const intent = { contractVersion: 1, requestId: 'project-one', projectId: 'project', business: { componentId, purpose: sharedAuthoring ? 'shared-workflow-authoring' : 'project-stage', objects: [{ type: 'project-work', id: 'work' }] }, owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: { role: 'Prep', model: 'model' }, mode: { kind: 'new' } }
    const context = { summary: sharedAuthoring ? 'Project scope; 编写、校验并保存共享模板草稿。' : 'Project scope; no task or node.', details: 'Private exact runtime basis', sources: [], basis: [], guidance: [{ componentId: official.componentId, kind: 'business-guidance', id: guide }], reads: sharedAuthoring ? [{ componentId, commandId: 'shared-authoring-read', values: { project: 'project', team: 'team', request: 'shared-authoring-request' } }] : [], returns: sharedAuthoring ? [{ componentId, commandId: 'shared-draft-save', values: { project: 'project', team: 'team', request: 'shared-authoring-request' } }] : [], skills: [] }
    installed = false
    const missing = await invoke({ action: 'work.prepare', intent: { ...intent, requestId: 'missing-official' }, context })
    artifactAssert.equal(missing.preparation, 'blocked')
    artifactAssert.match(missing.diagnostics.at(-1).message, /缺少所需的官方指导 Skill/)
    installed = true
    artifactAssert.equal((await invoke({ action: 'work.prepare', intent: { ...intent, requestId: 'missing-official' }, context })).preparation, 'ready')
    invalidIdentity = true
    const corrupt = await invoke({ action: 'work.prepare', intent: { ...intent, requestId: 'invalid-official' }, context })
    artifactAssert.equal(corrupt.preparation, 'blocked')
    artifactAssert.match(corrupt.diagnostics.at(-1).message, /identity is invalid/)
    invalidIdentity = false; preflightBlocked = true
    const retryIntent = { ...intent, requestId: 'frozen-blocked' }
    artifactAssert.equal((await invoke({ action: 'work.prepare', intent: retryIntent, context })).preparation, 'blocked')
    const originalVersion = official.version
    official.version = '1.0.0-dev.changed-client-build'; preflightBlocked = false
    const changed = await invoke({ action: 'work.prepare', intent: retryIntent, context })
    artifactAssert.equal(changed.preparation, 'blocked')
    artifactAssert.match(changed.diagnostics.at(-1).message, /selection changed after the request was prepared/)
    official.version = originalVersion
    artifactAssert.equal((await invoke({ action: 'work.prepare', intent: retryIntent, context })).preparation, 'ready')
    artifactAssert.deepEqual([creates, sends, opens], [0, 0, 0])
    artifactAssert.equal((await invoke({ action: 'work.prepare', intent, context })).preparation, 'ready')
    artifactAssert.equal(preflightCwd, root, 'the actual terminal plan uses the multi-repository parent')
    const [partition] = await readdir(join(root, 'execution', 'work-launches'))
    const receiptFile = join(root, 'execution', 'work-launches', partition!, createHash('sha256').update(intent.requestId).digest('hex') + '.json')
    const historical = JSON.parse(await readFile(receiptFile, 'utf8'))
    historical.receipt.intent.directory.repositoryId = 'source'
    historical.receipt.directory.repositoryIdentity = project.repositories[0].identity
    const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
    const legacy = structuredClone(historical)
    legacy.receipt.launch = 'unknown'
    legacy.receipt.context.guidance[0].revision = { kind: 'published-version', value: official.version }
    legacy.receipt.context.guidance[0].sha256 = official.contentSha256
    legacy.receipt.requestSha256 = createHash('sha256').update(canonical({ intent: legacy.receipt.intent, context: legacy.receipt.context })).digest('hex')
    const legacyBytes = JSON.stringify(legacy)
    await writeFile(receiptFile, legacyBytes)
    const pending = await invoke({ action: 'work.get', requestId: intent.requestId })
    artifactAssert.equal(pending.launch, 'unknown')
    artifactAssert.deepEqual(pending.context.guidance, legacy.receipt.context.guidance)
    await artifactAssert.rejects(invoke({ action: 'work.prepare', intent, context: legacy.receipt.context }), /Invalid work fields/)
    artifactAssert.equal(await readFile(receiptFile, 'utf8'), legacyBytes)
    artifactAssert.deepEqual([creates, sends, opens], [0, 0, 0])
    historical.receipt.requestSha256 = createHash('sha256').update(canonical({ intent: historical.receipt.intent, context: historical.receipt.context })).digest('hex')
    await writeFile(receiptFile, JSON.stringify(historical))
    const started = await invoke({ action: 'work.start', requestId: intent.requestId })
    artifactAssert.equal(started.requestSha256, historical.receipt.requestSha256, 'native preparation preserves the legacy request digest across migration'); artifactAssert.equal('repositoryId' in started.intent.directory, false); artifactAssert.equal(started.launch, 'confirmed'); artifactAssert.equal(started.native.sessionId, 'native-one'); artifactAssert.deepEqual([creates, sends, opens], [1, 1, 1])
    await invoke({ action: 'work.association', requestId: intent.requestId, association: { status: 'saved', id: 'work' } })
    artifactAssert.ok(started.successfulAt)
    const release = await acquireFileLock(receiptFile + '.lock')
    try {
      const receipts = await Promise.all([1, 2].map(() => invoke({ action: 'work.get', requestId: intent.requestId })))
      artifactAssert.deepEqual(receipts.map(receipt => receipt.successfulAt), [started.successfulAt, started.successfulAt])
      currentSubject = 'other-user'
      await artifactAssert.rejects(invoke({ action: 'work.get', requestId: intent.requestId }), /authorization changed/)
      currentSubject = 'alice'
      await artifactAssert.rejects(invoke({ action: 'work.reconcile', requestId: intent.requestId }), /lock failed/)
    } finally { await release() }
    if (!sharedAuthoring) {
    const history = await api.call({ action: 'work.history', businessComponentId: 'team-collaboration', projectId: 'project', expectedAuthority }, call, { componentId: 'agent-management' })
    const completed = history.find((receipt: any) => receipt.requestId === intent.requestId)
    artifactAssert.equal(completed.successfulAt, started.successfulAt); artifactAssert.equal(completed.native.sessionId, 'native-one')
    await artifactAssert.rejects(api.call({ action: 'work.history', businessComponentId: 'team-collaboration', projectId: 'project', expectedAuthority: { ...expectedAuthority, subject: 'another-user' } }, call, { componentId: 'agent-management' }), /authority changed/)
    await artifactAssert.rejects(api.call({ action: 'work.history', businessComponentId: 'team-collaboration', projectId: 'project', expectedAuthority: { ...expectedAuthority, serviceBinding: 'https://another-service.test/' } }, call, { componentId: 'agent-management' }), /authority changed/)
    }
    const { checkedPluginCliResult } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
    const located = checkedPluginCliResult(await api.call({ action: 'work.context', values: { input: JSON.stringify({ requestId: intent.requestId, componentId }) } }, call)) as { status: 'ok'; value: any }
    artifactAssert.equal(located.status, 'ok')
    artifactAssert.equal(located.value.launch.componentId, componentId); artifactAssert.equal(located.value.launch.requestId, intent.requestId)
    artifactAssert.equal(located.value.context.details, context.details); artifactAssert.equal(located.value.projectId, intent.projectId)
    artifactAssert.deepEqual(located.value.context.reads, context.reads); artifactAssert.deepEqual(located.value.context.returns, context.returns)
    currentSubject = 'other-user'
    const notFound = checkedPluginCliResult(await api.call({ action: 'work.context', values: { input: JSON.stringify({ requestId: intent.requestId, componentId }) } }, call))
    artifactAssert.equal(notFound.status, 'rejected'); artifactAssert.equal(notFound.status === 'rejected' && notFound.error.code, 'not-found'); artifactAssert.match(notFound.status === 'rejected' ? notFound.error.message : '', /not found/)
    currentSubject = 'alice'
    currentBusinessService = 'https://different-service.test/'
    const authorityDenied = checkedPluginCliResult(await api.call({ action: 'work.context', values: { input: JSON.stringify({ requestId: intent.requestId, componentId }) } }, call))
    artifactAssert.equal(authorityDenied.status, 'rejected'); artifactAssert.equal(authorityDenied.status === 'rejected' && authorityDenied.error.code, 'permission-denied'); artifactAssert.match(authorityDenied.status === 'rejected' ? authorityDenied.error.message : '', /authority changed/)
    currentBusinessService = serviceBinding
    const badJson = checkedPluginCliResult(await api.call({ action: 'work.context', values: { input: '{invalid' } }, call))
    artifactAssert.equal(badJson.status, 'rejected'); artifactAssert.equal(badJson.status === 'rejected' && badJson.error.code, 'invalid-input')
    const badEnvelope = checkedPluginCliResult(await api.call({ action: 'work.context', values: { input: JSON.stringify({ requestId: intent.requestId }) } }, call))
    artifactAssert.equal(badEnvelope.status, 'rejected'); artifactAssert.equal(badEnvelope.status === 'rejected' && badEnvelope.error.code, 'invalid-input')
    const preStart = { ...intent, requestId: 'pre-start-failure' }; await invoke({ action: 'work.prepare', intent: preStart, context })
    revoked = true
    await artifactAssert.rejects(invoke({ action: 'work.start', requestId: preStart.requestId }), /permission revoked/)
    revoked = false
    const preStartReceipt = join(root, 'execution', 'work-launches', partition!, createHash('sha256').update(preStart.requestId).digest('hex') + '.json')
    const releasePreStart = await acquireFileLock(preStartReceipt + '.lock')
    try {
      await artifactAssert.rejects(invoke({ action: 'work.get', requestId: preStart.requestId }), /lock failed/)
    } finally { await releasePreStart() }
    const failedPreflight = await invoke({ action: 'work.get', requestId: preStart.requestId })
    artifactAssert.equal(failedPreflight.launch, 'not-started'); artifactAssert.equal(failedPreflight.native, undefined); artifactAssert.equal(failedPreflight.successfulAt, undefined)
    artifactAssert.match(failedPreflight.diagnostics.at(-1).message, /启动前检查失败.*permission revoked/)
    const abandoned = await invoke({ action: 'work.abandon', requestId: preStart.requestId })
    artifactAssert.equal(abandoned.launch, 'failed'); artifactAssert.match(abandoned.diagnostics.at(-1).message, /结束尚未启动/)
    artifactAssert.equal((await invoke({ action: 'work.abandon', requestId: preStart.requestId })).updatedAt, abandoned.updatedAt)
    artifactAssert.equal((await invoke({ action: 'work.start', requestId: preStart.requestId })).launch, 'failed')
    artifactAssert.equal((await invoke({ action: 'work.reconcile', requestId: preStart.requestId })).launch, 'failed')
    await artifactAssert.rejects(invoke({ action: 'work.abandon', requestId: intent.requestId }), /可能已启动/)
    artifactAssert.deepEqual([creates, sends, opens], [1, 1, 1])
    artifactAssert.equal(started.directory.root, root); artifactAssert.equal(started.native.cwd, root)
    await store.call({ action: 'binding.set', projectId: 'project', bindingId: 'binding', operationId: 'change-root', expectedRevision: 1, root: plain }, project)
    const continued = { ...intent, requestId: 'continue', mode: { kind: 'continue', receiptId: intent.requestId, associationId: 'work' } }
    artifactAssert.equal((await invoke({ action: 'work.prepare', intent: continued, context })).preparation, 'ready')
    const returned = await invoke({ action: 'work.start', requestId: continued.requestId })
    artifactAssert.equal(returned.launch, 'confirmed'); artifactAssert.equal(returned.native.sessionId, 'native-one'); artifactAssert.equal(returned.handoff.message, 'Existing session is open')
    artifactAssert.equal(sends, 1, 'continuation never injects a new initial prompt')
    artifactAssert.equal(returned.directory.root, root); artifactAssert.equal(returned.native.cwd, root, 'continuation retains its original cwd after the project root changes')
    const nextIntent = { ...intent, directory: { bindingId: 'binding', expectedRevision: 2 } }
    const ordinary = await invoke({ action: 'work.prepare', intent: { ...nextIntent, requestId: 'ordinary-root' }, context })
    artifactAssert.equal(ordinary.preparation, 'ready'); artifactAssert.equal(ordinary.directory.root, plain); artifactAssert.equal(preflightCwd, plain)
    behavior = 'revoke'; const denied = { ...nextIntent, requestId: 'revoked' }; await invoke({ action: 'work.prepare', intent: denied, context }); const deniedResult = await invoke({ action: 'work.start', requestId: denied.requestId }); artifactAssert.equal(deniedResult.launch, 'unknown'); artifactAssert.equal(aborts, 1); artifactAssert.equal(sends, 1)
    revoked = false; behavior = 'unknown-send'; const unknown = { ...nextIntent, requestId: 'unknown' }; await invoke({ action: 'work.prepare', intent: unknown, context }); await invoke({ action: 'work.start', requestId: unknown.requestId }); const observed = await invoke({ action: 'work.reconcile', requestId: unknown.requestId }); artifactAssert.equal(observed.nativePreparation.stage, 'send-unknown'); artifactAssert.equal(sends, 2); artifactAssert.equal(opens, 1)
    revoked = true; const deniedReview = await invoke({ action: 'work.reconcile', requestId: unknown.requestId, review: true }); artifactAssert.equal(reviews, 0); artifactAssert.equal(deniedReview.launch, 'unknown'); artifactAssert.match(deniedReview.diagnostics.at(-1).message, /permission revoked/)
    revoked = false; const reviewed = await invoke({ action: 'work.reconcile', requestId: unknown.requestId, review: true }); artifactAssert.equal(reviewed.nativeReview.status, 'opened'); artifactAssert.equal(reviewed.launch, 'unknown'); artifactAssert.equal(reviewed.native.sessionId, 'native-one'); artifactAssert.equal(reviews, 1); artifactAssert.equal(sends, 2); artifactAssert.equal(opens, 1)
  } finally { await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
}

for (const scenario of ['continuation', 'initial', 'initial-inline', 'personal', 'workflow']) {
const workflow = scenario === 'workflow'
const continuation = scenario === 'continuation' || scenario === 'personal', personal = scenario === 'personal', inlineAcknowledgement = scenario === 'initial-inline' || workflow
flowTest(workflow ? 'workflow preparation reads and acknowledges every pinned overview page before its one permitted presentation' : personal ? 'personal context uses current share permission and exact local directory and selected instance without a project' : continuation ? 'context CLI binds one native session and acknowledges all fixed task and session material before confirmation' : inlineAcknowledgement ? 'short native preparation requires delivered-page acknowledgement before handing off the same session' : 'new task context starts once and requires its fixed task requirements to be read before confirmation', { category: 'business' }, async flow => {
  const { root: fixtureRoot, plugin } = await fixture(), root = await realpath(fixtureRoot), records: TelemetryRecord[] = [], ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'context-cli', nodeId: 'recipient-device', emit: record => { records.push(record) } }); telemetry.provide(ctx)
  const serviceBinding = 'https://service.example.test/tenant-one', subject = 'recipient', bytes = Buffer.from(JSON.stringify({ text: '共享上下文🙂'.repeat(12000) }))
  const emoji = bytes.indexOf(Buffer.from('🙂')), cuts = [0, 9, emoji + 2, 32767, bytes.length]
  const fragments = cuts.slice(0, -1).map((start, index) => bytes.subarray(start, cuts[index + 1]))
  let starts = 0, released = 0, nativeChecks = 0
  let packageReader: {url:string;token:string} | undefined
  const owner = { adapterId: 'chrys', instanceId: personal ? '/isolated/' + 'instance'.repeat(80) : 'icode-instance', environment: 'local' }
  const businessComponentId = workflow ? 'collaboration-workflow' : personal ? 'session-management' : 'team-collaboration'
  const overview = Buffer.from(JSON.stringify({kind:'workflow-overview-v1',nodes:Array.from({length:120},(_,i)=>({id:`node${i}`,title:'实际步骤'.repeat(400),join:'all'})),edges:Array.from({length:119},(_,i)=>({id:`edge${i}`,from:`node${i}`,to:`node${i+1}`,kind:'dependency',label:'完成后继续'}))})), overviewHash=createHash('sha256').update(overview).digest('hex'); let overviewChunks=0, overviewText=''
  const { packBuiltinSkill } = await import('../../../../engineering/release/build/builtin-skills.js')
  const { obtainBuiltinSkill, obtainFrozenBuiltinSkill } = await import('../../../domain/agent-resources/src/client/builtin-skills.js')
  const artifact = await packBuiltinSkill(process.cwd(), workflow ? 'teams-configuration' : 'teams-collaboration', '1.0.0')
  const official = { componentId: artifact.componentId, version: artifact.version, name: artifact.name, sha256: createHash('sha256').update(JSON.stringify(artifact)).digest('hex'), contentSha256: artifact.files.find(file => file.path === 'SKILL.md')!.sha256 }
  const pin = { ...official, directory: '/icode-config/skills/' + artifact.name, files: artifact.files.map(({content: _, ...file}) => file) }
  const resources = { skills: async (consumerId: string) => consumerId === businessComponentId ? [{ artifact, sha256: official.sha256 }] : [] }
  const identity = { contractVersion: 1, subject, serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  const instances = [{ owner, selected: true, name: 'iCode', installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectLaunchInput } = await import('../../../foundation/project-management/src/shared/validation.js')
  const { mkdir, readdir, readFile } = await import('node:fs/promises')
  const store = bindingStore(join(root, 'project-state'), serviceBinding, subject)
  const project = { projectId: 'project', teamId: 'team', revision: 1, name: 'ordinary', description: '', businessOwnerId: subject, visibility: 'team' as const, repositories: [{ repositoryId: 'source', remoteUrl: 'https://github.com/example/source', identity: 'github.com/example/source' }], resources: [], createdAt: '', updatedAt: '' }
  if (!personal && !workflow) await store.call({ action: 'binding.set', projectId: 'project', bindingId: 'binding', operationId: 'initial-root', expectedRevision: 0, root }, project)
  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'agent-resources' && input.action === 'builtin.obtain') {
      if (personal) return []
      const cache = join(root, 'cold-resource-cache')
      return input.expected ? Promise.all(input.expected.map((basis: any) => obtainFrozenBuiltinSkill(cache, basis))) : [await obtainBuiltinSkill(cache, { artifact, sha256: official.sha256 })]
    }
    if (personal && component === 'project-management') throw new Error('Personal context must not require a project')
    if (personal && component === 'session-management') {
      if (input.action === 'context.authorize' && input.sessionShareId === 'personal-share') return { subject, serviceBinding }
      if (input.action === 'context.directory.resolve' && JSON.stringify(input.expectedIdentity) === JSON.stringify(identity) && input.bindingId === 'binding' && input.expectedRevision === 1) return { contractVersion: 1, subject, valid: true, root, binding: { bindingId: 'binding', revision: 1 } }
      throw new Error('Unexpected personal private dispatch')
    }
    if(workflow && component === 'collaboration-workflow') {
      if(input.action==='context.authorize' && input.businessContextId==='configuration-one')return {subject,serviceBinding}
      if(input.action==='context.directory.resolve' && input.businessContextId==='configuration-one')return {contractVersion:1,subject,valid:true,root,binding:{bindingId:'configuration-one',revision:1}}
      if(input.action==='context.material.read') {
        if(input.businessContextId!=='configuration-one'||input.requestId!=='continuation-one'||input.materialId!=='workflow-overview'||JSON.stringify(input.expectedIdentity)!==JSON.stringify(identity))throw new Error('Wrong workflow material binding')
        overviewChunks++; const nextOffset=Math.min(overview.length,input.offset+input.limit)
        return {sha256:overviewHash,bytes:overview.length,offset:input.offset,nextOffset,content:overview.subarray(input.offset,nextOffset).toString('base64')}
      }
      throw new Error('Unexpected workflow material operation')
    }
    if (component === 'project-management') return store.call(projectLaunchInput(input) as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
    if (component === 'team-collaboration' && input.action === 'context.authorize') return { subject, serviceBinding }
    if (component === 'account-access') {
      if (input.action === 'request-identity') return identity
      if (JSON.stringify(input.expectedIdentity) !== JSON.stringify(identity)) throw new Error('Missing pinned account identity')
      if (input.action === 'content.download' && input.componentId !== (personal ? 'data-platform-server' : 'team-collaboration-server')) throw new Error('Wrong pinned content owner')
      if (input.action === 'content.download') { const fragment = fragments[input.reference.chunk]; await writeFile(join(root, 'private-download'), fragment); return { downloadId: 'download', path: join(root, 'private-download'), sizeBytes: fragment.length, sha256: createHash('sha256').update(fragment).digest('hex') } }
      if (input.action === 'content.release') { released++; await rm(join(root, 'private-download')); return { released: true } }
    }
    if (input.action === 'adapter.describe') return { id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
    if (input.command?.action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', ...(!personal ? { nativePreparation: true } : {}) }
    if (input.command?.action === 'context.start') { starts++; return { status: 'requested' } }
    if (['work.builtin.install', 'work.builtin.inspect'].includes(input.command?.action)) return [pin]
    if (input.command?.action === 'work.preflight') return { status: 'ready', requestSha256: 'a'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, ...(input.command.plan.builtinSkills?.length ? { builtinSkills: [{ ...official, discovery: 'verified', reading: 'unverified' }] } : {}) }
    if (input.command?.action === 'work.bootstrap.create') { packageReader = input.command.reader; starts++; return { stage: 'created', sessionId: 'recipient-native' } }
    if (input.command?.action === 'work.bootstrap.send') {
      if (!packageReader) throw new Error('Fixed package reader was not attached')
      const response = await fetch(packageReader.url, {method:'POST',headers:{authorization:`Bearer ${packageReader.token}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'read_fixed_context',arguments:{operation:'bind'}}})})
      const transport = await response.json() as any, delivered = JSON.parse(transport.result.content[0].text), runtime = JSON.parse(delivered.preparationContext)
      let page = delivered.pages?.find((item: {materialId:string}) => item.materialId === 'business-context')
      if (!page) {
        const read = await fetch(packageReader.url, {method:'POST',headers:{authorization:`Bearer ${packageReader.token}`},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'read_fixed_context',arguments:{operation:'read',materialId:'business-context'}}})})
        page = JSON.parse((await read.json() as any).result.content[0].text)
      }
      if (JSON.parse(page.text).requirement.goal !== 'Fixed task requirement' || (workflow ? runtime.invocation.scope.configurationId !== 'configuration-one' : runtime.invocation.scope.projectId !== 'project') || 'reader' in runtime || input.command.prompt.includes('manifest') || input.command.prompt.includes('recipient-native')) throw new Error('Private package context was lost or leaked into first user message')
      if(workflow) {
        if(delivered.mode!=='paged'||input.command.preparation.presentation?.kind!=='workflow-overview-v1'||input.command.preparation.presentation.readOnly!==true)throw new Error('Workflow presentation was not explicitly bound')
        const rpc=async (arguments_:Record<string,unknown>)=>{const r=await fetch(packageReader!.url,{method:'POST',headers:{authorization:`Bearer ${packageReader!.token}`},body:JSON.stringify({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'read_fixed_context',arguments:arguments_}})});return r.json() as any}
        if(!(await rpc({operation:'confirm'})).error?.message.includes('content-missing'))throw new Error('Unread workflow was confirmed')
        let text=''
        for(const material of delivered.materials) {
          let acknowledgedToken:string|undefined
          for(;;){
            const reply=await rpc({operation:'read',materialId:material.id,...(acknowledgedToken?{acknowledgedToken}:{})})
            if(reply.error)throw new Error(reply.error.message)
            const page=JSON.parse(reply.result.content[0].text)
            if(material.id==='workflow-overview')text+=page.text
            if(page.complete)break
            acknowledgedToken=page.acknowledge
          }
        }
        overviewText=text
        if(text!==overview.toString('utf8')||overviewChunks<2)throw new Error('Workflow graph was truncated or not chunked')
        const confirmed=await rpc({operation:'confirm'})
        if(confirmed.error||JSON.parse(confirmed.result.content[0].text).context!=='loaded')throw new Error('Complete workflow failed confirmation')
      } else if (inlineAcknowledgement) {
        if(delivered.mode!=='inline'||delivered.pages.length!==1)throw new Error('Short required package was not delivered in bind')
        const confirm = async (acknowledgements?:Record<string,string>) => {
          const r = await fetch(packageReader!.url,{method:'POST',headers:{authorization:`Bearer ${packageReader!.token}`},body:JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'read_fixed_context',arguments:{operation:'confirm',...(acknowledgements?{acknowledgements}:{})}}})})
          return r.json() as any
        }
        const omitted=await confirm();if(!omitted.error?.message.includes('content-missing'))throw new Error('Unread pages were silently confirmed')
        const wrong=await confirm({'business-context':'wrong-token'});if(!wrong.error?.message.includes('acknowledgement'))throw new Error('A forged acknowledgement was accepted')
        const tokens=Object.fromEntries(delivered.pages.filter((p:any)=>p.acknowledge).map((p:any)=>[p.materialId,p.acknowledge]))
        for(let retry=0;retry<2;retry++){
          const confirmed=await confirm(tokens)
          if(JSON.parse(confirmed.result.content[0].text).context!=='loaded')throw new Error('Exact acknowledgement did not confirm the required package')
        }
      }
      if (!input.command.prompt.includes('Fixed task requirement') || input.command.preparation.guidance?.contentSha256 !== official.contentSha256) throw new Error('Native prompt omitted the fixed task basis or guidance'); return { stage: 'prepared', sessionId: 'recipient-native' } }
    if (input.command?.action === 'work.bootstrap.inspect') return { stage: 'prepared', sessionId: 'recipient-native' }
    if (input.command?.action === 'work.bootstrap.open') return { stage: 'opened', sessionId: 'recipient-native' }
    if (['context.verify-session', 'context.verify-preparation-session'].includes(input.command?.action)) { nativeChecks++; return { verified: input.command.native.sessionId === 'recipient-native' && input.command.native.cwd === root } }
    throw new Error('Unexpected context peer call')
  }
  try {
    await ctx.plugin(plugin, { extensions: testAgentExtensions(), dataDir: join(root, 'execution'), businessUrl: serviceBinding, resources, device: { nodeId: 'recipient-device', bind: async () => ({}) }, launcher: { root, profile: 'test', commandPath: '/fixture/teams', invocation: { command: process.execPath, args: [] } }, dispatch: { call } })
    const api = ctx.get('agent-execution') as any, caller = { componentId: 'agent-management' }, expectedAuthority = { subject, serviceBinding }, requestId = 'continuation-one'
    const invoke = (command: unknown) => api.call({ action: 'context.dispatch', businessComponentId, command, instances }, call, caller)
    const source = { sessionId: 'recipient-native', cwd: root, owner }
    const entry = (command: Record<string, unknown>) => api.call({ action: 'context.reader.dispatch', businessComponentId, command: { componentId: businessComponentId, requestId, source, ...command }, instances }, call, caller)
    const operation = flow.operation({ name: 'agent.context.package', componentId: 'agent-execution', terminal: 'ok', read: async () => { await telemetry.flush(); return records }, operationId: () => records.findLast(r => r.name === 'operation.started' && r.attributes?.action === 'confirm')?.operationId, checkpoints: { confirmed: { event: 'agent.context.receipt', attributes: { action: 'confirm' } } } })
    await operation.checkpoint('confirmed', async (assert: Assertions) => {
      const plan: any = { ...(personal ? { sessionShareId: 'personal-share', directory: { kind: 'local', bindingId: 'binding', expectedRevision: 1 } } : { projectId: 'project', directory: { bindingId: 'binding', expectedRevision: 1 } }), owner, configuration: personal ? {} : { role: 'Prep', model: 'model' }, manifest: { contractVersion: 1, packageId: 'package', version: 'v1', ...(continuation ? { continuedFrom: { streamId: 'source-stream', sourceRevision: 2, checkpoint: 'source-checkpoint' } } : {}), inlineContext: { version: 'task-revision-4', value: { requirement: {goal:'Fixed task requirement'}, taskRevision: 4, ...(!personal ? { guidance: { componentId: official.componentId, id: official.name } } : {}) } }, materials: continuation ? fragments.map((fragment, index) => ({ id: `session-${index}`, version: 'v1', sha256: createHash('sha256').update(fragment).digest('hex'), bytes: fragment.length, mediaType: 'application/x-icode-session-json-fragment', required: true, reference: { snapshotId: 'snapshot', path: ['root', `leaf-${index}`], chunk: index } })) : [] } }
      if(workflow) {
        delete plan.projectId;plan.businessContextId='configuration-one';plan.directory={kind:'local',bindingId:'configuration-one',expectedRevision:1}
        plan.manifest.packageId=requestId
        plan.manifest.preparationPresentation={kind:'workflow-overview-v1',materialId:'workflow-overview',readOnly:true}
        plan.manifest.cliCapability={contractVersion:1,capability:'collaboration-workflow.shared-authoring',guidance:{skill:'teams-configuration',topics:['workflow-authoring']},commands:[{componentId:'collaboration-workflow',commandId:'shared-authoring-read',bindInvocation:true}]}
        plan.manifest.inlineContext.value.businessContext={target:{scene:'shared-template',templateId:'fixed-template'}}
        plan.manifest.materials=[{id:'workflow-overview',version:'v1',sha256:overviewHash,bytes:overview.length,mediaType:'application/json',required:true,reference:{kind:'configuration-workflow-overview',businessContextId:'configuration-one',requestId,templateId:'fixed-template'}}]
      }
      let prepared = await invoke({ action: 'context.prepare', requestId, expectedAuthority, plan })
      while (prepared.preparation === 'preparing') prepared = await invoke({ action: 'context.prepare', requestId, expectedAuthority, plan })
      assert.equal(prepared.preparation, 'prepared'); assert.equal(released, continuation ? fragments.length : 0)
      if (!personal && !continuation && !inlineAcknowledgement) {
        const cachedEntry = join(root, 'cold-resource-cache', 'builtin', official.sha256, 'SKILL.md')
        const originalBytes = await readFile(cachedEntry)
        await writeFile(cachedEntry, 'damaged official guidance')
        await assert.rejects(invoke({ action: 'context.prepare', requestId: 'damaged-official-context', expectedAuthority, plan }), /cached content has changed/)
        assert.equal(starts, 0)
        await writeFile(cachedEntry, originalBytes)
      }

      if (personal) {
        instances[0].selected = false
        await assert.rejects(invoke({ action: 'context.prepare', requestId, expectedAuthority, plan }), /selected iCode instance changed/)
        await assert.rejects(invoke({ action: 'context.load', requestId, expectedAuthority }), /selected iCode instance changed/)
        assert.equal(starts, 0)
        instances[0].selected = true
        await assert.rejects(invoke({ action: 'context.prepare', requestId, expectedAuthority, plan: { ...plan, projectId: 'fake-project' } }), /Invalid personal context package plan/)
      }
      if (!personal && !workflow) {
        const [partition] = await readdir(join(root, 'execution', 'context-packages'))
        const receiptFile = join(root, 'execution', 'context-packages', partition!, createHash('sha256').update(requestId).digest('hex') + '.json')
        const historical = JSON.parse(await readFile(receiptFile, 'utf8'))
        historical.plan.directory.repositoryId = 'source'
        historical.requestSha256 = createHash('sha256').update(JSON.stringify(historical.plan, (_key, value) => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)).digest('hex')
        await writeFile(receiptFile, JSON.stringify(historical))
        assert.equal((await invoke({ action: 'context.prepare', requestId, expectedAuthority, plan })).manifestSha256, prepared.manifestSha256)
        const next = join(root, 'next-project-root'); await mkdir(next)
        await store.call({ action: 'binding.set', projectId: 'project', bindingId: 'binding', operationId: 'move-root', expectedRevision: 1, root: next }, project)
        assert.equal(prepared.directory, root)
      }
      const launched = await invoke({ action: 'context.load', requestId, expectedAuthority })
      assert.equal(launched.directory, root)
      assert.equal(launched.context, inlineAcknowledgement ? 'loaded' : 'awaiting-read'); assert.equal(launched.start, inlineAcknowledgement ? 'started' : 'unknown')
      await invoke({ action: 'context.load', requestId, expectedAuthority }); assert.equal(starts, 1)
      const bound = await entry({ operation: 'bind' })
      assert.deepEqual(bound.materials.map((material: { id: string }) => material.id), workflow ? ['business-context','workflow-overview'] : continuation ? ['business-context', 'shared-native-session'] : ['business-context'])
      if (!inlineAcknowledgement) await assert.rejects(entry({ operation: 'confirm' }), /content-missing/)
      await assert.rejects(entry({ operation: 'read', materialId: 'session-block', source: { ...source, sessionId: 'other-session' } }), /not verified/)
      if (continuation) await assert.rejects(entry({ operation: 'read', materialId: 'session-0' }), /Unknown pinned context material/)
      let copied = ''
      for (const materialId of workflow ? ['business-context','workflow-overview'] : continuation ? ['business-context', 'shared-native-session'] : ['business-context']) {
        let acknowledgedToken: string | undefined
        for (;;) {
          const page = await entry({ operation: 'read', materialId, ...(acknowledgedToken ? { acknowledgedToken } : {}) })
          if (materialId === 'shared-native-session' || materialId === 'workflow-overview') copied += page.text
          if (page.complete) break
          acknowledgedToken = page.acknowledge
        }
      }
      assert.equal(copied, continuation ? bytes.toString('utf8') : '')
      assert.equal(overviewText, workflow ? overview.toString('utf8') : '')
      const confirmed = await entry({ operation: 'confirm' })
      assert.equal(confirmed.native.cwd, root); assert.equal(confirmed.context, 'loaded'); assert.equal(confirmed.start, personal || inlineAcknowledgement ? 'started' : 'unknown'); assert.equal(confirmed.loadingEvidence, 'business-cli-read-confirmation'); assert.equal(confirmed.association.status, 'not-linked'); assert.ok(nativeChecks > 3)
      if (!personal) { const handed = await invoke({ action: 'context.get', requestId, expectedAuthority }); assert.equal(handed.context, 'loaded'); assert.equal(handed.start, 'started'); assert.equal(handed.loadingEvidence, 'business-cli-read-confirmation') }
      if(workflow) { assert.deepEqual(confirmed.manifest.preparationPresentation,plan.manifest.preparationPresentation); return }
      const linked = await invoke({ action: 'context.link', requestId, expectedAuthority, associationId: 'task-continuation' })
      assert.deepEqual(linked.association, { status: 'linked', id: 'task-continuation' })
    })
  } finally { await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
}
caseTest('packaged work entry uses a read-only CLI without a Hook executable', { category: 'unit', reason: 'Installed launch metadata must expose CLI context discovery without retaining a message-intercepting Hook asset.' }, async () => {
  const { root } = await fixture()
  try {
    const { readFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const artifact = JSON.parse(await readFile(join(root, 'bundle.json'), 'utf8'))
    artifactAssert.equal(bundleFiles(artifact.manifest).includes('work-hook-handler.mjs'), false)
    artifactAssert.equal(artifact.files['work-hook-handler.mjs'], undefined)
    artifactAssert.deepEqual(artifact.manifest.cliCommands.map((item: any) => [item.action, item.effect]), [['work.context', 'read']])
  } finally { await rm(root, { recursive: true, force: true }) }
})
flowTest(
  'native coordinator binds the tool instance and emits correlated native-result evidence',
  { category: 'business' },
  async (flow) => {
    const { root, plugin } = await fixture(),
      records: TelemetryRecord[] = [],
      telemetry = setupTelemetry({
        serviceName: 'native-coordinator',
        nodeId: 'fixture',
        emit: (record) => {
          records.push(record)
        }
      }),
      ctx = new Context()
    telemetry.provide(ctx)
    try {
      await ctx.plugin(plugin, { extensions: testAgentExtensions() })
      const service = ctx.get('agent-execution') as any
      let actual: unknown
      const operation = flow.operation({
        name: 'agent.session.call',
        componentId: 'agent-execution',
        terminal: 'ok',
        read: async () => {
          await telemetry.flush()
          return records
        },
        operationId: () =>
          records.find(
            (v) =>
              v.name === 'operation.started' &&
              v.attributes?.action === 'native.create'
          )?.operationId,
        checkpoints: {
          native: {
            event: 'agent.session.native-result',
            attributes: { action: 'native.create' }
          }
        }
      })
      await operation.checkpoint('native', async (assert: Assertions) => {
        const result = await service.call(
          {
            action: 'native.call',
            owner: {
              adapterId: 'codex',
              instanceId: 'installation',
              environment: 'local'
            },
            installation: { id: 'installation' },
            command: { action: 'native.create', cwd: '/original' }
          },
          async (component: string, input: any) => {
            if (input.action === 'adapter.describe')
              return {
                id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''),
                name: component,
                uiBundleId: component,
                actions: [],
                nativeSessions: true
              }
            actual = input
            return { session: { id: 'native-id', cwd: '/original' } }
          }
        )
        assert.equal(result.session.id, 'native-id')
        assert.equal((actual as any).installation.id, 'installation')
      })
    } finally {
      await ctx.fiber.dispose()
      await telemetry.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  }
)

flowTest('CLI context and progress associate exact sessions independently of launch and page lifetime', { category: 'business' }, async flow => {
  const { join } = await import('node:path')
  const { root, plugin } = await fixture()
  const ctx = new Context(), records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'work-coordinator', nodeId: 'fixture', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  try {
    const configuration = { dataDir: join(root, 'execution'), businessUrl: 'https://service.example.test/tenant-one', resources: { skills: async () => [] }, launcher:{root,profile:'test',commandPath:'/fixture/icode-teams',invocation:{command:process.execPath,args:[]}}, dispatch: { call: (component: string, input: unknown) => call(component, input) } }
    await ctx.plugin(plugin, { ...configuration, extensions: testAgentExtensions() })
    const service = ctx.get('agent-execution') as any
    const owner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' }
    const instances = [{ owner, selected: true, name: 'iCode', installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
    const intent = { contractVersion: 1, requestId: 'work-one', projectId: 'project-one', business: { componentId: 'team-collaboration', objects: [{ type: 'node', id: 'node-one' }], purpose: 'Review' },
      directory: { bindingId: 'checkout-one', expectedRevision: 1 }, owner, configuration: {}, mode: { kind: 'new' } }
    const context = { summary: 'Review the chosen node', sources: [], basis: [], guidance: [], reads: [], returns: [], skills: [] }
    let currentSubject = 'account-one', switchAtPreflight = false, missingSession = false
    const hooks:any[]=[{ registrationId: 'old-work-hook', owner: 'agent-execution', featureId: 'work-launch' }, { registrationId: 'unrelated', owner: 'other', featureId: 'custom' }]
    let hookCalls = 0, materialReads = 0, starts = 0, manifest: any, bindingState: 'unchanged' | 'changed' = 'unchanged'
    const call = async (component: string, input: any): Promise<unknown> => {
      if (component === 'agent-resources' && input.action === 'builtin.obtain') return []
      if (component === 'hook-management') {
        hookCalls++
        if (input.action === 'hooks.list') return { registrations: hooks, revision: 'a'.repeat(64) }
        if (input.action === 'hooks.remove') { hooks.splice(hooks.findIndex(item => item.registrationId === input.registrationId), 1); return {} }
        throw new Error('Launch must not install a Hook')
      }
      if (component === 'team-collaboration' && input.action === 'work.authorize') return { subject: currentSubject, serviceBinding: 'https://service.example.test/tenant-one' }
      if (component === 'project-management') {
        if (input.action === 'launch.authority') return { contractVersion: 1, subject: currentSubject }
        if (input.action === 'launch.project') { materialReads++; return { contractVersion: 1, subject: currentSubject, project: { projectId: input.projectId }, permissions: { read: true } } }
        return { contractVersion: 1, subject: currentSubject, valid: true, bindingState, root, repositoryIdentity: 'github.com/example/repo',
          binding: { bindingId: 'checkout-one', revision: 1, root, projectId: 'project-one', repositoryId: 'primary' } }
      }
      if (input.action === 'adapter.describe') return { id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
      if (input.command.action === 'work.capabilities') return { status: 'supported' }
      if (input.command.action === 'work.recovery') return { status: missingSession ? 'missing' : 'available', sessionId: input.command.plan.sessionId, checkedAt: new Date().toISOString() }
      if (input.command.action === 'work.preflight') { manifest = input.command.plan; if (missingSession && manifest.mode === 'resume') return { status: 'session-unavailable', code: 'session-unavailable', error: 'Original session is not persisted', recovery: { status: 'missing', sessionId: manifest.sessionId, checkedAt: new Date().toISOString() } }; if (switchAtPreflight) { currentSubject = 'account-two'; switchAtPreflight = false } return { protocolVersion: 1, status: 'ready', roleId: 'code-role', modelProfileId: 'model-one', requestSha256: 'a'.repeat(64), skills: [] } }
      if (input.command.action === 'work.start') { starts++; return { status: 'requested', message: 'Terminal requested' } }
      if (input.command.action === 'work.session.resume') {
        if (missingSession) throw new Error('Exact session missing')
        starts++
        if (input.command.native?.sessionId === 'outside-teams') {
          return { status: 'manual-required', message: '无桌面终端，请手动恢复。', instructions: 'codex resume outside-teams' }
        }
        return { status: 'requested' }
      }
      throw new Error('Unexpected dependency action')
    }
    const expectedAuthority = { subject: 'account-one', serviceBinding: 'https://service.example.test/tenant-one' }
    const invoke = (command: Record<string, unknown>, authority = expectedAuthority) => service.call({ action: 'work.dispatch', businessComponentId: 'team-collaboration', command: { ...command, expectedAuthority: authority }, instances }, call, { componentId: 'agent-management' })
    const operation = flow.operation({ name: 'agent.work.launch', componentId: 'agent-execution', terminal: 'ok', read: async () => { await telemetry.flush(); return records },
      operationId: () => records.find(record => record.name === 'agent.work.receipt' && record.attributes?.preparation === 'ready' && record.attributes?.launch === 'not-started')?.operationId,
      checkpoints: { prepared: { event: 'agent.work.receipt', attributes: { preparation: 'ready', launch: 'not-started' } } } })
    await operation.checkpoint('prepared', async (assert: Assertions) => {
      await assert.rejects(service.call({ action: 'work.dispatch', businessComponentId: 'team-collaboration', command: { action: 'work.prepare', intent, context }, instances }, call), /management ownership/)
      await assert.rejects(service.call({ action: 'work.dispatch', businessComponentId: 'team-collaboration', command: { action: 'work.prepare', intent, context }, instances }, call, { componentId: 'agent-management' }), /Invalid work object/)
      await assert.rejects(invoke({ action: 'work.prepare', intent: { ...intent, actor: 'other-account' }, context }), /fields/)
      currentSubject = 'account-two'
      await assert.rejects(invoke({ action: 'work.prepare', intent: { ...intent, requestId: 'stale-material-account' }, context }), /authorization changed/)
      assert.equal(materialReads, 0)
      assert.equal(starts, 0)
      currentSubject = 'account-one'
      await assert.rejects(invoke({ action: 'work.prepare', intent: { ...intent, requestId: 'stale-material-service' }, context }, { ...expectedAuthority, serviceBinding: 'https://service.example.test/tenant-two' }), /service binding changed/)
      assert.equal(materialReads, 0)
      const { lstat } = await import('node:fs/promises')
      await assert.rejects(lstat(join(root, 'execution', 'work-launches')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
      assert.equal((await invoke({ action: 'work.prepare', intent, context })).preparation, 'ready')
      assert.equal((await invoke({action:'work.prepare',intent:{...intent,requestId:'large-context',supplement:'x'.repeat(20000)},context})).preparation,'ready')
      assert.equal(starts,0)
      switchAtPreflight = true
      await assert.rejects(invoke({ action: 'work.start', requestId: intent.requestId }), /authorization changed/)
      assert.equal(starts, 0)
      currentSubject = 'account-one'
      assert.equal((await invoke({ action: 'work.start', requestId: intent.requestId })).launch, 'unknown')
      assert.equal((await invoke({ action: 'work.start', requestId: intent.requestId })).launch, 'unknown')
      assert.equal(starts, 1)
      await assert.rejects(invoke({ action: 'work.prepare', intent, context: { ...context, summary: 'Changed' } }), /request-conflict/)
      assert.equal(hookCalls, 0, 'launch does not consult or depend on Hook management')
      const locator = JSON.parse(manifest.invocationContext)
      assert.deepEqual(locator, { requestId: 'work-one', componentId: 'team-collaboration' })
      const entry = await service.call({ action: 'work.context', values: { input: JSON.stringify({ requestId: intent.requestId, componentId: 'team-collaboration' }) } }, call)
      assert.equal(entry.value.context.summary, context.summary, 'context reads do not require a session')
      const sessionCall = (command: Record<string, unknown>, component = 'team-collaboration') => service.call({ action: 'work.session.dispatch', businessComponentId: component, command, instances }, call, { componentId: 'agent-management' })
      const source = { sessionId: 'native-one', cwd: root, owner, launch: { requestId: intent.requestId, componentId: 'team-collaboration' } }
      const report = { action: 'work.session.report', expectedAuthority, projectId: intent.projectId, business: intent.business, operationId: 'progress-one', source }
      missingSession = true
      await assert.rejects(sessionCall(report), /not persisted/)
      assert.equal((await sessionCall({ action: 'work.session.list', projectId: intent.projectId })).sessions.length, 0)
      missingSession = false
      const saved = await sessionCall(report)
      assert.equal(saved.native.sessionId, 'native-one')
      assert.equal((await sessionCall(report)).associationId, saved.associationId)
      await assert.rejects(sessionCall({ ...report, source: { ...source, sessionId: 'other-session' } }), /conflicts/)
      const external = await sessionCall({ ...report, operationId: 'external-progress', source: { sessionId: 'outside-teams', cwd: root, owner }, business: { ...intent.business, objects: [{ type: 'node', id: 'different-node' }] } })
      assert.notEqual(external.associationId, saved.associationId, 'externally started sessions can report without a launch request')
      assert.equal((await sessionCall({ action: 'work.session.list', projectId: intent.projectId })).sessions.length, 2)
      const resume = { action: 'work.session.resume', projectId: intent.projectId, associationId: saved.associationId, requestId: 'resume-one' }
      assert.equal((await sessionCall(resume)).status, 'requested')
      assert.equal((await sessionCall(resume)).status, 'requested')
      assert.equal(starts, 2, 'replaying resume cannot open another terminal')
      const manualResume = await sessionCall({ action: 'work.session.resume', projectId: intent.projectId, associationId: external.associationId, requestId: 'resume-manual-one' })
      assert.equal(manualResume.status, 'manual-required')
      assert.equal(manualResume.instructions, 'codex resume outside-teams')
      assert.equal(starts, 3)
      await assert.rejects(sessionCall({ ...resume, associationId: external.associationId }), /another session/)
      currentSubject = 'account-two'
      await assert.rejects(sessionCall({ ...report, operationId: 'other-account' }), /authority mismatch/)
      assert.equal((await sessionCall({ action: 'work.session.list', projectId: intent.projectId })).sessions.length, 0)
      await assert.rejects(sessionCall({ ...resume, requestId: 'other-account-resume' }), /not found/)
      currentSubject = 'account-one'
      await assert.rejects(sessionCall({ ...report, operationId: 'other-project', projectId: 'other-project' }), /launch scope/)
      await assert.rejects(sessionCall(report, 'requirement-intake'), /authority mismatch/)
      ;(instances[0]!.installation as any).runtimeBindingDigest = 'b'.repeat(64)
      await assert.rejects(invoke({ action: 'work.start', requestId: intent.requestId }), /Original iCode instance/)
      assert.equal(starts, 3)
      const rebound = await invoke({ action: 'work.prepare', intent: { ...intent, requestId: 'rebound-without-proof' }, context })
      assert.equal(rebound.preparation, 'blocked', 'bound runtimes require actual configuration proof')
      assert.equal(hookCalls, 0, 'context reads, reporting and resume also work without Hook management')
      await sessionCall({ action: 'work.session.cleanup', projectId: intent.projectId })
      assert.deepEqual(hooks.map(item => item.registrationId), ['unrelated'], 'explicit upgrade cleanup removes only obsolete owned launch Hooks')
    })
  } finally { await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('progress reporting preserves business success when optional native association fails', {
  category: 'unit', reason: 'Exercises the shared CLI boundary with deterministic transports: session metadata must not enter the business payload, and association failures cannot turn an acknowledged write into an unknown write.',
}, async () => {
  const { withProgressSession } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const { progressScope } = await import('../../../domain/team-collaboration/src/client/progress-scope.js')
  const identity = { contractVersion: 1, subject: 'actor', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const source = { sessionId: 'session', cwd: '/workspace', owner: { adapterId: 'chrys', instanceId: '/icode', environment: 'local' } }
  const input = { action: 'progress.add', values: { session: JSON.stringify(source), 'operation-id': 'progress-1' } }
  const command = { action: 'progress.add', projectId: 'project', taskId: 'task', nodeId: 'node', operationId: 'progress-1' }
  let writes = 0, associationCalls = 0, fail = true
  const call = async (_component: string, request: any) => {
    if (request.action === 'request-identity') return identity
    artifactAssert.equal(request.operationId, command.operationId)
    artifactAssert.deepEqual(request.source, source)
    associationCalls++
    if (fail) throw new Error('native session not persisted')
    return { associationId: 'stable-session' }
  }
  const receipt = { state: 'succeeded', operationId: 'progress-1', result: { contributionId: 'saved-progress' } }
  const execute = async (value: typeof input, observe: (command: unknown) => void) => {
    artifactAssert.equal('session' in value.values, false)
    observe(command); writes++
    return { status: 'ok' as const, value: receipt }
  }
  const partial = await withProgressSession(input, 'https://service.test/', call, execute, progressScope)
  artifactAssert.equal(partial.status, 'ok')
  artifactAssert.deepEqual((partial as any).value.result, receipt.result)
  artifactAssert.equal((partial as any).value.sessionAssociation.status, 'failed')
  fail = false
  const retried = await withProgressSession(input, 'https://service.test/', call, execute, progressScope)
  artifactAssert.equal((retried as any).value.operationId, 'progress-1')
  artifactAssert.equal((retried as any).value.sessionAssociation.status, 'saved')
  artifactAssert.equal(writes, 2, 'the same business operation is replayed for server-side idempotency')
  artifactAssert.equal(associationCalls, 2)
  const refused = await withProgressSession(input, 'https://service.test/', call, async (_value, observe) => {
    observe(command); return { status: 'rejected', error: { code: 'permission-denied', message: 'denied' } }
  }, progressScope)
  artifactAssert.equal(refused.status, 'rejected')
  artifactAssert.equal(associationCalls, 2)
  const plain = await withProgressSession({ action: 'progress.add', values: {} }, undefined, async () => { throw new Error('no association dependency allowed') }, async (_value, observe) => {
    observe(command); return { status: 'ok', value: receipt }
  }, progressScope)
  artifactAssert.deepEqual((plain as any).value, receipt)
  const invalid = await withProgressSession({ ...input, values: { ...input.values, session: '{"sessionId":"latest"}' } }, 'https://service.test/', call, execute, progressScope)
  artifactAssert.equal(invalid.status, 'rejected')
  artifactAssert.equal(writes, 2)
})

caseTest('reported session resume preserves actual failure and successful focus receipts across retries', {
  category: 'unit', reason: 'Checks durable request replay: a failed response retains its cause, while a new explicit request can focus the same native association.',
}, async () => {
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { ReportedSessions } = await import('../../../foundation/agent-execution/src/client/reported-sessions.js')
  const root = await mkdtemp(join(tmpdir(), 'reported-resume-'))
  const store = new ReportedSessions(root), partition = ['service', 'subject', 'project']
  let calls = 0
  const fail = async (): Promise<never> => { calls++; throw new Error('会话已占用，原终端不可定位') }
  try {
    const failed = await store.resume(partition, 'association', 'request', fail)
    artifactAssert.equal(failed.status, 'failed'); artifactAssert.match(failed.message!, /会话已占用/)
    artifactAssert.deepEqual(await store.resume(partition, 'association', 'request', fail), failed)
    artifactAssert.equal(calls, 1)
    const occupied = await store.resume(partition, 'association', 'retry', async () => ({ status: 'already-open', message: '该会话已打开' }))
    artifactAssert.equal(occupied.status, 'already-open')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Task native resume refuses a different persisted iCode owner before opening any native session', {
  category: 'unit', reason: 'Production Task client route with explicit account/directory/native inventory ports verifies exact source ownership; no fixture native launch is claimed as real restoration.'
}, async () => {
  const { taskSessionAction } = await import('../../../domain/team-collaboration/src/client/task-session.js')
  const service = 'https://service.example.test/tenant/', owner = { adapterId: 'chrys', instanceId: '/local/original/icode', environment: 'local' }
  const identity = { contractVersion: 1, subject: 'member', serviceBindingId: 'sha256:' + createHash('sha256').update(service).digest('hex') }
  let selected = owner, resumes = 0, sourceSession = 'native', sourceWorkspace = 'opaque-workspace', bindingRoot = '/recipient/workspace'
  const call = async (component: string, request: any): Promise<any> => {
    if (component === 'account-access') {
      if (request.action === 'request-identity') return identity
      if (request.action === 'invoke-bound') return request.input.action === 'task.session.get' ? { projectSessionId: 'project-native' } : {}
    }
    if (component === 'project-management') return request.action === 'binding.list'
      ? { contractVersion: 1, selection: { bindingId: 'binding' }, bindings: [{ projectId: 'project', bindingId: 'binding', revision: 1, root: bindingRoot }] }
      : { valid: true, root: '/recipient/workspace' }
    if (component === 'session-management' && request.action === 'project-session.get') return { ownerId: 'member', streamId: 'stream' }
    if (component === 'data-platform' && request.action === 'shared-session.queue.status') return { sources: { source: { streamId: 'stream', identity: { nativeSessionId: sourceSession, workspaceId: sourceWorkspace, nativeOwner: owner } } } }
    if (component === 'agent-management') {
      if (request.action === 'work.native.directory') return { sessionId: 'native', cwd: '/recipient/workspace' }
      if (request.action === 'work.instances') return { instances: [{ owner: selected, name: 'iCode', selected: true }] }
      if (request.action === 'work.native.resume') { resumes++; return { status: 'requested' } }
    }
    throw new Error('Unexpected Task resume dependency')
  }
  const command = () => ({ action: 'task.session.resume', scope: { projectId: 'project', taskId: 'task', nodeId: 'node', linkId: 'link' }, owner: selected, sessionId: 'native' })
  selected = { ...owner, instanceId: '/local/other/icode' }
  await artifactAssert.rejects(taskSessionAction(command(), call, service), /source-owner-changed/)
  artifactAssert.equal(resumes, 0)
  selected = owner; sourceSession = 'different-native'
  await artifactAssert.rejects(taskSessionAction(command(), call, service), /not available/)
  sourceSession = 'native'; bindingRoot = '/different/workspace'
  await artifactAssert.rejects(taskSessionAction(command(), call, service), /not available/)
  artifactAssert.equal(resumes, 0)
  bindingRoot = '/recipient/workspace'
  artifactAssert.equal((await taskSessionAction(command(), call, service) as { status: string }).status, 'requested')
  artifactAssert.equal(resumes, 1)
})

caseTest('task history exposes only the local authority and immutable successful startup evidence', { category: 'unit', reason: 'Actual context receipt files and coordinator transitions prove scope, service/account/device partitioning and refresh-independent success ordering.' }, async () => {
  const { ContextPackages, contextWorkHistory } = await import('../../../foundation/agent-execution/src/client/context-package.js')
  const { mkdtemp } = await import('node:fs/promises'), { tmpdir } = await import('node:os')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'task-history-')))
  const authority = { subject: 'member', serviceBinding: 'https://service.example.test/', deviceId: 'device' }, owner = { adapterId: 'chrys', instanceId: 'original', environment: 'local' as const }
  const plan = { projectId: 'project', owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: {}, manifest: { contractVersion: 1 as const, packageId: 'package', version: '1', inlineContext: { version: '1', value: { projectId: 'project', taskId: 'task', nodeId: 'original-node' } }, materials: [] } }
  const packages = new ContextPackages(root, { authorize: async () => authority, directory: async () => root, capabilities: async () => ({ contextPackage: true }), content: async () => { throw new Error('No remote content expected') }, load: async request => ({ requestId: request.requestId, manifestSha256: request.manifestSha256, context: 'loaded', start: 'started', native: { sessionId: 'exact-session', cwd: root }, evidence: { kind: 'native-context-ack', packageSha256: request.manifestSha256 } }), get: async () => { throw new Error('A completed context must not prepare or load again') } })
  const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }, requestId = 'original-request'
  try {
    await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    const started = await packages.call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority)
    artifactAssert.ok(started.successfulAt)
    await packages.call('team-collaboration', { action: 'context.link', requestId, expectedAuthority, associationId: 'link' }, authority)
    await packages.call('team-collaboration', { action: 'context.get', requestId, expectedAuthority }, authority)
    const history = await contextWorkHistory(root, 'team-collaboration', authority, 'project')
    artifactAssert.equal(history.length, 1); artifactAssert.equal(history[0].ready, true); artifactAssert.equal(history[0].successfulAt, started.successfulAt); artifactAssert.equal(history[0].taskId, 'task'); artifactAssert.equal(history[0].nodeId, 'original-node'); artifactAssert.equal(history[0].native?.sessionId, 'exact-session')
    for (const other of [{ ...authority, subject: 'other' }, { ...authority, serviceBinding: 'https://other-service.example.test/' }, { ...authority, deviceId: 'other-device' }]) artifactAssert.deepEqual(await contextWorkHistory(root, 'team-collaboration', other, 'project'), [])
    artifactAssert.deepEqual(await contextWorkHistory(root, 'team-collaboration', authority, 'other-project'), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('work launch and context preparation converge not-created failures and Skill upgrades without risking duplicate sessions', {
  category: 'unit',
  reason: 'Exercises packaged WorkLaunchCoordinator and ContextPackageCoordinator across pre-create failure, post-upgrade inspect convergence, retry, abandon, and fail-closed guards when native progress already exists.',
}, async () => exerciseWorkLaunch())

flowTest('work start records a rejected creation and a confirmed retry separately', {
  category: 'business', feature: { id: 'agent-work-launch', actor: 'user', trigger: 'interactive', pathScope: 'attempt' },
}, async flow => exerciseWorkLaunch(flow))

async function exerciseWorkLaunch(flow?: import('../../../../engineering/testing/flow-test.js').Flow) {
  const { root: temporaryRoot, plugin } = await fixture(), root = await realpath(temporaryRoot), ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'launch-reconcile-convergence', nodeId: 'fixture', record: record => { records.push(record) } }); telemetry.provide(ctx)
  const serviceBinding = 'https://service.example.test/tenant-one', owner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' as const }
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  let skillVersion = '1.0.15', skillSha = '1'.repeat(64), contentSha = '2'.repeat(64)
  const currentOfficial = () => ({ componentId: 'skill-teams-collaboration', version: skillVersion, name: 'teams-collaboration', sha256: skillSha, contentSha256: contentSha })
  const resources = { skills: async () => [{ artifact: { componentId: 'skill-teams-collaboration', version: skillVersion, name: 'teams-collaboration', files: [{ path: 'SKILL.md', sha256: contentSha, executable: false }] }, sha256: skillSha }] }
  const instances = [{ owner, selected: true, name: 'iCode', installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectLaunchInput } = await import('../../../foundation/project-management/src/shared/validation.js')
  const { readdir, readFile } = await import('node:fs/promises')
  const project = { projectId: 'project', teamId: 'team', revision: 1, name: 'convergence', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [], resources: [], createdAt: '', updatedAt: '' }
  const store = bindingStore(join(root, 'project-state'), serviceBinding, 'alice')
  await store.call({ action: 'binding.set', projectId: 'project', bindingId: 'binding', operationId: 'initial', expectedRevision: 0, expectedSelectionRevision: 0, root }, project)

  let createOutcome: 'not-created' | 'created' = 'not-created'
  let inspectOutcome: 'not-created' | 'created' = 'not-created'
  let builtinInstalls = 0, preflights = 0, creates = 0, inspects = 0, sends = 0, opens = 0
  const call = async (component: string, input: any): Promise<any> => {
    const off = currentOfficial()
    const pin = { ...off, directory: '/icode-config/skills/teams-collaboration', files: [{ path: 'SKILL.md', sha256: off.contentSha256, executable: false }] }
    if (component === 'account-access' && input.action === 'request-identity') return identity
    if (component === 'agent-resources' && input.action === 'builtin.obtain') {
      return [{ componentId: off.componentId, version: off.version, name: off.name, sha256: off.sha256, directory: '/resource/source' }]
    }
    if (component === 'project-management') {
      if (input.action === 'launch.authority') return { contractVersion: 1, subject: 'alice' }
      if (input.action === 'launch.project') return { contractVersion: 1, subject: 'alice', project: { projectId: 'project' }, permissions: { read: true } }
      return store.call(projectLaunchInput(input) as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
    }
    if (component === 'team-collaboration' && ['work.authorize', 'context.authorize'].includes(input.action)) return { subject: 'alice', serviceBinding }
    if (input.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: component, actions: [] }
    const action = input.command?.action
    if (action === 'work.capabilities') return { status: 'supported' }
    if (action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
    if (action === 'work.builtin.install') { builtinInstalls++; return [pin] }
    if (action === 'work.builtin.inspect') return [pin]
    if (action === 'work.preflight') {
      preflights++
      return { status: 'ready', requestSha256: 'd'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, ...(input.command.plan.builtinSkills?.length ? { builtinSkills: [{ ...off, discovery: 'verified', reading: 'unverified' }] } : {}) }
    }
    if (action === 'work.bootstrap.create') {
      creates++
      if (createOutcome === 'not-created') return { stage: 'not-created', diagnostic: 'iCode configuration process exited (1): missing runtime' }
      return { stage: 'created', sessionId: 'native-converged' }
    }
    if (action === 'work.bootstrap.inspect') {
      inspects++
      return inspectOutcome === 'not-created' ? { stage: 'not-created' } : { stage: 'created', sessionId: 'native-converged' }
    }
    if (action === 'work.bootstrap.send') { sends++; return { stage: 'prepared', sessionId: 'native-converged' } }
    if (action === 'work.bootstrap.open') { opens++; return { stage: 'opened', sessionId: 'native-converged' } }
    if (action === 'work.bootstrap.abort') return { status: 'released' }
    throw new Error(`Unexpected peer action ${component}:${String(action ?? input.action)}`)
  }
  try {
    await ctx.plugin(plugin, { extensions: testAgentExtensions(), dataDir: join(root, 'execution'), businessUrl: serviceBinding, resources, device: { nodeId: 'fixture-device', bind: async () => ({}) }, launcher: { root, profile: 'test', commandPath: '/fixture/teams', invocation: { command: process.execPath, args: [] } }, dispatch: { call } })
    const api = ctx.get('agent-execution') as any, expectedAuthority = { subject: 'alice', serviceBinding }
    const work = (command: Record<string, unknown>, available = instances) => api.call({ action: 'work.dispatch', businessComponentId: 'team-collaboration', command: { ...command, expectedAuthority }, instances: available }, call, { componentId: 'agent-management' })
    const ctxCall = (command: Record<string, unknown>) => api.call({ action: 'context.dispatch', businessComponentId: 'team-collaboration', command: { ...command, expectedAuthority }, instances }, call, { componentId: 'agent-management' })
    const makeIntent = (requestId: string) => ({ contractVersion: 1, requestId, projectId: 'project', business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [{ type: 'project-work', id: 'work-' + requestId }] }, owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: { role: 'Prep', model: 'model' }, mode: { kind: 'new' } })
    const workContext = { summary: 'Project work', details: 'Runtime details', sources: [], basis: [], guidance: [{ componentId: 'skill-teams-collaboration', kind: 'business-guidance', id: 'teams-collaboration' }], reads: [], returns: [], skills: [] }

    if (flow) {
      const requestId = crypto.randomUUID()
      const start = { name: 'agent.work.start', componentId: 'agent-execution' }
      await flow.precondition('prepare work without starting a session', async (check: Assertions) => {
        check.equal((await work({ action: 'work.prepare', intent: makeIntent(requestId), context: workContext })).preparation, 'ready')
        check.equal((await work({ action: 'work.get', requestId })).launch, 'not-started')
        check.equal(records.filter(record => record.kind === 'span' && record.name === start.name).length, 0)
      })
      await observedOperation(flow, () => records, { ...start, terminal: 'error' }, async (check: Assertions) => {
        await check.rejects(work({ action: 'work.start', requestId }, []), /instance or configuration location is unavailable/)
        check.equal(opens, 0)
      })
      for (const success of [false, true]) {
        createOutcome = success ? 'created' : 'not-created'
        await observedOperation(flow, () => records, {
          ...start, terminal: 'ok',
          event: success ? 'agent.work.confirmed' : 'agent.work.rejected',
          attributes: { outcome: success ? 'completed' : 'failed', 'request.id': requestId },
        }, async (check: Assertions) => {
          const receipt = await work({ action: 'work.start', requestId })
          check.equal(receipt.launch, success ? 'confirmed' : 'not-started')
          check.equal(opens, success ? 1 : 0)
          const attempts = records.filter(record => record.kind === 'span' && record.name === start.name)
          check.equal(attempts.length, success ? 3 : 2)
          const launches = (evidence: TelemetryRecord[]) => analyzeBusinessInstances(evidence, generatedFeatureCatalog)
            .filter(instance => instance.featureId === 'agent-work-launch')
          const merged = launches(records)
          check.equal(merged.length, 1)
          check.equal(merged[0]!.status, success ? 'completed' : 'failed')
          check.equal(merged[0]!.firstFailure?.traceId, attempts[0]!.traceId)
          check.ok(attempts.every(attempt => merged[0]!.traceIds.includes(attempt.traceId)))
          if (success) {
            const paths = attempts.flatMap(attempt => launches(records.filter(record => record.traceId === attempt.traceId)))
            check.deepEqual(paths.map(path => path.status), ['failed', 'failed', 'completed'])
            const declared = generatedFeatureCatalog.features.find(feature => feature.id === 'agent-work-launch')!
            check.deepEqual(paths.map(path => path.pathId).sort(), declared.paths.map(path => path.id).sort())
          }
        })
      }
      await flow.precondition('work phases record one uniform execution identity', (check: Assertions) => {
        const phaseRecords = records.filter(record => record.name === 'agent.execution.phase'
          && record.attributes?.['execution.request.id'] === requestId)
        const phases = phaseRecords.map(record => record.attributes?.['execution.phase'])
        for (const phase of ['request', 'authorize', 'discover_instance', 'prepare_workspace', 'prepare_resources', 'build_context', 'session_open', 'send_task']) {
          check.ok(phases.includes(phase), phase)
        }
        check.ok(phaseRecords.some(record => record.attributes?.['execution.phase'] === 'session_open' && record.attributes?.['result.outcome'] === 'failed'))
        check.ok(phaseRecords.some(record => record.attributes?.['execution.phase'] === 'session_open' && record.attributes?.['result.outcome'] === 'completed'))
      })
      return
    }

    await work({ action: 'work.prepare', intent: makeIntent('precreate-retry'), context: workContext })
    const failedStart = await work({ action: 'work.start', requestId: 'precreate-retry' })
    artifactAssert.equal(failedStart.launch, 'not-started')
    artifactAssert.equal(failedStart.nativePreparation, undefined)
    artifactAssert.match(failedStart.diagnostics.at(-1).message, /启动前检查失败.*missing runtime/)
    createOutcome = 'created'
    const retriedStart = await work({ action: 'work.start', requestId: 'precreate-retry' })
    artifactAssert.equal(retriedStart.launch, 'confirmed')
    artifactAssert.equal(retriedStart.native.sessionId, 'native-converged')

    createOutcome = 'not-created'
    await work({ action: 'work.prepare', intent: makeIntent('precreate-abandon'), context: workContext })
    artifactAssert.equal((await work({ action: 'work.start', requestId: 'precreate-abandon' })).launch, 'not-started')
    const abandoned = await work({ action: 'work.abandon', requestId: 'precreate-abandon' })
    artifactAssert.equal(abandoned.launch, 'failed')

    await work({ action: 'work.prepare', intent: makeIntent('stuck-same-skill'), context: workContext })
    await work({ action: 'work.start', requestId: 'stuck-same-skill' })
    const [partition] = await readdir(join(root, 'execution', 'work-launches'))
    const seedStuck = async (requestId: string, stage: string, withNative = false) => {
      const file = join(root, 'execution', 'work-launches', partition!, createHash('sha256').update(requestId).digest('hex') + '.json')
      const stored = JSON.parse(await readFile(file, 'utf8'))
      stored.receipt.launch = 'unknown'
      stored.receipt.nativePreparation = { stage }
      if (withNative) stored.receipt.native = { ...owner, sessionId: 'existing-native', cwd: root }
      await writeFile(file, JSON.stringify(stored))
    }
    await seedStuck('stuck-same-skill', 'create-unknown')
    const reconciledSame = await work({ action: 'work.reconcile', requestId: 'stuck-same-skill' })
    artifactAssert.equal(reconciledSame.launch, 'not-started')
    artifactAssert.equal(reconciledSame.nativePreparation, undefined)
    createOutcome = 'created'
    artifactAssert.equal((await work({ action: 'work.start', requestId: 'stuck-same-skill' })).launch, 'confirmed')

    createOutcome = 'not-created'
    await work({ action: 'work.prepare', intent: makeIntent('stuck-upgraded-skill'), context: workContext })
    await work({ action: 'work.start', requestId: 'stuck-upgraded-skill' })
    await seedStuck('stuck-upgraded-skill', 'create-unknown')
    await work({ action: 'work.prepare', intent: makeIntent('not-started-upgraded'), context: workContext })
    await work({ action: 'work.prepare', intent: makeIntent('already-native'), context: workContext })
    await work({ action: 'work.start', requestId: 'already-native' })
    await seedStuck('already-native', 'created', true)

    const ctxPlan = { projectId: 'project', directory: { bindingId: 'binding', expectedRevision: 1 }, owner, configuration: { role: 'Prep', model: 'model' }, manifest: { contractVersion: 1, packageId: 'ctx-upgrade', version: 'v1', inlineContext: { version: '1', value: { projectId: 'project', taskId: 'task-1', guidance: { componentId: 'skill-teams-collaboration', id: 'teams-collaboration' } } }, materials: [] } }
    await ctxCall({ action: 'context.prepare', requestId: 'ctx-precreate', plan: ctxPlan })
    const ctxPrecreateFailed = await ctxCall({ action: 'context.load', requestId: 'ctx-precreate' })
    artifactAssert.equal(ctxPrecreateFailed.context, 'not-loaded')
    artifactAssert.equal(ctxPrecreateFailed.start, 'not-started')
    artifactAssert.match(ctxPrecreateFailed.diagnostic, /missing runtime/)

    const [ctxPartition] = await readdir(join(root, 'execution', 'context-packages'))
    const ctxFile = join(root, 'execution', 'context-packages', ctxPartition!, createHash('sha256').update('ctx-precreate').digest('hex') + '.json')
    const savedCtx = JSON.parse(await readFile(ctxFile, 'utf8'))
    savedCtx.receipt.context = 'awaiting-read'; savedCtx.receipt.start = 'unknown'
    await writeFile(ctxFile, JSON.stringify(savedCtx))

    skillVersion = '1.0.16'; skillSha = '3'.repeat(64); contentSha = '4'.repeat(64)
    const installsBeforeUpgrade = builtinInstalls, preflightsBeforeUpgrade = preflights

    const converged = await work({ action: 'work.reconcile', requestId: 'stuck-upgraded-skill' })
    artifactAssert.equal(converged.launch, 'failed')
    artifactAssert.equal(converged.nativePreparation, undefined)
    artifactAssert.equal(converged.diagnostics.at(-1).code, 'basis-changed')
    const inspectsAfterConverge = inspects, createsAfterConverge = creates
    artifactAssert.equal((await work({ action: 'work.reconcile', requestId: 'stuck-upgraded-skill' })).launch, 'failed')
    artifactAssert.equal((await work({ action: 'work.start', requestId: 'stuck-upgraded-skill' })).launch, 'failed')
    artifactAssert.equal(inspects, inspectsAfterConverge)
    artifactAssert.equal(creates, createsAfterConverge)

    await artifactAssert.rejects(work({ action: 'work.start', requestId: 'not-started-upgraded' }), /Skill selection changed/)
    const unstartedAfterReject = await work({ action: 'work.get', requestId: 'not-started-upgraded' })
    artifactAssert.equal(unstartedAfterReject.launch, 'not-started')
    artifactAssert.equal(unstartedAfterReject.diagnostics.at(-1).code, 'basis-changed')
    artifactAssert.equal(builtinInstalls, installsBeforeUpgrade, 'must never downgrade Official Skill on disk for an obsolete request')
    const abandonedAfterUpgrade = await work({ action: 'work.abandon', requestId: 'not-started-upgraded' })
    artifactAssert.equal(abandonedAfterUpgrade.launch, 'failed')

    const guarded = await work({ action: 'work.reconcile', requestId: 'already-native' })
    artifactAssert.equal(guarded.launch, 'unknown')
    artifactAssert.equal(guarded.native.sessionId, 'existing-native')
    artifactAssert.match(guarded.diagnostics.at(-1).message, /journal is missing for an already-created session/)

    const ctxConverged = await ctxCall({ action: 'context.get', requestId: 'ctx-precreate' })
    artifactAssert.equal(ctxConverged.context, 'failed')
    artifactAssert.equal(ctxConverged.start, 'failed')
    artifactAssert.equal(preflights, preflightsBeforeUpgrade + 1 )
    artifactAssert.match(ctxConverged.diagnostic, /官方 Skill 版本已更新/)
  } finally {
    await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
}

caseTest('directOpen enforces strict admission guards, skips bootstrap create/send, invokes work.bootstrap.direct-open, and records honest inherited context', {
  category: 'unit',
  reason: 'Exercises packaged ContextPackageCoordinator and ContextPackages for directOpen admission, requestSha256 pinning, work.bootstrap.direct-open execution, honest context=inherited without loadingEvidence, context.link, and fail-closed rejection when directOpen is absent.',
}, async () => {
  const { root: temporaryRoot, plugin } = await fixture(), root = await realpath(temporaryRoot), ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'direct-open-contract', nodeId: 'fixture', emit: () => {} }); telemetry.provide(ctx)
  const serviceBinding = 'https://service.example.test/tenant-one', owner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' as const }
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  const official = { componentId: 'skill-teams-collaboration', version: '1.0.15', name: 'teams-collaboration', sha256: '1'.repeat(64), contentSha256: '2'.repeat(64) }
  const pin = { ...official, directory: '/icode-config/skills/teams-collaboration', files: [{ path: 'SKILL.md', sha256: official.contentSha256, executable: false }] }
  const resources = { skills: async () => [{ artifact: { componentId: official.componentId, version: official.version, name: official.name, files: pin.files }, sha256: official.sha256 }] }
  const instances = [{ owner, selected: true, name: 'iCode', installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectLaunchInput } = await import('../../../foundation/project-management/src/shared/validation.js')
  const { ContextPackages } = await import('../../../foundation/agent-execution/src/client/context-package.js')
  const project = { projectId: 'project', teamId: 'team', revision: 1, name: 'direct-open', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [], resources: [], createdAt: '', updatedAt: '' }
  const store = bindingStore(join(root, 'project-state'), serviceBinding, 'alice')
  await store.call({ action: 'binding.set', projectId: 'project', bindingId: 'binding', operationId: 'initial', expectedRevision: 0, expectedSelectionRevision: 0, root }, project)

  let describeCalls = 0, builtinInstalls = 0, preflights = 0, creates = 0, sends = 0, opens = 0, directOpens = 0
  let directOpenPayload: any
  let directOpenSessionOverride: string | undefined
  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'account-access' && input.action === 'request-identity') return identity
    if (component === 'agent-resources' && input.action === 'builtin.obtain') {
      return [{ componentId: official.componentId, version: official.version, name: official.name, sha256: official.sha256, directory: '/resource/source' }]
    }
    if (component === 'project-management') {
      return store.call(projectLaunchInput(input) as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
    }
    if (['team-collaboration', 'requirement-intake'].includes(component) && input.action === 'context.authorize') return { subject: 'alice', serviceBinding }
    if (input.action === 'adapter.describe') {
      describeCalls++
      return { id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
    }
    const action = input.command?.action
    if (action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
    if (action === 'work.builtin.install') { builtinInstalls++; return [pin] }
    if (action === 'work.preflight') {
      preflights++
      return { status: 'ready', requestSha256: 'd'.repeat(64), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, builtinSkills: [{ ...official, discovery: 'verified', reading: 'unverified' }] }
    }
    if (action === 'work.bootstrap.create') { creates++; throw new Error('work.bootstrap.create must not be called for directOpen') }
    if (action === 'work.bootstrap.send') { sends++; throw new Error('work.bootstrap.send must not be called for directOpen') }
    if (action === 'work.bootstrap.open') { opens++; throw new Error('work.bootstrap.open must not be called for directOpen') }
    if (action === 'work.bootstrap.direct-open') {
      directOpens++
      directOpenPayload = input.command
      return { stage: 'opened', sessionId: directOpenSessionOverride ?? input.command.preparation.sessionId }
    }
    throw new Error(`Unexpected peer action ${component}:${String(action ?? input.action)}`)
  }

  let snapshotRevision = 1
  try {
    await ctx.plugin(plugin, {
      extensions: testAgentExtensions(),
      dataDir: join(root, 'execution'),
      businessUrl: serviceBinding,
      resources,
      components: {
        getSnapshot: () => ({ contractVersion: 1 as const, revision: snapshotRevision, ready: true, components: [] }),
        subscribe: () => () => {},
      },
      device: { nodeId: 'fixture-device', bind: async () => ({}) },
      launcher: { root, profile: 'test', commandPath: '/fixture/teams', invocation: { command: process.execPath, args: [] } },
      dispatch: { call },
    })
    const api = ctx.get('agent-execution') as any
    const expectedAuthority = { subject: 'alice', serviceBinding }
    const ctxCall = (command: Record<string, unknown>, businessComponentId = 'team-collaboration') =>
      api.call({ action: 'context.dispatch', businessComponentId, command: { ...command, expectedAuthority }, instances }, call, { componentId: 'agent-management' })

    const makePlan = (inlineValue: Record<string, unknown>) => ({
      projectId: 'project',
      directory: { bindingId: 'binding', expectedRevision: 1 },
      owner,
      configuration: { role: 'Prep', model: 'model' },
      manifest: {
        contractVersion: 1 as const,
        packageId: 'fork-pkg',
        version: 'v1',
        inlineContext: { version: 'v1', value: { projectId: 'project', taskId: 'task-1', guidance: { componentId: official.componentId, id: official.name }, ...inlineValue } },
        materials: [],
      },
    })
    const resume = { sessionId: 'imported-native-session', cwd: root }
    const validPlan = makePlan({ sessionImport: { sourceSessionId: 'origin-1', snapshotId: 'snap-1' } })

    await artifactAssert.rejects(ctxCall({ action: 'context.prepare', requestId: 'no-resume', plan: validPlan, directOpen: true }), /directOpen requires/)
    await artifactAssert.rejects(ctxCall({ action: 'context.prepare', requestId: 'wrong-owner', plan: validPlan, resume, directOpen: true }, 'requirement-intake'), /Invalid exact native|directOpen requires/)
    await artifactAssert.rejects(ctxCall({ action: 'context.prepare', requestId: 'no-import', plan: makePlan({}), resume, directOpen: true }), /directOpen requires/)
    await artifactAssert.rejects(ctxCall({ action: 'context.prepare', requestId: 'null-import', plan: makePlan({ sessionImport: null }), resume, directOpen: true }), /directOpen requires/)
    await artifactAssert.rejects(ctxCall({ action: 'context.prepare', requestId: 'array-import', plan: makePlan({ sessionImport: ['bad'] }), resume, directOpen: true }), /directOpen requires/)
    await artifactAssert.rejects(ctxCall({ action: 'context.prepare', requestId: 'bad-flag', plan: validPlan, resume, directOpen: false }), /Invalid context package command/)

    const prepared = await ctxCall({ action: 'context.prepare', requestId: 'fork-direct', plan: validPlan, resume, directOpen: true })
    artifactAssert.equal(prepared.preparation, 'prepared')
    await artifactAssert.rejects(ctxCall({ action: 'context.prepare', requestId: 'fork-direct', plan: validPlan, resume }), /request-conflict/)

    const loaded = await ctxCall({ action: 'context.load', requestId: 'fork-direct' })
    artifactAssert.equal(loaded.context, 'inherited')
    artifactAssert.equal(loaded.start, 'started')
    artifactAssert.equal(loaded.loadingEvidence, undefined, 'directOpen must not fabricate loadingEvidence')
    artifactAssert.ok(loaded.successfulAt, 'directOpen must record successfulAt when started')
    artifactAssert.deepEqual(loaded.native, resume)
    artifactAssert.equal(loaded.nativePreparation?.stage, 'opened')
    artifactAssert.match(loaded.handoff?.message ?? '', /已继承原会话上下文/)
    artifactAssert.equal(builtinInstalls, 1)
    artifactAssert.equal(preflights, 1)
    artifactAssert.equal(creates, 0)
    artifactAssert.equal(sends, 0)
    artifactAssert.equal(opens, 0)
    artifactAssert.equal(directOpens, 1)
    artifactAssert.equal(directOpenPayload.preparation.sessionId, resume.sessionId)
    artifactAssert.deepEqual(directOpenPayload.preparation.proof, { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) })
    artifactAssert.equal(directOpenPayload.invocation.ICODE_TEAMS_CLI, '/fixture/teams')
    const describeAfterFirstLoad = describeCalls
    artifactAssert.ok(describeAfterFirstLoad > 0)

    const fetched = await ctxCall({ action: 'context.get', requestId: 'fork-direct' })
    artifactAssert.equal(fetched.context, 'inherited')
    artifactAssert.equal(fetched.start, 'started')
    artifactAssert.equal(fetched.loadingEvidence, undefined)
    const linked = await ctxCall({ action: 'context.link', requestId: 'fork-direct', associationId: 'fork-link-1' })
    artifactAssert.deepEqual(linked.association, { status: 'linked', id: 'fork-link-1' })

    directOpenSessionOverride = 'wrong-session-id'
    await ctxCall({ action: 'context.prepare', requestId: 'fork-mismatch', plan: validPlan, resume, directOpen: true })
    const mismatched = await ctxCall({ action: 'context.load', requestId: 'fork-mismatch' })
    artifactAssert.notEqual(mismatched.context, 'inherited')
    artifactAssert.notEqual(mismatched.start, 'started')
    artifactAssert.match(mismatched.diagnostic ?? '', /session identity changed/)
    artifactAssert.equal(describeCalls, describeAfterFirstLoad, 'same snapshot revision reuses cached adapter descriptors')
    directOpenSessionOverride = undefined

    const authority = { subject: 'alice', serviceBinding, deviceId: 'fixture-device' }
    const packages = new ContextPackages(join(root, 'direct-guard'), {
      authorize: async () => authority,
      directory: async () => root,
      content: async () => { throw new Error('unexpected') },
      capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli', nativePreparation: true }),
      load: async input => ({
        requestId: input.requestId,
        manifestSha256: input.manifestSha256,
        context: 'inherited',
        start: 'started',
        native: resume,
      }),
      get: async () => { throw new Error('unexpected') },
    })
    await packages.call('team-collaboration', { action: 'context.prepare', requestId: 'not-direct', expectedAuthority, plan: validPlan, resume }, authority)
    const rejectedInherited = await packages.call('team-collaboration', { action: 'context.load', requestId: 'not-direct', expectedAuthority }, authority)
    artifactAssert.notEqual(rejectedInherited.context, 'inherited')
    artifactAssert.notEqual(rejectedInherited.start, 'started')
    artifactAssert.match(rejectedInherited.diagnostic ?? '', /only permitted for directOpen/)
  } finally {
    await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('team-collaboration configuration sessions omit expectedIdentity on context.authorize while task sessions keep it', {
  category: 'unit',
  reason: 'Regression test for uc-cfg-01 HTTP 400 Invalid configuration session fields: wires packaged ContextPackageCoordinator against real ConfigurationSessions(team-collaboration) so businessContextId context.authorize matches its strict field contract while projectId task sessions retain expectedIdentity.',
}, async () => {
  const { root: temporaryRoot, plugin } = await fixture(), root = await realpath(temporaryRoot), ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'team-config-session-contract', nodeId: 'fixture', emit: () => {} }); telemetry.provide(ctx)
  const serviceBinding = 'https://service.example.test/tenant-one'
  const owner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' as const }
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  const expectedAuthority = { subject: 'alice', serviceBinding }
  const official = { componentId: 'skill-teams-configuration', version: '1.0.5', name: 'teams-configuration', sha256: '3'.repeat(64), contentSha256: '4'.repeat(64) }
  const pin = { ...official, directory: '/icode-config/skills/teams-configuration', files: [{ path: 'SKILL.md', sha256: official.contentSha256, executable: false }] }
  const resources = { skills: async () => [{ artifact: { componentId: official.componentId, version: official.version, name: official.name, files: pin.files }, sha256: official.sha256 }] }
  const instances = [{ owner, selected: true, name: 'iCode', capability: { status: 'supported' }, installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
  const { ConfigurationSessions } = await import('@icode-teams/internal-collab-ui/configuration-session')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectLaunchInput } = await import('../../../foundation/project-management/src/shared/validation.js')
  const project = { projectId: 'project-1', teamId: 'team-1', revision: 1, name: 'cfg-project', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [], resources: [], createdAt: '', updatedAt: '' }
  const store = bindingStore(join(root, 'project-state'), serviceBinding, 'alice')
  await store.call({ action: 'binding.set', projectId: 'project-1', bindingId: 'binding', operationId: 'initial', expectedRevision: 0, expectedSelectionRevision: 0, root }, project)

  const authorizePayloads: Array<Record<string, unknown>> = []
  let executionApi: any
  const sessions = new ConfigurationSessions(
    'team-collaboration',
    {
      dataDir: join(root, 'team-collab-config'),
      businessUrl: serviceBinding,
      resources,
      device: { nodeId: 'fixture-device', bind: async () => ({}) },
    } as any,
    async target => ({
      title: '项目任务模板',
      summary: '本次聚焦当前项目模板和默认项。',
      canView: true,
      canLaunch: true,
      canModify: true,
      context: { target },
      capability: {
        contractVersion: 1,
        capability: 'team-collaboration.task-configuration',
        guidance: { skill: 'teams-configuration', topics: ['task-configuration'] },
        commands: [{ componentId: 'team-collaboration', commandId: 'task-configuration-read', actions: ['task.configuration.effective'], bindInvocation: true }],
      },
    }),
    [],
  )

  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'account-access' && input.action === 'request-identity') return identity
    if (component === 'agent-management') {
      if (input.action === 'work.instances') return { contractVersion: 1, instances }
      if (input.action === 'work.defaults') return { contractVersion: 1, owner, configuration: { role: 'Prep', model: 'model' } }
      if (typeof input.action === 'string' && input.action.startsWith('context.')) {
        return executionApi.call({ action: 'context.dispatch', businessComponentId: 'team-collaboration', command: input, instances }, call, { componentId: 'agent-management' })
      }
    }
    if (component === 'agent-resources' && input.action === 'builtin.obtain') {
      return [{ componentId: official.componentId, version: official.version, name: official.name, sha256: official.sha256, directory: '/resource/source' }]
    }
    if (component === 'project-management') {
      return store.call(projectLaunchInput(input) as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
    }
    if (component === 'team-collaboration') {
      if (input.action === 'context.authorize') authorizePayloads.push(input)
      if ((input.action === 'context.authorize' || input.action === 'context.directory.resolve') && 'businessContextId' in input) {
        return sessions.handle(input, call)
      }
      if (input.action === 'context.authorize') return { subject: 'alice', serviceBinding }
    }
    if (input.action === 'adapter.describe') {
      return { id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
    }
    const action = input.command?.action
    if (action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
    throw new Error(`Unexpected peer action ${component}:${String(action ?? input.action)}`)
  }

  try {
    await ctx.plugin(plugin, {
      extensions: testAgentExtensions(),
      dataDir: join(root, 'execution'),
      businessUrl: serviceBinding,
      resources,
      components: {
        getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, ready: true, components: [] }),
        subscribe: () => () => {},
      },
      device: { nodeId: 'fixture-device', bind: async () => ({}) },
      launcher: { root, profile: 'test', commandPath: '/fixture/teams', invocation: { command: process.execPath, args: [] } },
      dispatch: { call },
    })
    executionApi = ctx.get('agent-execution') as any

    const requestId = '11111111-2222-4333-8444-555555555555'
    const prepared = await sessions.handle({
      action: 'assistant.session.prepare',
      target: { scene: 'project-task-configuration', projectId: 'project-1', teamId: 'team-1' },
      requestId,
    }, call) as { requestId: string; preparation: string; start: string }
    artifactAssert.equal(prepared.requestId, requestId)
    artifactAssert.equal(prepared.preparation, 'prepared')
    artifactAssert.equal(prepared.start, 'not-started')
    const configAuthCalls = authorizePayloads.filter(p => 'businessContextId' in p)
    artifactAssert.ok(configAuthCalls.length >= 1, 'Expected context.authorize with businessContextId')
    for (const authCall of configAuthCalls) {
      artifactAssert.deepEqual(Object.keys(authCall).sort(), ['action', 'businessContextId', 'requestId'])
    }

    const taskPrepared = await executionApi.call({
      action: 'context.dispatch',
      businessComponentId: 'team-collaboration',
      command: {
        action: 'context.prepare',
        requestId: 'task-req-1',
        expectedAuthority,
        plan: {
          projectId: 'project-1',
          directory: { bindingId: 'binding', expectedRevision: 1 },
          owner,
          configuration: { role: 'Prep', model: 'model' },
          manifest: {
            contractVersion: 1 as const,
            packageId: 'task-pkg',
            version: 'v1',
            inlineContext: { version: 'v1', value: { projectId: 'project-1', taskId: 'task-1', guidance: { componentId: official.componentId, id: official.name } } },
            materials: [],
          },
        },
      },
      instances,
    }, call, { componentId: 'agent-management' }) as { preparation: string }
    artifactAssert.equal(taskPrepared.preparation, 'prepared')
    const taskAuthCalls = authorizePayloads.filter(p => 'projectId' in p)
    artifactAssert.ok(taskAuthCalls.length >= 1, 'Expected context.authorize with projectId')
    for (const authCall of taskAuthCalls) {
      artifactAssert.deepEqual(authCall.expectedIdentity, identity)
    }
  } finally {
    sessions.dispose()
    await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('context coordinator and icode-entry propagate manual-required handoff instructions without claiming started or resumed', {
  category: 'unit',
  reason: 'Regression test for P1-1: manual-required handoffs in work.bootstrap.open, work.bootstrap.direct-open, review/work.session.resume, and icode-entry work.native.return must keep start unknown or return explicit attention with full instructions instead of claiming started/resumed.',
  timeout: 30_000,
}, async () => {
  const { root: temporaryRoot, plugin } = await fixture(), root = await realpath(temporaryRoot), ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'manual-required-propagation', nodeId: 'fixture', emit: () => {} }); telemetry.provide(ctx)
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectLaunchInput } = await import('../../../foundation/project-management/src/shared/validation.js')
  const { ICodeEntryCoordinator } = await import('../../../domain/team-collaboration/src/client/icode-entry.js')

  const serviceBinding = 'https://service.example.test/tenant-one'
  const owner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' as const }
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  const expectedAuthority = { subject: 'alice', serviceBinding }
  const official = { componentId: 'skill-teams-collaboration', version: '1.0.5', name: 'teams-collaboration', sha256: '5'.repeat(64), contentSha256: '6'.repeat(64) }
  const pin = { ...official, directory: '/icode-config/skills/teams-collaboration', files: [{ path: 'SKILL.md', sha256: official.contentSha256, executable: false }] }
  const resources = { skills: async () => [{ artifact: { componentId: official.componentId, version: official.version, name: official.name, files: pin.files }, sha256: official.sha256 }] }
  const instances = [{ owner, selected: true, name: 'iCode', installation: { id: owner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } }]
  const project = { projectId: 'project-1', teamId: 'team-1', revision: 1, name: 'headless-project', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [], resources: [], createdAt: '', updatedAt: '' }
  const store = bindingStore(join(root, 'project-state'), serviceBinding, 'alice')
  await store.call({ action: 'binding.set', projectId: 'project-1', bindingId: 'binding', operationId: 'initial', expectedRevision: 0, expectedSelectionRevision: 0, root }, project)

  const manualMsg = '当前 Linux 环境无图形桌面终端，请手动执行启动命令。'
  const manualCmd = `cd '${root}' && icode --resume native-manual-1`
  let readerEndpoint: { url: string; token: string } | undefined
  let currentStage: string = 'not-created'
  let openMode: 'manual' | 'opened' = 'manual'
  let resumeMode: 'manual' | 'resumed' = 'manual'
  let currentSessionId = 'native-manual-1'

  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'account-access' && input.action === 'request-identity') return identity
    if (component === 'agent-resources' && input.action === 'builtin.obtain') {
      return [{ componentId: official.componentId, version: official.version, name: official.name, sha256: official.sha256, directory: '/resource/source' }]
    }
    if (component === 'project-management') {
      if (input.action === 'launch.authority') return { contractVersion: 1, subject: 'alice' }
      if (input.action === 'launch.project') return { contractVersion: 1, subject: 'alice', project: { projectId: 'project-1' }, permissions: { read: true } }
      return store.call(projectLaunchInput(input) as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
    }
    if (component === 'team-collaboration' && (input.action === 'context.authorize' || input.action === 'work.authorize')) {
      return { subject: 'alice', serviceBinding }
    }
    if (input.action === 'adapter.describe') {
      return { id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
    }
    const action = input.command?.action
    if (action === 'work.capabilities') return { status: 'supported', nativePreparation: true }
    if (action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
    if (action === 'work.builtin.install') return [pin]
    if (action === 'work.preflight') {
      return {
        status: 'ready',
        requestSha256: 'd'.repeat(64),
        configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) },
        builtinSkills: [{ ...official, discovery: 'verified', reading: 'unverified' }],
      }
    }
    if (action === 'context.verify-preparation-session' || action === 'context.verify-session') return { verified: true }
    if (action === 'work.bootstrap.create') {
      readerEndpoint = input.command.reader
      currentStage = 'created'
      return { stage: 'created', sessionId: currentSessionId }
    }
    if (action === 'work.bootstrap.send') {
      const bindRes = await fetch(readerEndpoint!.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${readerEndpoint!.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_fixed_context', arguments: { operation: 'bind' } } }),
      })
      const bindJson = await bindRes.json() as any
      const bindPayload = JSON.parse(bindJson.result.content[0].text)
      if (Array.isArray(bindPayload.pages)) {
        const acks: Record<string, string> = {}
        for (const page of bindPayload.pages) {
          if (page.acknowledge) acks[page.materialId] = page.acknowledge
        }
        await fetch(readerEndpoint!.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${readerEndpoint!.token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_fixed_context', arguments: { operation: 'confirm', acknowledgements: acks } } }),
        })
      }
      currentStage = 'prepared'
      return { stage: 'prepared', sessionId: currentSessionId }
    }
    if (action === 'work.bootstrap.open' || action === 'work.bootstrap.direct-open') {
      currentStage = openMode === 'manual' ? 'prepared' : 'opened'
      return openMode === 'manual'
        ? { stage: 'prepared', sessionId: currentSessionId, handoff: { kind: 'manual-required', message: manualMsg, instructions: manualCmd } }
        : { stage: 'opened', sessionId: currentSessionId }
    }
    if (action === 'work.bootstrap.inspect') return { stage: currentStage, sessionId: currentSessionId }
    if (action === 'work.bootstrap.review') {
      return resumeMode === 'manual'
        ? { stage: currentStage, sessionId: currentSessionId, review: 'manual-required', handoff: { kind: 'manual-required', message: manualMsg, instructions: manualCmd } }
        : { stage: currentStage, sessionId: currentSessionId, review: 'opened' }
    }
    if (action === 'work.session.directory') return { sessionId: input.command.sessionId, cwd: root }
    if (action === 'work.session.resume') {
      return resumeMode === 'manual'
        ? { status: 'manual-required', message: manualMsg, instructions: manualCmd }
        : { status: 'resumed', message: '已在终端恢复。' }
    }
    if (action === 'work.bootstrap.abort') return { status: 'released' }
    throw new Error(`Unexpected peer action ${component}:${String(action ?? input.action)}`)
  }

  try {
    await ctx.plugin(plugin, {
      extensions: testAgentExtensions(),
      dataDir: join(root, 'execution'),
      businessUrl: serviceBinding,
      resources,
      components: {
        getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, ready: true, components: [] }),
        subscribe: () => () => {},
      },
      device: { nodeId: 'fixture-device', bind: async () => ({}) },
      launcher: { root, profile: 'test', commandPath: '/fixture/teams', invocation: { command: process.execPath, args: [] } },
      dispatch: { call },
    })
    const executionApi = ctx.get('agent-execution') as any
    const dispatchContext = (command: Record<string, unknown>) =>
      executionApi.call({ action: 'context.dispatch', businessComponentId: 'team-collaboration', command: { ...command, expectedAuthority }, instances }, call, { componentId: 'agent-management' })

    const basePlan = (extraInline: Record<string, unknown> = {}) => ({
      projectId: 'project-1',
      directory: { bindingId: 'binding', expectedRevision: 1 },
      owner,
      configuration: { role: 'Prep', model: 'model' },
      manifest: {
        contractVersion: 1 as const,
        packageId: 'pkg-manual',
        version: 'v1',
        inlineContext: { version: 'v1', value: { projectId: 'project-1', taskId: 'task-1', guidance: { componentId: official.componentId, id: official.name }, ...extraInline } },
        materials: [],
      },
    })

    openMode = 'manual'
    currentSessionId = 'native-manual-1'
    await dispatchContext({ action: 'context.prepare', requestId: 'req-open-manual', plan: basePlan() })
    const openManualReceipt = await dispatchContext({ action: 'context.load', requestId: 'req-open-manual' })
    artifactAssert.equal(openManualReceipt.context, 'loaded')
    artifactAssert.equal(openManualReceipt.start, 'unknown', 'manual-required must NOT mark start as started')
    artifactAssert.deepEqual(openManualReceipt.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })

    resumeMode = 'manual'
    const reviewUnconfirmed = await dispatchContext({ action: 'context.get', requestId: 'req-open-manual', review: true })
    artifactAssert.equal(reviewUnconfirmed.start, 'unknown')
    artifactAssert.equal(reviewUnconfirmed.nativeReview, undefined, 'manual-required review must not claim nativeReview opened')
    artifactAssert.equal(reviewUnconfirmed.diagnostic, undefined)
    artifactAssert.deepEqual(reviewUnconfirmed.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })

    currentSessionId = 'native-direct-1'
    await dispatchContext({
      action: 'context.prepare',
      requestId: 'req-direct-manual',
      plan: basePlan({ sessionImport: { sourceSessionId: 'src-1' } }),
      resume: { sessionId: 'native-direct-1', cwd: root },
      directOpen: true,
    })
    const directManualReceipt = await dispatchContext({ action: 'context.load', requestId: 'req-direct-manual' })
    artifactAssert.equal(directManualReceipt.context, 'inherited')
    artifactAssert.equal(directManualReceipt.start, 'unknown')
    artifactAssert.deepEqual(directManualReceipt.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })

    openMode = 'opened'
    currentSessionId = 'native-confirmed-1'
    await dispatchContext({ action: 'context.prepare', requestId: 'req-confirmed-review', plan: basePlan() })
    const startedReceipt = await dispatchContext({ action: 'context.load', requestId: 'req-confirmed-review' })
    artifactAssert.equal(startedReceipt.start, 'started')
    const confirmedReview = await dispatchContext({ action: 'context.get', requestId: 'req-confirmed-review', review: true })
    artifactAssert.equal(confirmedReview.start, 'started', 'confirmedNative manual-required review must never downgrade start to unknown')
    artifactAssert.equal(confirmedReview.nativeReview, undefined, 'manual-required review must not mark nativeReview opened')
    artifactAssert.deepEqual(confirmedReview.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })

    const entryCoordinator = new ICodeEntryCoordinator({
      dataDir: join(root, 'icode-entry-data'),
      businessUrl: serviceBinding,
      device: { nodeId: 'fixture-device', pending: false } as any,
    })
    const existingSource = {
      kind: 'work' as const,
      projectId: 'project-1',
      workId: 'work-1',
      requestId: 'req-work-1',
      owner,
      native: { sessionId: 'native-work-1', cwd: root },
      ready: true,
      successfulAt: '2026-12-01T00:00:00.000Z',
    }
    const bindingDigest = createHash('sha256').update(JSON.stringify(serviceBinding)).digest('hex')
    const workAttempt = {
      requestId: 'req-work-1',
      requestDigest: 'a'.repeat(64),
      localReference: { clientNodeId: 'fixture-device', localRequestId: 'req-work-1' },
      mode: { kind: 'new' },
      launch: 'confirmed',
      association: { status: 'saved', id: 'work-1' },
      observedAt: '2026-12-01T00:00:00.000Z',
    }
    const entryPeer = async (component: string, input: any): Promise<any> => {
      if (component === 'account-access' && input.action === 'request-identity') return identity
      if (component === 'account-access' && input.action === 'invoke-bound') {
        const inner = input.input
        if (inner.action === 'project.work.context') return { subject: 'alice' }
        if (inner.action === 'project.work.list') {
          return {
            subject: 'alice',
            items: [{
              workId: 'work-1',
              projectId: 'project-1',
              actorId: 'alice',
              revision: 1,
              bindingDigest,
              clientNodeId: 'fixture-device',
              selection: { stage: 'content', objects: [], inputs: [], sourceIds: [] },
              attempts: [workAttempt],
            }],
          }
        }
        if (inner.action === 'project.work.get') {
          return {
            subject: 'alice',
            work: {
              workId: 'work-1',
              projectId: 'project-1',
              actorId: 'alice',
              revision: 1,
              bindingDigest,
              clientNodeId: 'fixture-device',
              attempts: [workAttempt],
            },
          }
        }
      }
      if (component === 'project-management' && input.action === 'project.get') {
        return { subject: 'alice', project }
      }
      if (component === 'agent-management') {
        if (input.action === 'work.history') return [existingSource]
        if (input.action === 'work.get') {
          return {
            contractVersion: 1,
            requestId: 'req-work-1',
            requestSha256: 'a'.repeat(64),
            authority: { subject: 'alice', serviceBinding },
            localReference: { clientNodeId: 'fixture-device', localRequestId: 'req-work-1' },
            preparation: 'ready',
            launch: 'confirmed',
            association: { status: 'saved', id: 'work-1' },
            intent: {
              projectId: 'project-1',
              owner,
              mode: { kind: 'new' },
              business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [{ type: 'project-work', id: 'work-1' }] },
            },
            native: { sessionId: 'native-work-1', cwd: root },
            updatedAt: '2026-12-01T00:00:00.000Z',
          }
        }
        if (input.action === 'work.native.return') {
          return { status: 'manual-required', message: manualMsg, instructions: manualCmd }
        }
      }
      throw new Error(`Unexpected entry peer call ${component}:${String(input?.action)}`)
    }
    const entryResult = await entryCoordinator.call(
      { action: 'icode.entry.open', mode: 'default', operationId: 'op-manual-return', scope: { projectId: 'project-1' } },
      entryPeer,
    )
    artifactAssert.equal(entryResult.status, 'attention')
    artifactAssert.equal(entryResult.reason, 'request-ended')
    artifactAssert.ok(entryResult.message.includes(manualMsg), 'icode-entry must preserve manual-required message')
    artifactAssert.ok(entryResult.message.includes(manualCmd), 'icode-entry must preserve manual-required instructions')
    artifactAssert.equal(entryResult.message.includes('已恢复原会话'), false, 'icode-entry must never falsely claim resumed')

    openMode = 'manual'
    currentSessionId = 'native-work-bootstrap-manual'
    const workPrepareRes = await executionApi.call(
      {
        action: 'work.dispatch',
        businessComponentId: 'team-collaboration',
        command: {
          action: 'work.prepare',
          expectedAuthority,
          intent: {
            contractVersion: 1,
            requestId: 'req-work-bootstrap-manual',
            projectId: 'project-1',
            owner,
            directory: { bindingId: 'binding', expectedRevision: 1 },
            configuration: { role: 'Prep', model: 'model' },
            mode: { kind: 'new' },
            business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [{ type: 'project-work', id: 'work-bootstrap-1' }] },
          },
          context: {
            summary: 'Manual handoff test',
            details: 'Runtime details',
            sources: [],
            basis: [],
            guidance: [{ componentId: official.componentId, kind: 'business-guidance', id: official.name }],
            reads: [],
            returns: [],
            skills: [],
          },
        },
        instances,
      },
      call,
      { componentId: 'agent-management' },
    )
    artifactAssert.equal(workPrepareRes.preparation, 'ready')
    const workStartRes = await executionApi.call(
      {
        action: 'work.dispatch',
        businessComponentId: 'team-collaboration',
        command: { action: 'work.start', requestId: 'req-work-bootstrap-manual', expectedAuthority },
        instances,
      },
      call,
      { componentId: 'agent-management' },
    )
    artifactAssert.equal(workStartRes.launch, 'unknown')
    artifactAssert.deepEqual(workStartRes.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })

    let reservedWork: any
    let preparedWorkId = 'work-new-manual'
    const newEntryPeer = async (component: string, input: any): Promise<any> => {
      if (component === 'account-access' && input.action === 'request-identity') return identity
      if (component === 'project-management' && input.action === 'project.get') return { subject: 'alice', project }
      if (component === 'project-management') {
        return store.call(input as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
      }
      if (component === 'agent-management' && input.action === 'work.history') return []
      if (component === 'agent-management' && input.action === 'work.instances') {
        return { contractVersion: 1, instances: [{ owner, name: 'iCode', selected: true, capability: { status: 'supported' } }] }
      }
      if (component === 'agent-management' && input.action === 'work.preview') {
        return { available: true, configuration: { role: 'Prep', model: 'model' }, configurationRevision: 'rev-1', instanceRevision: 'inst-1', instanceName: 'iCode', roleName: 'Prep', modelName: 'model' }
      }
      if (component === 'account-access' && input.action === 'invoke-bound') {
        const inner = input.input
        if (inner.action === 'project.work.context') return { subject: 'alice', selection: { stage: 'content', objects: [], inputs: [], sourceIds: [] }, context: { schemaVersion: 1, business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [] }, summary: 's', guidance: [], actions: [] } }
        if (inner.action === 'project.work.list') return { subject: 'alice', items: [] }
        if (inner.action === 'project.work.reserve') {
          preparedWorkId = inner.workId
          reservedWork = { workId: inner.workId, projectId: 'project-1', actorId: 'alice', revision: 1, bindingDigest, clientNodeId: 'fixture-device', purpose: inner.purpose, reservedRequestId: inner.requestId, selection: inner.selection, attempts: [] }
          return { result: reservedWork }
        }
        if (inner.action === 'project.work.get') {
          const work = reservedWork ?? { workId: inner.workId, projectId: 'project-1', actorId: 'alice', revision: 1, bindingDigest, clientNodeId: 'fixture-device', purpose: 'project-stage', selection: { stage: 'content', objects: [], inputs: [], sourceIds: [] }, attempts: [] }
          return { subject: 'alice', work, context: { summary: 'Manual handoff test', details: 'd', sources: [], basis: [], guidance: [], reads: [], returns: [], skills: [] } }
        }
        if (inner.action === 'project.work.observe') {
          reservedWork = { ...(reservedWork ?? { workId: inner.workId, projectId: 'project-1', actorId: 'alice', bindingDigest, clientNodeId: 'fixture-device', selection: { stage: 'content', objects: [], inputs: [], sourceIds: [] }, attempts: [] }), revision: (reservedWork?.revision ?? 1) + 1, attempts: [inner.attempt] }
          return { result: reservedWork }
        }
      }
      if (component === 'agent-management' && input.action === 'work.prepare') {
        preparedWorkId = input.intent.business.objects[0].id
        return {
          contractVersion: 1,
          requestId: input.intent.requestId,
          requestSha256: 'b'.repeat(64),
          authority: { subject: 'alice', serviceBinding },
          localReference: { clientNodeId: 'fixture-device', localRequestId: input.intent.requestId },
          preparation: 'ready',
          launch: 'not-started',
          intent: input.intent,
          updatedAt: '2026-12-01T00:00:00.000Z',
        }
      }
      if (component === 'agent-management' && (input.action === 'work.start' || input.action === 'work.get' || input.action === 'work.reconcile')) {
        return {
          contractVersion: 1,
          requestId: input.requestId,
          requestSha256: 'b'.repeat(64),
          authority: { subject: 'alice', serviceBinding },
          localReference: { clientNodeId: 'fixture-device', localRequestId: input.requestId },
          preparation: 'ready',
          launch: 'unknown',
          handoff: { kind: 'manual-required', message: manualMsg, instructions: manualCmd },
          native: { ...owner, sessionId: 'native-new-manual', cwd: root },
          intent: { projectId: 'project-1', owner, mode: { kind: 'new' }, business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [{ type: 'project-work', id: preparedWorkId }] } },
          updatedAt: '2026-12-01T00:00:00.000Z',
        }
      }
      throw new Error(`Unexpected new entry peer call ${component}:${String(input?.action)}`)
    }
    const newEntryResult = await entryCoordinator.call(
      { action: 'icode.entry.open', mode: 'new', operationId: 'op-manual-new', scope: { projectId: 'project-1' } },
      newEntryPeer,
    )
    artifactAssert.equal(newEntryResult.status, 'attention')
    artifactAssert.equal(newEntryResult.reason, 'request-ended')
    artifactAssert.ok(newEntryResult.message.includes(manualMsg), 'new-session icode-entry must preserve manual-required message')
    artifactAssert.ok(newEntryResult.message.includes(manualCmd), 'new-session icode-entry must preserve manual-required instructions')
    artifactAssert.equal(newEntryResult.message.includes('会话启动结果待核对'), false, 'new-session manual-required must NOT fall back to generic verify text')

    const terminalMsg = '已在终端启动 Codex 会话。'
    const terminalEntryPeer = async (component: string, input: any): Promise<any> => {
      if (component === 'agent-management' && (input.action === 'work.start' || input.action === 'work.get' || input.action === 'work.reconcile')) {
        const base = await newEntryPeer(component, input)
        return { ...base, handoff: { kind: 'terminal-requested', message: terminalMsg } }
      }
      return newEntryPeer(component, input)
    }
    const terminalEntryResult = await entryCoordinator.call(
      { action: 'icode.entry.open', mode: 'new', operationId: 'op-terminal-requested', scope: { projectId: 'project-1' } },
      terminalEntryPeer,
    )
    artifactAssert.equal(terminalEntryResult.status, 'attention')
    artifactAssert.equal(terminalEntryResult.recovery, 'verify')
    artifactAssert.equal(terminalEntryResult.message, terminalMsg)
  } finally {
    await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('P0-4 and P1 regressions: review manual-required, directOpen reconcile, non-nativePreparation directOpen resume, and ConfigurationSessions resume handoff', {
  category: 'unit',
  reason: 'Covers P0-4 (ConfigurationSessions start/resume manual-required without downgrading confirmed start or throwing 409) and P1 regressions (work.bootstrap.review manual-required on stage=prepared, directOpen context.get reconcile without work.bootstrap.inspect reset failure, and non-nativePreparation directOpen+resume invoking work.session.resume instead of context.start).',
  timeout: 30_000,
}, async () => {
  const { randomUUID } = await import('node:crypto')
  const { root: temporaryRoot, plugin } = await fixture(), root = await realpath(temporaryRoot), ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'p0-4-p1-regressions', nodeId: 'fixture', emit: () => {} }); telemetry.provide(ctx)
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectLaunchInput } = await import('../../../foundation/project-management/src/shared/validation.js')
  const { ConfigurationSessions } = await import('@icode-teams/internal-collab-ui/configuration-session')

  const serviceBinding = 'https://service.example.test/tenant-reg'
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex') }
  const expectedAuthority = { subject: 'alice', serviceBinding }
  const chrysOwner = { adapterId: 'chrys', instanceId: 'icode-instance', environment: 'local' as const }
  const codexOwner = { adapterId: 'codex', instanceId: 'codex-instance', environment: 'local' as const }
  const collabSkill = { componentId: 'skill-teams-collaboration', version: '1.0.5', name: 'teams-collaboration', sha256: '7'.repeat(64), contentSha256: '8'.repeat(64) }
  const configSkill = { componentId: 'skill-teams-configuration', version: '1.0.5', name: 'teams-configuration', sha256: '9'.repeat(64), contentSha256: 'a'.repeat(64) }
  const skillByConsumer = (consumerId: string) => consumerId === 'collaboration-workflow' ? configSkill : collabSkill
  const resources = {
    skills: async (consumerId: string) => {
      const s = skillByConsumer(consumerId)
      return [{ artifact: { componentId: s.componentId, version: s.version, name: s.name, files: [{ path: 'SKILL.md', sha256: s.contentSha256, executable: false }] }, sha256: s.sha256 }]
    },
  }
  const instances = [
    { owner: chrysOwner, selected: true, name: 'iCode', capability: { status: 'supported' }, installation: { id: chrysOwner.instanceId, kind: 'external', entry: '/icode', target: '/icode', configRoot: '/icode-config', checkedAt: '', status: 'ready' } },
    { owner: codexOwner, selected: false, name: 'Codex', capability: { status: 'supported' }, installation: { id: codexOwner.instanceId, kind: 'cli', entry: '/codex', target: '/codex', configRoot: '/codex-config', checkedAt: '', status: 'ready' } },
  ]
  const project = { projectId: 'project-reg', teamId: 'team-1', revision: 1, name: 'reg-project', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [], resources: [], createdAt: '', updatedAt: '' }
  const store = bindingStore(join(root, 'project-state'), serviceBinding, 'alice')
  await store.call({ action: 'binding.set', projectId: 'project-reg', bindingId: 'binding', operationId: 'initial', expectedRevision: 0, expectedSelectionRevision: 0, root }, project)

  const manualMsg = '请在 Linux 终端中手动执行以下命令恢复会话。'
  const manualCmd = `cd '${root}' && icode --resume session-reg`
  const codexManualCmd = `cd '${root}' && codex resume codex-session-1`
  let executionApi: any
  let sessions: InstanceType<typeof ConfigurationSessions>
  let readerEndpoint: { url: string; token: string } | undefined
  let currentStage = 'not-created'
  let currentSessionId = 'session-reg'
  let openMode: 'manual' | 'opened' = 'manual'
  let codexResumeStatus: 'resumed' | 'manual-required' = 'resumed'
  let inspectCalls = 0
  let directOpenCalls = 0
  let codexContextStartCalls = 0
  let codexResumeCalls = 0
  const codexAdoptInvocations: Array<{ native: any; invocation: Record<string, string> }> = []

  const call = async (component: string, input: any): Promise<any> => {
    if (component === 'account-access' && input.action === 'request-identity') return identity
    if (component === 'agent-resources' && input.action === 'builtin.obtain') {
      const s = skillByConsumer(input.consumerId)
      return [{ componentId: s.componentId, version: s.version, name: s.name, sha256: s.sha256, directory: '/resource/source' }]
    }
    if (component === 'project-management') {
      if (input.action === 'launch.authority') return { contractVersion: 1, subject: 'alice' }
      if (input.action === 'launch.project') return { contractVersion: 1, subject: 'alice', project: { projectId: 'project-reg' }, permissions: { read: true } }
      return store.call(projectLaunchInput(input) as import('@icode-teams/plugin-sdk/foundation/workspace').ProjectLocalCommand, project)
    }
    if (component === 'team-collaboration' && (input.action === 'context.authorize' || input.action === 'work.authorize')) {
      return expectedAuthority
    }
    if (component === 'collaboration-workflow' && (input.action === 'context.authorize' || input.action === 'context.directory.resolve')) {
      return sessions.handle(input, call)
    }
    if (component === 'agent-management') {
      if (input.action === 'work.instances') return { contractVersion: 1, instances: [instances[0]] }
      if (input.action === 'work.defaults') return { contractVersion: 1, owner: chrysOwner, configuration: { role: 'Prep', model: 'model' } }
      if (typeof input.action === 'string' && input.action.startsWith('context.')) {
        return executionApi.call({ action: 'context.dispatch', businessComponentId: 'collaboration-workflow', command: input, instances }, call, { componentId: 'agent-management' })
      }
    }
    if (input.action === 'adapter.describe') {
      return { id: component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', ''), name: component, uiBundleId: component, actions: [] }
    }
    const action = input.command?.action
    if (component === 'agent-adapter-codex') {
      if (action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: false }
      if (action === 'context.start') { codexContextStartCalls++; return { status: 'requested' } }
      if (action === 'work.invocation.adopt') {
        codexAdoptInvocations.push({ native: input.command.native, invocation: input.command.invocation })
        return { adopted: true }
      }
      if (action === 'work.session.resume') {
        codexResumeCalls++
        return codexResumeStatus === 'manual-required'
          ? { status: 'manual-required', message: manualMsg, instructions: codexManualCmd }
          : { status: 'resumed', message: '已在终端恢复 Codex 会话。' }
      }
      throw new Error(`Unexpected codex action ${String(action)}`)
    }
    if (action === 'work.capabilities') return { status: 'supported', nativePreparation: true }
    if (action === 'context.capabilities') return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
    if (action === 'work.builtin.install') {
      const targetSkill = input.command.skills[0]
      const fullSkill = targetSkill.componentId === configSkill.componentId ? configSkill : collabSkill
      return [{ ...fullSkill, directory: `/icode-config/skills/${fullSkill.name}`, files: [{ path: 'SKILL.md', sha256: fullSkill.contentSha256, executable: false }] }]
    }
    if (action === 'work.preflight') {
      const skills = input.command.plan.builtinSkills ?? []
      return {
        status: 'ready',
        requestSha256: 'd'.repeat(64),
        configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) },
        ...(skills.length ? { builtinSkills: skills.map((s: any) => ({ ...s, discovery: 'verified', reading: 'unverified' })) } : {}),
      }
    }
    if (action === 'context.verify-preparation-session' || action === 'context.verify-session') return { verified: true }
    if (action === 'work.bootstrap.create') {
      readerEndpoint = input.command.reader
      currentStage = 'created'
      return { stage: 'created', sessionId: currentSessionId }
    }
    if (action === 'work.bootstrap.send') {
      const bindRes = await fetch(readerEndpoint!.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${readerEndpoint!.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_fixed_context', arguments: { operation: 'bind' } } }),
      })
      const bindPayload = JSON.parse(((await bindRes.json()) as any).result.content[0].text)
      if (Array.isArray(bindPayload.pages)) {
        const acks: Record<string, string> = {}
        for (const page of bindPayload.pages) if (page.acknowledge) acks[page.materialId] = page.acknowledge
        await fetch(readerEndpoint!.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${readerEndpoint!.token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_fixed_context', arguments: { operation: 'confirm', acknowledgements: acks } } }),
        })
      }
      currentStage = 'prepared'
      return { stage: 'prepared', sessionId: currentSessionId }
    }
    if (action === 'work.bootstrap.open') {
      currentStage = openMode === 'manual' ? 'prepared' : 'opened'
      return openMode === 'manual'
        ? { stage: 'prepared', sessionId: currentSessionId, handoff: { kind: 'manual-required', message: manualMsg, instructions: manualCmd } }
        : { stage: 'opened', sessionId: currentSessionId }
    }
    if (action === 'work.bootstrap.direct-open') {
      directOpenCalls++
      currentStage = openMode === 'manual' ? 'prepared' : 'opened'
      return openMode === 'manual'
        ? { stage: 'prepared', sessionId: input.command.preparation.sessionId, handoff: { kind: 'manual-required', message: manualMsg, instructions: manualCmd } }
        : { stage: 'opened', sessionId: input.command.preparation.sessionId }
    }
    if (action === 'work.bootstrap.inspect') {
      inspectCalls++
      return { stage: currentStage, sessionId: currentSessionId }
    }
    if (action === 'work.bootstrap.review') {
      return { stage: currentStage, sessionId: currentSessionId, review: 'manual-required', handoff: { kind: 'manual-required', message: manualMsg, instructions: manualCmd } }
    }
    if (action === 'work.session.directory') {
      return { sessionId: input.command.sessionId, cwd: input.command.sessionId === 'cfg-native-1' ? cfgWorkspaceCwd : root }
    }
    if (action === 'work.session.resume') {
      return { status: 'manual-required', message: manualMsg, instructions: manualCmd }
    }
    if (action === 'work.bootstrap.abort') return { status: 'released' }
    throw new Error(`Unexpected peer action ${component}:${String(action ?? input.action)}`)
  }

  let cfgWorkspaceCwd = ''
  sessions = new ConfigurationSessions(
    'collaboration-workflow',
    {
      dataDir: join(root, 'cfg-sessions'),
      businessUrl: serviceBinding,
      resources,
      device: { nodeId: 'fixture-device', bind: async () => ({}) },
    } as any,
    async target => ({
      title: '测试配置会话',
      summary: '配置会话回归验证。',
      canView: true,
      canLaunch: true,
      canModify: true,
      context: { target },
      capability: {
        contractVersion: 1,
        capability: 'collaboration-workflow.shared-authoring',
        guidance: { skill: 'teams-configuration', topics: ['workflow-authoring'] },
        commands: [{ componentId: 'collaboration-workflow', commandId: 'shared-authoring-read', bindInvocation: true }],
      },
    }),
    [],
  )

  try {
    await ctx.plugin(plugin, {
      extensions: testAgentExtensions(),
      dataDir: join(root, 'execution'),
      businessUrl: serviceBinding,
      resources,
      components: { getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, ready: true, components: [] }), subscribe: () => () => {} },
      device: { nodeId: 'fixture-device', bind: async () => ({}) },
      launcher: { root, profile: 'test', commandPath: '/fixture/teams', invocation: { command: process.execPath, args: [] } },
      dispatch: { call },
    })
    executionApi = ctx.get('agent-execution') as any
    const dispatchContext = (command: Record<string, unknown>, ownerInstances = instances) =>
      executionApi.call({ action: 'context.dispatch', businessComponentId: 'team-collaboration', command: { ...command, expectedAuthority }, instances: ownerInstances }, call, { componentId: 'agent-management' })

    openMode = 'manual'
    currentSessionId = 'work-prepared-review'
    await executionApi.call({
      action: 'work.dispatch',
      businessComponentId: 'team-collaboration',
      command: {
        action: 'work.prepare',
        expectedAuthority,
        intent: {
          contractVersion: 1,
          requestId: 'req-work-review-manual',
          projectId: 'project-reg',
          owner: chrysOwner,
          directory: { bindingId: 'binding', expectedRevision: 1 },
          configuration: { role: 'Prep', model: 'model' },
          mode: { kind: 'new' },
          business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [{ type: 'project-work', id: 'work-rev-1' }] },
        },
        context: { summary: 'Review manual', details: 'd', sources: [], basis: [], guidance: [{ componentId: collabSkill.componentId, kind: 'business-guidance', id: collabSkill.name }], reads: [], returns: [], skills: [] },
      },
      instances,
    }, call, { componentId: 'agent-management' })
    const workStarted = await executionApi.call({
      action: 'work.dispatch',
      businessComponentId: 'team-collaboration',
      command: { action: 'work.start', requestId: 'req-work-review-manual', expectedAuthority },
      instances,
    }, call, { componentId: 'agent-management' })
    artifactAssert.equal(workStarted.nativePreparation.stage, 'prepared')
    const workReviewed = await executionApi.call({
      action: 'work.dispatch',
      businessComponentId: 'team-collaboration',
      command: { action: 'work.reconcile', requestId: 'req-work-review-manual', review: true, expectedAuthority },
      instances,
    }, call, { componentId: 'agent-management' })
    artifactAssert.equal(workReviewed.nativeReview, undefined, 'work.bootstrap.review manual-required must not set nativeReview opened')
    artifactAssert.deepEqual(workReviewed.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })
    artifactAssert.equal(workReviewed.diagnostics.length, 0)

    openMode = 'manual'
    inspectCalls = 0
    directOpenCalls = 0
    const directPlan = (owner: typeof chrysOwner | typeof codexOwner) => ({
      projectId: 'project-reg',
      directory: { bindingId: 'binding', expectedRevision: 1 },
      owner,
      configuration: { role: 'Prep', model: 'model' },
      manifest: {
        contractVersion: 1 as const,
        packageId: 'pkg-direct-reg',
        version: 'v1',
        inlineContext: { version: 'v1', value: { projectId: 'project-reg', taskId: 'task-1', sessionImport: { sourceSessionId: 'src-1' }, guidance: { componentId: collabSkill.componentId, id: collabSkill.name } } },
        materials: [],
      },
    })
    await dispatchContext({ action: 'context.prepare', requestId: 'req-direct-reconcile', plan: directPlan(chrysOwner), resume: { sessionId: 'direct-sess-1', cwd: root }, directOpen: true })
    const directLoaded = await dispatchContext({ action: 'context.load', requestId: 'req-direct-reconcile' })
    artifactAssert.equal(directLoaded.context, 'inherited')
    artifactAssert.equal(directLoaded.start, 'unknown')
    const directReconciled = await dispatchContext({ action: 'context.get', requestId: 'req-direct-reconcile' })
    artifactAssert.equal(inspectCalls, 0, 'directOpen reconcile must NOT fall through to work.bootstrap.inspect')
    artifactAssert.equal(directOpenCalls, 2)
    artifactAssert.equal(directReconciled.diagnostic, undefined)
    artifactAssert.equal(directReconciled.context, 'inherited')
    artifactAssert.equal(directReconciled.start, 'unknown')
    artifactAssert.deepEqual(directReconciled.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })

    codexResumeStatus = 'resumed'
    const directCodexPlan = {
      ...directPlan(codexOwner),
      manifest: {
        ...directPlan(codexOwner).manifest,
        cliCapability: {
          contractVersion: 1 as const,
          capability: 'team-collaboration.task-session',
          commands: [],
          guidance: { skill: 'teams-collaboration', topics: ['task-session'] },
        },
      },
    }
    await dispatchContext({ action: 'context.prepare', requestId: 'req-codex-direct-ok', plan: directCodexPlan, resume: { sessionId: 'codex-session-1', cwd: root }, directOpen: true })
    const codexDirectOk = await dispatchContext({ action: 'context.load', requestId: 'req-codex-direct-ok' })
    artifactAssert.equal(codexContextStartCalls, 0, 'directOpen+resume on non-nativePreparation adapter must NOT call context.start')
    artifactAssert.equal(codexAdoptInvocations.length, 1, 'directOpen+resume must adopt invocation before work.session.resume')
    artifactAssert.deepEqual(codexAdoptInvocations[0]!.native, { sessionId: 'codex-session-1', cwd: root })
    artifactAssert.equal(codexAdoptInvocations[0]!.invocation.ICODE_TEAMS_CLI, '/fixture/teams')
    artifactAssert.equal(codexAdoptInvocations[0]!.invocation.ICODE_TEAMS_CONTEXT_PACKAGE, JSON.stringify({ requestId: 'req-codex-direct-ok', componentId: 'team-collaboration' }))
    artifactAssert.ok(codexAdoptInvocations[0]!.invocation.ICODE_TEAMS_INVOCATION_CONTEXT.includes('codex-session-1'))
    artifactAssert.ok(codexAdoptInvocations[0]!.invocation.ICODE_PLUGIN_CLI_BINDING, 'cliCapability must produce ICODE_PLUGIN_CLI_BINDING on non-nativePreparation directOpen')
    artifactAssert.equal(codexResumeCalls, 1)
    artifactAssert.equal(codexDirectOk.context, 'inherited')
    artifactAssert.equal(codexDirectOk.start, 'started')
    artifactAssert.deepEqual(codexDirectOk.native, { sessionId: 'codex-session-1', cwd: root })

    codexResumeStatus = 'manual-required'
    await dispatchContext({ action: 'context.prepare', requestId: 'req-codex-direct-manual', plan: directPlan(codexOwner), resume: { sessionId: 'codex-session-1', cwd: root }, directOpen: true })
    const codexDirectManual = await dispatchContext({ action: 'context.load', requestId: 'req-codex-direct-manual' })
    artifactAssert.equal(codexContextStartCalls, 0)
    artifactAssert.equal(codexAdoptInvocations.length, 2)
    artifactAssert.equal(codexResumeCalls, 2)
    artifactAssert.equal(codexDirectManual.context, 'inherited')
    artifactAssert.equal(codexDirectManual.start, 'unknown')
    artifactAssert.deepEqual(codexDirectManual.handoff, { kind: 'manual-required', message: manualMsg, instructions: codexManualCmd })

    openMode = 'opened'
    currentSessionId = 'cfg-native-1'
    const cfgTarget = { scene: 'shared-template', templateId: 'tpl-reg' }
    const cfgReqId = randomUUID()
    await sessions.handle({ action: 'assistant.session.prepare', target: cfgTarget, requestId: cfgReqId }, call)
    const cfgStarted = await sessions.handle({ action: 'assistant.session.start', target: cfgTarget, requestId: cfgReqId }, call) as any
    artifactAssert.equal(cfgStarted.start, 'started')
    cfgWorkspaceCwd = cfgStarted.native.cwd
    const cfgResumed = await sessions.handle({ action: 'assistant.session.resume', target: cfgTarget, requestId: cfgReqId }, call) as any
    artifactAssert.equal(cfgResumed.start, 'started', 'ConfigurationSessions resume manual-required must preserve start=started')
    artifactAssert.equal(cfgResumed.opened, false, 'ConfigurationSessions resume manual-required must not claim opened=true')
    artifactAssert.deepEqual(cfgResumed.handoff, { kind: 'manual-required', message: manualMsg, instructions: manualCmd })
  } finally {
    await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})
