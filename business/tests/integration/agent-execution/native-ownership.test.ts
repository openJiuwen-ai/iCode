// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { fixture } from './coordinator-fixture.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { ContextPackages, type ContextPackagePorts } from '../../../foundation/agent-execution/src/client/context-package.js'
import { packagePreparationContext, workPreparationContext, packagePreparationPrompt, workPreparationPrompt } from '../../../foundation/agent-execution/src/client/preparation-prompt.js'
import type { ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { WorkLaunchIntent, WorkContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { packAgentManagement } from '../../../foundation/agent-management/pack.js'
import { packAgentExecution } from '../../../foundation/agent-execution/pack.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { preparationReader } from '../../../foundation/agent-execution/src/client/preparation-reader.js'

caseTest('a resume context pins its original session across restart and rejects a changed or absent target', { category: 'unit', reason: 'Durable production receipts must carry the explicit same-session target to the loader and reconciliation, never recreate a session after an uncertain send.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'same-native-context-'))), authority = { subject: 'alice', serviceBinding: 'https://teams.test/', deviceId: 'device' }, expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
  const plan: ContextPackagePlan = { projectId: 'project', owner: { adapterId: 'chrys', instanceId: 'instance', environment: 'local' }, configuration: {}, directory: { bindingId: 'binding', expectedRevision: 1 }, manifest: { contractVersion: 1, packageId: 'package', version: 'v2', inlineContext: { version: 'v2', value: { progress: 'New fixed progress' } }, materials: [] } }
  const resume = { sessionId: 'original-native', cwd: root }; let loads = 0, gets = 0
  const ports: ContextPackagePorts = { authorize: async () => authority, directory: async () => root, content: async () => { throw new Error('unexpected') }, capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli', nativePreparation: true }), load: async input => { loads++; assert.deepEqual(input.resume, resume); throw new Error('same-session send response lost') }, get: async input => { gets++; assert.deepEqual(input.resume, resume); return { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'unknown', native: resume, nativePreparation: { stage: 'send-unknown' } } } }
  try {
    const packages = new ContextPackages(root, ports), command = { action: 'context.prepare' as const, requestId: 'resume', expectedAuthority, plan, resume }
    await packages.call('team-collaboration', command, authority)
    await assert.rejects(packages.call('team-collaboration', { ...command, resume: { ...resume, cwd: '/other' } }, authority), /Invalid exact native/)
    await assert.rejects(packages.call('team-collaboration', { ...command, resume: undefined }, authority), /request-conflict/)
    await assert.rejects(packages.call('team-collaboration', { ...command, resume: { ...resume, sessionId: 'other-native' } }, authority), /request-conflict/)
    await packages.call('team-collaboration', { action: 'context.load', requestId: 'resume', expectedAuthority }, authority)
    const reconciled = await new ContextPackages(root, ports).call('team-collaboration', { action: 'context.load', requestId: 'resume', expectedAuthority }, authority)
    assert.equal(reconciled.native?.sessionId, resume.sessionId); assert.equal(reconciled.start, 'unknown'); assert.equal(loads, 1); assert.equal(gets, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native preparation callbacks serialize under the in-process lock, reject concurrent mutations and preserve durable reader confirmation across reconciliation', { category: 'unit', reason: 'The production receipt store is reentered during its loader, exercising saved native identity, reader authority, in-process lock contention, unknown sends and restart without a model execution claim.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-read-callback-')))
  const authority = { subject: 'alice', serviceBinding: 'https://teams.test/', deviceId: 'device' }, expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
  const owner = { adapterId: 'chrys', instanceId: 'instance', environment: 'local' as const }, source = { sessionId: 'native', cwd: root, owner }
  const plan: ContextPackagePlan = { projectId: 'project', owner, configuration: {}, directory: { bindingId: 'binding', expectedRevision: 1 }, manifest: { contractVersion: 1, packageId: 'package', version: 'v1', inlineContext: { version: 'v1', value: { taskId: 'task', requirement: '固定'.repeat(4000) } }, materials: [] } }
  let allowed = true, loads = 0, gets = 0, reviews = 0
  let reviewEntered!: () => void, releaseReview!: () => void
  const reviewStarted = new Promise<void>(resolve => { reviewEntered = resolve })
  const reviewGate = new Promise<void>(resolve => { releaseReview = resolve })
  let packages!: ContextPackages
  const ports: ContextPackagePorts = {
    authorize: async () => { if (!allowed) throw new Error('revoked'); return authority }, directory: async () => root, content: async () => { throw new Error('unexpected content') }, builtinBasis: async () => [], capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli', nativePreparation: true }), verifyNative: async (_, native) => { assert.deepEqual(native, { sessionId: source.sessionId, cwd: root }) },
    load: async input => {
      loads++
      await assert.rejects(packages.call('team-collaboration', { action: 'context.load', requestId: input.requestId, expectedAuthority }, authority), /client operation lock failed/)
      await assert.rejects(packages.call('team-collaboration', { action: 'context.get', requestId: input.requestId, expectedAuthority, review: true }, authority), /client operation lock failed/)
      const observation = { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown' as const, start: 'unknown' as const, native: { sessionId: source.sessionId, cwd: root }, nativePreparation: { stage: 'created' as const } }
      await input.callbacks!.checkpoint(observation)
      if (input.requestId === 'unknown') throw new Error('send response lost')
      const entry = (operation: Record<string, unknown>) => input.callbacks!.read({ componentId: 'team-collaboration', requestId: input.requestId, source, ...operation } as Parameters<ContextPackages['entry']>[0]) as Promise<any>
      await entry({ operation: 'bind' })
      allowed = false; await assert.rejects(entry({ operation: 'read', materialId: 'business-context' }), /revoked/); allowed = true
      await assert.rejects(entry({ operation: 'confirm' }), /acknowledge every page/)
      let page = await entry({ operation: 'read', materialId: 'business-context' })
      while (!page.complete) page = await entry({ operation: 'read', materialId: 'business-context', acknowledgedToken: page.acknowledge })
      const confirmed = await entry({ operation: 'confirm' }); assert.equal(confirmed.context, 'loaded'); assert.equal(confirmed.start, 'unknown')
      return { ...observation, start: 'started', nativePreparation: { stage: 'opened' } }
    },
    get: async input => { gets++; return { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'unknown', native: { sessionId: source.sessionId, cwd: root }, nativePreparation: { stage: 'send-unknown' } } },
    review: async input => {
      reviews++
      reviewEntered()
      await reviewGate
      return { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'started', native: { sessionId: source.sessionId, cwd: root }, nativeReview: { status: 'opened' } }
    },
  }
  try {
    packages = new ContextPackages(root, ports)
    for (const requestId of ['complete', 'unknown']) {
      await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
      const receipt = await packages.call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority)
      assert.equal(receipt.native?.sessionId, source.sessionId)
      assert.equal(receipt.context, requestId === 'complete' ? 'loaded' : 'awaiting-read')
      if (requestId === 'complete') {
        assert.equal(receipt.loadingEvidence, 'business-cli-read-confirmation'); assert.equal(receipt.start, 'started')
        const hash = (value: string) => createHash('sha256').update(value).digest('hex')
        const file = join(root, 'context-packages', hash(JSON.stringify([authority.serviceBinding, authority.subject, authority.deviceId, 'team-collaboration'])), hash(requestId) + '.json')
        const before = await readFile(file, 'utf8')
        const get = () => packages.call('team-collaboration', { action: 'context.get', requestId, expectedAuthority }, authority)
        assert.deepEqual(await Promise.all([get(), get()]), [receipt, receipt])
        allowed = false; await assert.rejects(get(), /revoked/); allowed = true
        assert.equal(await readFile(file, 'utf8'), before, 'confirmed reads do not rewrite the saved receipt')
        const activeReview = packages.call('team-collaboration', { action: 'context.get', requestId, expectedAuthority, review: true }, authority)
        try {
          await reviewStarted
          assert.deepEqual(await Promise.all([get(), get()]), [receipt, receipt])
          await assert.rejects(packages.call('team-collaboration', { action: 'context.get', requestId, expectedAuthority, review: true }, authority), /client operation lock failed/)
          await assert.rejects(packages.call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority), /client operation lock failed/)
        } finally { releaseReview() }
        const reviewed = await activeReview
        assert.equal(reviewed.nativeReview?.status, 'opened')
        assert.equal(reviews, 1)
      }
      else { assert.match(receipt.diagnostic!, /response lost/); assert.equal(receipt.start, 'unknown') }
      await new ContextPackages(root, ports).call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority)
    }
    assert.equal(loads, 2); assert.equal(gets, 1)
  } finally { releaseReview(); await rm(root, { recursive: true, force: true }) }
})

caseTest('fixed preparation reader rejects scope injection and withholds binary acknowledgement capabilities', { category: 'unit', reason: 'Actual loopback HTTP requests exercise authentication, strict tool inputs and the binary capability boundary.' }, async () => {
  let reads = 0
  const reader = await preparationReader(async input => { reads++; return input.operation === 'read' ? { localFile: '/private/material', acknowledge: 'never-expose' } : { materials: [] } })
  const invoke = async (args: unknown, token = reader.endpoint.token) => {
    const response = await fetch(reader.endpoint.url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_fixed_context', arguments: args } }) })
    return { status: response.status, text: await response.text() }
  }
  try {
    const listed = await fetch(reader.endpoint.url, { method: 'POST', headers: { authorization: `Bearer ${reader.endpoint.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) })
    const toolDescription = ((await listed.json()) as { result: { tools: Array<{ description: string }> } }).result.tools[0]?.description ?? ''
    assert.match(toolDescription, /含恢复会话的准备轮/)
    assert.match(toolDescription, /回复前必须在本轮再次调用 read_fixed_context/)
    assert.match(toolDescription, /不抱怨技能或 CLI 不可用/)
    assert.match(toolDescription, /未发现可用协作技能资源/)
    assert.match(toolDescription, /taskMaterials/)
    assert.match(toolDescription, /materialQuery/)
    assert.equal((await invoke({ operation: 'bind' }, 'wrong')).status, 403)
    assert.match((await invoke({ operation: 'bind', projectId: 'another-task' })).text, /Invalid fixed context/); assert.equal(reads, 0)
    assert.match((await invoke({ operation: 'bind', materialId: 'non-null-disallowed' })).text, /Invalid fixed context/); assert.equal(reads, 0)
    assert.match((await invoke({ operation: 'bind', materialId: null, acknowledgedToken: null, acknowledgements: null })).text, /materials/)
    assert.match((await invoke({ operation: 'bind' })).text, /materials/)
    const binary = await invoke({ operation: 'read', materialId: 'pdf' }); assert.match(binary.text, /binary material needs/); assert.equal(binary.text.includes('never-expose'), false); assert.equal(binary.text.includes('/private/material'), false)
  } finally { await reader.close() }
})

caseTest('initial preparation carries the exact scope, fixed node basis and usable CLI locators', { category: 'unit', reason: 'Checks project, task and node prompt data and exact command arguments without claiming native model execution.' }, () => {
  const owner = { adapterId: 'chrys', instanceId: '/native/instance', environment: 'local' as const }
  const intent: WorkLaunchIntent = { contractVersion: 1, requestId: 'request', projectId: 'project', business: { componentId: 'team-collaboration', purpose: 'discuss', objects: [] }, owner, directory: { bindingId: 'binding', expectedRevision: 1 }, configuration: {}, mode: { kind: 'new' } }
  const context: WorkContext = { summary: '项目：演示项目。先了解任务进展。', details: 'Project scope; no task or node was selected.', sources: [], basis: [], guidance: [], skills: [], reads: [], returns: [] }
  const parse = (text: string) => JSON.parse(text)
  const project = parse(workPreparationContext({ intent, context, componentId: 'team-collaboration', cliCommand: '/private/teams cli' }))
  assert.equal(project.projectId, 'project'); assert.deepEqual(project.business.objects, [])
  const visible = workPreparationPrompt({ intent, context, componentId: 'team-collaboration', cliCommand: '/private/teams cli' })
  assert.equal(visible, context.summary); assert.doesNotMatch(visible, /request|componentId|projectId|Project scope|private|\[\]/); assert.equal(project.context.details, context.details)
  assert.deepEqual(project.readCurrentContextArgv, ['/private/teams cli', 'business', 'agent-work', 'context', '--json', '--input', '{"requestId":"request","componentId":"team-collaboration"}'])
  const task = parse(workPreparationContext({ intent: { ...intent, business: { ...intent.business, objects: [{ type: 'task', id: 'task-1' }] } }, context: { ...context, summary: 'Task task-1; requirement revision 3; progress entry 1.' }, componentId: 'team-collaboration', cliCommand: '/cli' }))
  assert.equal(task.business.objects[0].id, 'task-1'); assert.match(task.context.summary, /requirement revision 3/)
  const plan: ContextPackagePlan = { projectId: 'project', directory: { bindingId: 'binding', expectedRevision: 1 }, owner, configuration: {}, manifest: { contractVersion: 1, packageId: 'package', version: 'v1', inlineContext: { version: 'v1', value: { projectId: 'project', taskId: 'task-1', nodeId: 'node-1', roundId: 'round-2', requirementRevision: 3, flowRevision: 4, requirement: { goal: 'Review' } } }, materials: [{ id: 'source', version: 'v2', sha256: 'a'.repeat(64), bytes: 4, mediaType: 'application/json', required: true, reference: { id: 'source' } }] } }
  const node = parse(packagePreparationContext({ requestId: 'request', componentId: 'team-collaboration', cliCommand: '/cli', cwd: '/work', sessionId: 'native-1', plan }))
  assert.equal(node.manifest.inlineContext.value.roundId, 'round-2'); assert.equal(node.manifest.inlineContext.value.flowRevision, 4)
  const visibleNode = packagePreparationPrompt({ requestId: 'request', componentId: 'team-collaboration', cliCommand: '/cli', cwd: '/work', sessionId: 'native-1', plan })
  assert.match(visibleNode, /Review/); assert.doesNotMatch(visibleNode, /round-2|task-1|flowRevision|native-1|sha256|read_fixed_context/)
  assert.equal(node.materials[0].sha256, 'a'.repeat(64)); assert.equal(node.materials[0].readArgv[0], '/cli')
  for (const argv of [node.reader.bindArgv, node.reader.readInlineArgv, node.reader.confirmArgv, ...node.materials.map((item: { readArgv: string[] }) => item.readArgv)] as string[][]) {
    assert.deepEqual(argv.slice(0, 5), ['/cli', 'business', 'agent-work', 'context-package', '--json'])
    assert.equal(argv.filter(value => value === '--json').length, 1)
  }
  const bind = JSON.parse(node.reader.bindArgv.at(-1)); assert.equal(bind.source.sessionId, 'native-1'); assert.equal(bind.source.cwd, '/work')
  assert.throws(() => workPreparationPrompt({ intent, context: { ...context, summary: 'x'.repeat(263_000) }, componentId: 'team-collaboration', cliCommand: '/cli' }), /size limit/)
})

caseTest('explicitly reviewing an incomplete context keeps its original identity and unknown state', { category: 'unit', reason: 'Verifies review is user initiated, permission checked, and never treated as a completed or repeated native preparation.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'context-review-'))), authority = { subject: 'alice', serviceBinding: 'https://teams.example/', deviceId: 'device' }
  const plan: ContextPackagePlan = { projectId: 'project', directory: { bindingId: 'binding', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: 'iCode', environment: 'local' }, configuration: {}, manifest: { contractVersion: 1, packageId: 'package', version: 'v1', inlineContext: { version: 'v1', value: { nodeId: 'node', roundId: 'round' } }, materials: [] } }
  let allowed = true, loads = 0, reviews = 0
  const observation = (requestId: string, manifestSha256: string) => ({ requestId, manifestSha256, context: 'unknown' as const, start: 'unknown' as const, native: { sessionId: 'native', cwd: root }, nativePreparation: { stage: 'attention' as const, diagnostic: 'approval required' } })
  const packages = new ContextPackages(root, { authorize: async () => { if (!allowed) throw new Error('revoked'); return authority }, directory: async () => root, content: async () => { throw new Error('unexpected content') }, capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli', nativePreparation: true }),
    load: async input => { loads++; return observation(input.requestId, input.manifestSha256) }, get: async input => observation(input.requestId, input.manifestSha256),
    review: async input => { reviews++; return { ...observation(input.requestId, input.manifestSha256), nativeReview: { status: 'opened' } } } })
  const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }, requestId = 'request'
  try {
    await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    const first = await packages.call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority)
    assert.equal(first.nativePreparation?.stage, 'attention'); assert.equal(first.start, 'unknown')
    allowed = false; await assert.rejects(packages.call('team-collaboration', { action: 'context.get', requestId, expectedAuthority, review: true }, authority), /revoked/); assert.equal(reviews, 0)
    allowed = true; const reviewed = await packages.call('team-collaboration', { action: 'context.get', requestId, expectedAuthority, review: true }, authority)
    assert.equal(reviewed.nativeReview?.status, 'opened'); assert.equal(reviewed.native?.sessionId, 'native'); assert.equal(reviewed.start, 'unknown'); assert.equal(reviewed.context, 'awaiting-read'); assert.equal(loads, 1); assert.equal(reviews, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('binary material is privately delivered and requires explicit acknowledgement of unchanged bytes', { category: 'unit', reason: 'Exercises the fixed-context reader with actual binary files, authorization changes and durable acknowledgement; a reader statement is not proof of model comprehension.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'context-binary-'))), bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff, 0x80]), sha256 = createHash('sha256').update(bytes).digest('hex')
  const authority = { subject: 'recipient', serviceBinding: 'https://teams.example/', deviceId: 'device' }, expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
  const owner = { adapterId: 'chrys', instanceId: 'native-instance', environment: 'local' as const }, source = { sessionId: 'native-1', cwd: root, owner }
  const plan: ContextPackagePlan = { projectId: 'project', directory: { bindingId: 'binding', expectedRevision: 1 }, owner, configuration: {}, manifest: { contractVersion: 1, packageId: 'package', version: 'v1', inlineContext: { version: 'task-r1', value: { taskId: 'task', nodeId: 'node' } }, materials: [{ id: 'pdf', version: 'v2', sha256, bytes: bytes.length, mediaType: 'application/pdf', required: true, reference: { id: 'pdf-v2' } }] } }
  let allowed = true
  const ports: ContextPackagePorts = { authorize: async () => { if (!allowed) throw new Error('revoked'); return authority }, directory: async () => root, content: async () => ({ bytes: bytes.length, sha256, body: (async function* () { yield bytes })() }), capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli' }),
    load: async input => ({ requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'started', native: { sessionId: source.sessionId, cwd: root } }), get: async () => { throw new Error('unexpected reconciliation') }, verifyNative: async (_, native) => { assert.deepEqual(native, { sessionId: source.sessionId, cwd: root }) } }
  const packages = new ContextPackages(root, ports); let requestId = 'request'
  const entry = (input: Record<string, unknown>) => packages.entry({ componentId: 'team-collaboration', requestId, source, ...input } as Parameters<ContextPackages['entry']>[0], authority) as Promise<any>
  try {
    let receipt = await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    while (receipt.preparation === 'preparing') receipt = await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    receipt = await packages.call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority)
    assert.equal(receipt.context, 'awaiting-read'); assert.equal(receipt.association.status, 'not-linked')
    const bound = await entry({ operation: 'bind' }); assert.deepEqual(bound.materials.map((v: { id: string }) => v.id), ['business-context', 'pdf'])
    const inline = await entry({ operation: 'read', materialId: 'business-context' }); await entry({ operation: 'read', materialId: 'business-context', acknowledgedToken: inline.acknowledge })
    const file = await entry({ operation: 'read', materialId: 'pdf' }); assert.equal(file.complete, false); assert.equal(file.sha256, sha256); assert.deepEqual(await readFile(file.localFile), bytes)
    await assert.rejects(entry({ operation: 'confirm' }), /acknowledge every page/)
    await assert.rejects(entry({ operation: 'read', materialId: 'pdf', acknowledgedToken: 'wrong' }), /acknowledgement does not match/)
    allowed = false; await assert.rejects(entry({ operation: 'read', materialId: 'pdf', acknowledgedToken: file.acknowledge }), /revoked/); allowed = true
    const finished = await entry({ operation: 'read', materialId: 'pdf', acknowledgedToken: file.acknowledge }); assert.equal(finished.complete, true)
    const confirmed = await entry({ operation: 'confirm' }); assert.equal(confirmed.context, 'loaded'); assert.equal(confirmed.loadingEvidence, 'business-cli-read-confirmation'); assert.equal(confirmed.association.status, 'not-linked')
    requestId = 'tamper'
    receipt = await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    while (receipt.preparation === 'preparing') receipt = await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    await packages.call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority); await entry({ operation: 'bind' })
    const other = await entry({ operation: 'read', materialId: 'pdf' })
    await writeFile(other.localFile, Buffer.alloc(bytes.length)); await assert.rejects(entry({ operation: 'read', materialId: 'pdf', acknowledgedToken: other.acknowledge }), /digest-mismatch/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('generated handoff commands run through the actual CLI and acknowledge every fixed page before linking', { category: 'unit', reason: 'Runs the production CLI against a local protocol fixture and the real context reader; native identity verification remains an explicit test port.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'context-cli-'))), artifact = join(root, 'agent-management.json')
  const packed = await packAgentManagement(declaredVersions.components['agent-management'], artifact), authority = { subject: 'recipient', serviceBinding: 'https://teams.example/', deviceId: 'device' }, expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
  const execution = await packAgentExecution(declaredVersions.components['agent-execution'], join(root, 'agent-execution.json'))
  const owner = { adapterId: 'chrys', instanceId: 'native-instance', environment: 'local' as const }, source = { sessionId: 'native-1', cwd: root, owner }, requestId = 'request'
  const bytes = Buffer.from('材料🙂'.repeat(12_000)), sha256 = createHash('sha256').update(bytes).digest('hex')
  const plan: ContextPackagePlan = { projectId: 'project', directory: { bindingId: 'binding', expectedRevision: 1 }, owner, configuration: {}, manifest: { contractVersion: 1, packageId: 'package', version: 'v1', inlineContext: { version: 'task-r1', value: { taskId: 'task', nodeId: 'node', roundId: 'round', requirementRevision: 4 } }, materials: [{ id: 'long-text', version: 'v2', sha256, bytes: bytes.length, mediaType: 'text/plain', required: true, reference: { id: 'long-text-v2' } }] } }
  const packages = new ContextPackages(root, { authorize: async () => authority, directory: async () => root, content: async () => ({ bytes: bytes.length, sha256, body: (async function* () { yield bytes })() }), capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli' }), load: async input => ({ requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'started', native: { sessionId: source.sessionId, cwd: root } }), get: async () => { throw new Error('unexpected reconciliation') }, verifyNative: async (_, native) => { assert.deepEqual(native, { sessionId: source.sessionId, cwd: root }) } })
  const command = packed.manifest.cliCommands!.find(item => item.id === 'context-package')!
  const workCommand = execution.manifest.cliCommands!.find(item => item.id === 'work-context')!
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    try {
      if (req.headers.authorization !== 'Bearer fixture') { res.statusCode = 401; res.end(JSON.stringify({ error: 'unauthorized' })); return }
      if (req.url === '/api/cli/commands') { res.end(JSON.stringify({ commands: [{ componentId: 'agent-management', componentVersion: packed.manifest.version, ...command }, { componentId: 'agent-execution', componentVersion: execution.manifest.version, ...workCommand }] })); return }
      if (req.url !== '/api/cli/execute') { res.statusCode = 404; res.end('{}'); return }
      let raw = ''; for await (const chunk of req) raw += chunk
      const input = JSON.parse(raw)
      if (input.componentId === 'agent-execution' && input.commandId === 'work-context') { res.end(JSON.stringify({ result: { status: 'ok', value: JSON.parse(input.values.input) } })); return }
      assert.equal(input.componentId, 'agent-management'); assert.equal(input.commandId, 'context-package')
      const locator = JSON.parse(input.values.input); assert.equal(input.values['operation-id'], locator.requestId)
      res.end(JSON.stringify({ result: { status: 'ok', value: await packages.entry(locator, authority) } }))
    } catch (error) { res.end(JSON.stringify({ result: { status: 'rejected', error: { code: 'test-error', message: error instanceof Error ? error.message : String(error) } } })) }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Fixture server unavailable')
  const cli = promisify(execFile), execute = async (argv: string[]) => {
    assert.equal(argv.filter(value => value === '--json').length, 1, 'generated Agent argv must select the structured envelope without test-side repair')
    const result = await cli(process.execPath, ['--import', 'tsx', join(process.cwd(), 'framework/client/cli/src/index.ts'), ...argv.slice(1)], { env: { ...process.env, ICODE_CORE_URL: `http://127.0.0.1:${address.port}`, ICODE_LOCAL_CREDENTIAL: 'fixture', ICODE_DATA_DIR: root }, maxBuffer: 1024 * 1024 })
    return JSON.parse(result.stdout).value
  }
  try {
    const workIntent: WorkLaunchIntent = { contractVersion: 1, requestId, projectId: 'project', business: { componentId: 'team-collaboration', purpose: 'project-stage', objects: [] }, owner, directory: plan.directory, configuration: {}, mode: { kind: 'new' } }
    const workContext: WorkContext = { summary: 'Project discussion', sources: [], basis: [], guidance: [], skills: [], reads: [], returns: [] }
    const projectPrompt = workPreparationContext({ intent: workIntent, context: workContext, componentId: 'team-collaboration', cliCommand: '/fixture/teams' })
    const projectHandoff = JSON.parse(projectPrompt)
    assert.deepEqual(await execute(projectHandoff.readCurrentContextArgv), { requestId, componentId: 'team-collaboration' })
    let receipt = await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    while (receipt.preparation === 'preparing') receipt = await packages.call('team-collaboration', { action: 'context.prepare', requestId, expectedAuthority, plan }, authority)
    receipt = await packages.call('team-collaboration', { action: 'context.load', requestId, expectedAuthority }, authority)
    assert.equal(receipt.context, 'awaiting-read'); assert.equal(receipt.association.status, 'not-linked')
    const prompt = packagePreparationContext({ requestId, componentId: 'team-collaboration', cliCommand: '/fixture/teams', cwd: root, sessionId: source.sessionId, plan })
    const handoff = JSON.parse(prompt); const bound = await execute(handoff.reader.bindArgv)
    assert.deepEqual(bound.materials.map((item: { id: string }) => item.id), ['business-context', 'long-text'])
    let copied = '', inline = ''
    for (const material of bound.materials) {
      const argv = material.id === 'business-context' ? handoff.reader.readInlineArgv : handoff.materials.find((item: { id: string }) => item.id === material.id).readArgv
      let token: string | undefined
      for (;;) {
        const args = [...argv], locator = JSON.parse(args.at(-1)); if (token) locator.acknowledgedToken = token; args[args.length - 1] = JSON.stringify(locator)
        const page = await execute(args); if (material.id === 'long-text') copied += page.text; else inline += page.text
        if (page.complete) break
        token = page.acknowledge
      }
    }
    assert.equal(copied, bytes.toString('utf8')); assert.equal(JSON.parse(inline).requirementRevision, 4)
    const confirmed = await execute(handoff.reader.confirmArgv); assert.equal(confirmed.context, 'loaded'); assert.equal(confirmed.association.status, 'not-linked')
    const linked = await packages.call('team-collaboration', { action: 'context.link', requestId, expectedAuthority, associationId: 'explicit-business-link' }, authority)
    assert.equal(linked.association.status, 'linked')
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await rm(root, { recursive: true, force: true }) }
})

caseTest('context packages pin bytes and identity, preserve unknown load outcomes and require native ingestion evidence', { category: 'unit', reason: 'Isolated injected content and native ports verify durable coordination without claiming real native ingestion.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-context-'))), bytes = Buffer.from('完整共享上下文'), sha256 = createHash('sha256').update(bytes).digest('hex')
  let loads = 0, gets = 0, nativeEvidence = false
  const authority = { subject: 'recipient', serviceBinding: 'https://teams.example/business/a/', deviceId: 'device-1' }
  const plan: ContextPackagePlan = { projectId: 'project', directory: { bindingId: 'binding', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: 'recipient-instance', environment: 'local' }, configuration: {}, manifest: { contractVersion: 1, packageId: 'package', version: 'version-1', inlineContext: { version: 'task-revision-1', value: { requirement: 'Fixed current task requirements' } }, continuedFrom: { streamId: 'stream', sourceRevision: 2, checkpoint: 'checkpoint' }, materials: [{ id: 'source', version: 'version-1', sha256, bytes: bytes.length, mediaType: 'application/json', required: true, reference: { streamId: 'stream', version: 2 } }] } }
  const ports: ContextPackagePorts = {
    authorize: async () => authority, directory: async () => root,
    content: async () => ({ bytes: bytes.length, sha256, body: (async function* () { yield bytes.subarray(0, 5); yield bytes.subarray(5) })() }),
    capabilities: async () => ({ contextPackage: true }),
    load: async () => { loads++; throw new Error('response lost after native admission') },
    get: async input => { gets++; return { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'loaded', start: 'started', native: { sessionId: 'new-session', cwd: root }, ...(nativeEvidence ? { evidence: { kind: 'native-context-ack' as const, packageSha256: input.manifestSha256 } } : {}) } }
  }
  const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
  try {
    const packages = new ContextPackages(root, ports)
    const prepared = await packages.call('team-collaboration', { action: 'context.prepare', requestId: 'request', expectedAuthority, plan }, authority)
    assert.equal(prepared.preparation, 'prepared'); assert.equal(prepared.context, 'not-loaded'); assert.equal(prepared.start, 'not-started')
    await assert.rejects(packages.call('team-collaboration', { action: 'context.prepare', requestId: 'request', expectedAuthority, plan: { ...plan, manifest: { ...plan.manifest, version: 'other' } } }, authority), /request-conflict/)
    const unknown = await packages.call('team-collaboration', { action: 'context.load', requestId: 'request', expectedAuthority }, authority)
    assert.equal(unknown.context, 'unknown'); assert.equal(loads, 1)
    const unverified = await new ContextPackages(root, ports).call('team-collaboration', { action: 'context.load', requestId: 'request', expectedAuthority }, authority)
    assert.equal(unverified.context, 'unknown'); assert.equal(loads, 1); assert.equal(gets, 1)
    nativeEvidence = true
    const loaded = await packages.call('team-collaboration', { action: 'context.get', requestId: 'request', expectedAuthority }, authority)
    assert.equal(loaded.context, 'loaded'); assert.equal(loaded.association.status, 'not-linked'); assert.equal(loads, 1)
    const linked = await packages.call('team-collaboration', { action: 'context.link', requestId: 'request', expectedAuthority, associationId: 'business-association' }, authority)
    assert.deepEqual(linked.association, { status: 'linked', id: 'business-association' })
    await assert.rejects(packages.call('team-collaboration', { action: 'context.get', requestId: 'request', expectedAuthority }, { ...authority, deviceId: 'device-2' }), /Invalid context package plan/)
    await assert.rejects(packages.call('team-collaboration', { action: 'context.get', requestId: 'request', expectedAuthority }, { ...authority, serviceBinding: 'https://teams.example/business/b/' }), /authority mismatch/)
    const bad = new ContextPackages(root, { ...ports, content: async () => ({ bytes: bytes.length, sha256, body: (async function* () { yield Buffer.alloc(bytes.length) })() }) })
    const failed = await bad.call('team-collaboration', { action: 'context.prepare', requestId: 'bad-digest', expectedAuthority, plan }, authority)
    assert.equal(failed.preparation, 'failed'); assert.match(failed.diagnostic!, /digest-mismatch/)
    await assert.rejects(bad.call('team-collaboration', { action: 'context.load', requestId: 'bad-digest', expectedAuthority }, authority), /content-missing/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest(
  'native coordinator rejects environment and instance ownership before adapter side effects',
  {
    category: 'unit',
    reason:
      'Envelope authorization contract is tested with a counted peer boundary; no native execution is claimed.'
  },
  async () => {
    const { root, plugin } = await fixture(),
      ctx = new Context(),
      telemetry = setupTelemetry({ serviceName: 'guard', enabled: false })
    telemetry.provide(ctx)
    try {
      await ctx.plugin(plugin)
      const service = ctx.get('agent-execution') as any
      let calls = 0
      const peer = async () => {
        calls++
        throw new Error('must not call')
      }
      for (const owner of [
        { adapterId: 'codex', instanceId: 'wrong', environment: 'local' },
        { adapterId: 'codex', instanceId: 'native', environment: 'ssh' }
      ])
        await assert.rejects(
          service.call(
            {
              action: 'native.call',
              owner,
              installation: { id: 'native' },
              command: { action: 'native.create', cwd: '/cwd' }
            },
            peer
          ),
          /ownership|environment/i
        )
      assert.equal(calls, 0)
    } finally {
      await ctx.fiber.dispose()
      await telemetry.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  }
)

caseTest('batched inline bind and confirm reduce lock, authorize, and verifyNative calls while keeping token and revocation checks strict', {
  category: 'unit',
  reason: 'Directly exercises ContextPackages bindInline and confirmBatch callbacks across happy path, revoked permission, and forged acknowledgement token rejection.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-batch-read-')))
  const authority = { subject: 'alice', serviceBinding: 'https://teams.test/', deviceId: 'device' }
  const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
  const owner = { adapterId: 'chrys', instanceId: 'instance', environment: 'local' as const }
  const source = { sessionId: 'native-batch', cwd: root, owner }
  const extraText = Buffer.from('补充材料内容'), extraSha = createHash('sha256').update(extraText).digest('hex')
  const plan: ContextPackagePlan = {
    projectId: 'project', owner, configuration: {}, directory: { bindingId: 'binding', expectedRevision: 1 },
    manifest: {
      contractVersion: 1, packageId: 'pkg', version: 'v1',
      inlineContext: { version: 'v1', value: { taskId: 'task', goal: 'Short inline context' } },
      materials: [{ id: 'extra', version: 'v1', sha256: extraSha, bytes: extraText.length, mediaType: 'text/plain', required: true, reference: { id: 'extra' } }],
    },
  }
  let allowed = true, authorizeCalls = 0, verifyCalls = 0
  const ports: ContextPackagePorts = {
    authorize: async () => { authorizeCalls++; if (!allowed) throw new Error('revoked'); return authority },
    directory: async () => root,
    content: async () => ({ bytes: extraText.length, sha256: extraSha, body: (async function* () { yield extraText })() }),
    builtinBasis: async () => [],
    capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli', nativePreparation: true }),
    verifyNative: async () => { verifyCalls++ },
    load: async input => {
      const obs = { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown' as const, start: 'unknown' as const, native: { sessionId: source.sessionId, cwd: root }, nativePreparation: { stage: 'created' as const } }
      await input.callbacks!.checkpoint(obs, { skipAuthorize: true })
      const base = { componentId: 'team-collaboration', requestId: input.requestId, source }
      const authBeforeBind = authorizeCalls, verifyBeforeBind = verifyCalls
      const bound = await input.callbacks!.bindInline!(base, () => true)
      assert.equal(bound.inline, true)
      assert.equal(bound.pages?.length, 2)
      assert.equal(authorizeCalls - authBeforeBind, 1, 'bindInline must authorize once across bind + 2 reads')
      assert.equal(verifyCalls - verifyBeforeBind, 1, 'bindInline must verifyNative once across bind + 2 reads')

      const tokens = Object.fromEntries((bound.pages as Array<{ materialId: string; acknowledge?: string }>).map(p => [p.materialId, p.acknowledge!]))
      await assert.rejects(input.callbacks!.confirmBatch!(base, { ...tokens, extra: 'forged' }), /acknowledgement does not match/)
      allowed = false
      await assert.rejects(input.callbacks!.confirmBatch!(base, tokens), /revoked/)
      allowed = true

      const authBeforeConfirm = authorizeCalls, verifyBeforeConfirm = verifyCalls
      const confirmed = await input.callbacks!.confirmBatch!(base, tokens)
      assert.equal(confirmed.context, 'loaded')
      assert.equal(confirmed.loadingEvidence, 'business-cli-read-confirmation')
      assert.equal(authorizeCalls - authBeforeConfirm, 1, 'confirmBatch must authorize once across 2 acks + confirm')
      assert.equal(verifyCalls - verifyBeforeConfirm, 1, 'confirmBatch must verifyNative once across 2 acks + confirm')
      return { ...obs, start: 'started', nativePreparation: { stage: 'opened' } }
    },
    get: async () => { throw new Error('unexpected reconcile') },
  }
  try {
    const packages = new ContextPackages(root, ports)
    let prep = await packages.call('team-collaboration', { action: 'context.prepare', requestId: 'batch-1', expectedAuthority, plan }, authority)
    while (prep.preparation === 'preparing') prep = await packages.call('team-collaboration', { action: 'context.prepare', requestId: 'batch-1', expectedAuthority, plan }, authority)
    const loaded = await packages.call('team-collaboration', { action: 'context.load', requestId: 'batch-1', expectedAuthority }, authority)
    assert.equal(loaded.context, 'loaded')
    assert.equal(loaded.start, 'started')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ContextPackages records structured diagnosticCode=basis-changed on drift failures and clears it on unrelated failures', {
  category: 'unit',
  reason: 'Verifies ContextPackages propagates structured error.code=basis-changed from native reconciliation onto the persisted receipt without masking non-drift errors.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'context-basis-code-')))
  const authority = { subject: 'alice', serviceBinding: 'https://teams.test/', deviceId: 'device' }
  const expectedAuthority = { subject: authority.subject, serviceBinding: authority.serviceBinding }
  const owner = { adapterId: 'chrys', instanceId: 'instance', environment: 'local' as const }
  const plan: ContextPackagePlan = {
    projectId: 'project', owner, configuration: {}, directory: { bindingId: 'binding', expectedRevision: 1 },
    manifest: {
      contractVersion: 1, packageId: 'pkg', version: 'v1',
      inlineContext: { version: 'v1', value: { taskId: 'task', goal: 'Short inline context' } },
      materials: [],
    },
  }
  let mode: 'drift' | 'transient' = 'drift'
  const ports: ContextPackagePorts = {
    authorize: async () => authority,
    directory: async () => root,
    capabilities: async () => ({ contextPackage: true, mechanism: 'business-cli' as const, nativePreparation: true }),
    builtinBasis: async () => [],
    content: async () => { throw new Error('unexpected remote download') },
    load: async () => {
      throw Object.assign(new Error('Selected Claude Code role or model changed during preparation'), { code: 'basis-changed' })
    },
    get: async () => {
      if (mode === 'drift') throw Object.assign(new Error('Official guidance changed before preparation'), { code: 'basis-changed' })
      throw new Error('temporary transport timeout')
    },
  }
  try {
    const packages = new ContextPackages(root, ports)
    const prepared = await packages.call('team-collaboration', { action: 'context.prepare', requestId: 'drift-1', expectedAuthority, plan }, authority)
    assert.equal(prepared.preparation, 'prepared')

    const failedLoad = await packages.call('team-collaboration', { action: 'context.load', requestId: 'drift-1', expectedAuthority }, authority)
    assert.equal(failedLoad.start, 'unknown')
    assert.equal(failedLoad.diagnostic, 'Selected Claude Code role or model changed during preparation')
    assert.equal(failedLoad.diagnosticCode, 'basis-changed')

    const reconciledDrift = await packages.call('team-collaboration', { action: 'context.get', requestId: 'drift-1', expectedAuthority }, authority)
    assert.equal(reconciledDrift.diagnostic, 'Official guidance changed before preparation')
    assert.equal(reconciledDrift.diagnosticCode, 'basis-changed')

    mode = 'transient'
    const reconciledTransient = await packages.call('team-collaboration', { action: 'context.get', requestId: 'drift-1', expectedAuthority }, authority)
    assert.equal(reconciledTransient.diagnostic, 'temporary transport timeout')
    assert.equal(reconciledTransient.diagnosticCode, undefined, 'non-drift error must clear stale basis-changed diagnosticCode')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
