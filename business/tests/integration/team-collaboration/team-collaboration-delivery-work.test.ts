// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deliveryWorkflowProvider } from '../../../domain/team-collaboration/src/service/delivery/workflow.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import type { MissionWork } from '../../../domain/team-collaboration/contracts/mission.js'
import { readFile, lstat, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WorkLaunchCoordinator } from '../../../foundation/agent-execution/src/client/work-launch.js'
import { AgentAdapterRegistry } from '../../../foundation/agent-execution/contracts/adapter-registry.js'
import type { WorkLaunchCommand, WorkLaunchAuthority } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { collaborationWork } from '../../../domain/team-collaboration/src/client/work-launch.js'
import { attachDeliverySession } from '../../../domain/team-collaboration/src/client/delivery-session.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { DeliveryCommand } from '../../../domain/team-collaboration/contracts/commands.js'
import type { DeliveryWorkMaterial, OperationReceipt, TaskSessionAssociation } from '../../../domain/team-collaboration/contracts/contract.js'
import type { WorkLaunchIntent, WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'

const taskId = '00000000-0000-4000-8000-000000000001'
const selection = { kind: 'task-node' as const, projectId: 'project-one', taskId, nodeId: 'code' }
const material: DeliveryWorkMaterial = { contractVersion: 1, authority: { subject: 'alice' }, ...selection, guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }, adoptedBasis: null, summary: 'Prepare this exact task node', contextAction: { action: 'context.get', projectId: selection.projectId, taskId, nodeId: 'code' }, agreementRevision: 5, workflowRevision: 4, currentBasis: { agreementRevision: 5, workflowRevision: 4, specification: { provider: 'collaboration-workflow', kind: 'standard', id: 'code', version: '1.0.0', digest: 'b'.repeat(64) }, inputs: [] }, resultActions: ['result.validate', 'result.submit', 'operation.get'] }
const receipt = (intent?: WorkLaunchIntent): WorkLaunchReceipt => ({
  contractVersion: 1, requestId: intent?.requestId ?? 'request-first', authority: { subject: 'alice', serviceBinding: 'https://teams.example/' }, localReference: { requestId: intent?.requestId ?? 'request-first', clientNodeId: 'client-one' },
  intent: intent ?? { contractVersion: 1, requestId: 'request-first', projectId: selection.projectId, business: { componentId: 'team-collaboration', objects: [{ type: 'task', id: taskId }, { type: 'node', id: 'code' }], purpose: 'task-node' }, directory: { bindingId: 'binding-one', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: '/local/icode', environment: 'local' }, configuration: {}, mode: { kind: 'new' } },
  context: { summary: 'Original staging', sources: [{ componentId: 'team-collaboration', kind: 'task-agreement', id: taskId, revision: { kind: 'object-revision', value: 1 } }, { componentId: 'team-collaboration', kind: 'task-workflow', id: taskId, revision: { kind: 'object-revision', value: 1 } }], basis: [], guidance: [], reads: [], returns: [], skills: [] },
  requestSha256: 'c'.repeat(64), createdAt: '2026-10-21T00:00:00Z', updatedAt: '2026-10-21T00:00:00Z', preparation: 'ready', skills: [], launch: 'confirmed',
  native: { adapterId: 'chrys', instanceId: '/local/icode', environment: 'local', sessionId: 'full-native-session-one', cwd: '/local/project' },
  materials: { sha256: 'd'.repeat(64), delivery: 'composer-staged', submitted: 'unverified', read: 'unverified', adopted: 'unverified', composerCurrent: 'unverified' }, association: { status: 'not-recorded' }, diagnostics: [],
})
caseTest('collaboration work authorizes the exact node before the management facade and preserves original selections', { category: 'unit', reason: 'Client composition contract only: typed peer fixtures assert target, caller-owned materials and zero launch calls after authorization failure; native launch interoperability is separate.' }, async () => {
  const calls: unknown[] = []
  const call: CallClientPlugin = async (target, raw) => {
    checkpoint.equal(target, 'agent-management'); calls.push(raw)
    const command = raw as { action: string; intent?: WorkLaunchIntent }
    return { ...receipt(command.intent), preparation: 'blocked', launch: 'not-started', native: undefined }
  }
  const input = { action: 'collaboration.work.prepare' as const, selection, requestId: 'new-request', directory: { bindingId: 'binding-one', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: '/local/icode', environment: 'local' as const }, configuration: {}, mode: { kind: 'new' as const } }
  await checkpoint.rejects(collaborationWork(input, call, async () => { throw new Error('current node permission denied') }, 'https://teams.example'), /permission denied/)
  checkpoint.deepEqual(calls, [])
  await collaborationWork(input, call, async command => command.action === 'delivery.session.list' ? { sessions: [] } : { material }, 'https://teams.example')
  const prepared = calls[0] as { action: string; expectedAuthority: WorkLaunchAuthority; intent: WorkLaunchIntent; context: { basis: unknown[]; sources: unknown[]; reads: unknown[]; skills: unknown[] } }
  checkpoint.deepEqual(prepared.expectedAuthority, { subject: 'alice', serviceBinding: 'https://teams.example/' })
  checkpoint.equal(prepared.action, 'work.prepare'); checkpoint.equal(prepared.intent.business.componentId, 'team-collaboration')
  checkpoint.deepEqual(prepared.intent.business.objects, [{ type: 'task', id: taskId }, { type: 'node', id: 'code' }])
  checkpoint.deepEqual(prepared.context.basis, [], 'launch does not invent an input adoption')
  checkpoint.deepEqual(prepared.context.skills, [], 'node preparation never introduces a repository or specialized Skill dependency')
  checkpoint.equal(prepared.context.sources.length, 2); checkpoint.equal(prepared.context.reads.length, 1)
  const count = calls.length
  await checkpoint.rejects(collaborationWork({ action: 'collaboration.work.start', selection, requestId: 'request-first' }, call, async command => command.action === 'delivery.session.authority'
    ? { subject: 'alice', projectId: selection.projectId, taskId, nodeId: 'code' } : { sessions: [] }, 'https://teams.example'), /indexed before start/)
  checkpoint.equal(calls.length, count, 'an unindexed request cannot reach the native start boundary')
})
caseTest('task session attachment preserves historical basis and a stable association and keeps native identity local', { category: 'unit', reason: 'Client attachment contract validates actual requested peer actions and minimized payloads using explicit receipt fixtures; shared persistence has a PostgreSQL flow and native confirmation needs separate E integration.' }, async () => {
  const original = receipt(); original.association = { status: 'saved', id: 'association-one' }
  const continued = receipt({ ...original.intent, requestId: 'request-continued', mode: { kind: 'continue', receiptId: original.requestId, associationId: 'association-one' } })
  const calls: string[] = []; const recorded: Array<Extract<DeliveryCommand, { action: 'delivery.session.record' }>> = []
  const indexed: TaskSessionAssociation[] = []
  let failAcknowledgement = true
  const call: CallClientPlugin = async (target, raw) => {
    checkpoint.equal(target, 'agent-management')
    const command = raw as { action: string; requestId: string; expectedAuthority: WorkLaunchAuthority }; calls.push(command.action)
    checkpoint.deepEqual(command.expectedAuthority, { subject: 'alice', serviceBinding: 'https://teams.example/' })
    if (command.action === 'work.get') return command.requestId === original.requestId ? original : continued
    if (command.action === 'work.association') {
      if (failAcknowledgement) throw new Error('acknowledgement transport failed')
      return { ...continued, association: { status: 'saved', id: 'association-one' } }
    }
    throw new Error('attachment must not launch work')
  }
  const input = { action: 'delivery.session.attach' as const, projectId: selection.projectId, taskId, nodeId: 'code', requestId: continued.requestId, operationId: 'attach-one' }
  const forward = async (command: DeliveryCommand) => {
    if (command.action === 'delivery.session.authority') return { subject: 'alice', projectId: selection.projectId, taskId, nodeId: 'code' }
    if (command.action === 'delivery.session.list') return { sessions: [] }
    if (command.action === 'delivery.session.report') return { contractVersion: 1, operationId: command.operationId, projectId: command.projectId, taskId: command.taskId, state: 'succeeded', result: { association: { ...indexed[0], reports: [command.report] } } }
    checkpoint.equal(command.action, 'delivery.session.record')
    if (command.action !== 'delivery.session.record') throw new Error('unexpected forward')
    recorded.push(command)
    const association: TaskSessionAssociation = { associationId: 'association-one', actorId: 'alice', nodeId: 'code', createdAt: original.createdAt, reports: [], attempts: [{ requestId: command.requestId, requestDigest: command.requestDigest, materialsDigest: command.materialsDigest, localReference: command.localReference, mode: command.mode, agreementRevision: command.agreementRevision, workflowRevision: command.workflowRevision, launch: command.launch, launchAssociation: command.launchAssociation, observedAt: command.observedAt, evidence: 'client-reported', createdAt: continued.createdAt }] }
    indexed[0] = association
    return { contractVersion: 1, operationId: command.operationId, action: command.action, projectId: command.projectId, taskId: command.taskId, state: 'succeeded', result: { association }, createdAt: continued.createdAt } satisfies OperationReceipt
  }
  checkpoint.equal((await attachDeliverySession(input, call, forward, 'https://teams.example')).state, 'partial')
  checkpoint.equal(recorded[0]?.agreementRevision, 1); checkpoint.equal(recorded[0]?.workflowRevision, 1)
  checkpoint.equal(JSON.stringify(recorded[0]).includes('native'), false); checkpoint.equal(JSON.stringify(recorded[0]).includes('/local/'), false)
  checkpoint.deepEqual(recorded[0]?.localReference, continued.localReference)
  failAcknowledgement = false
  checkpoint.equal((await attachDeliverySession(input, call, forward, 'https://teams.example')).state, 'succeeded')
  checkpoint.equal(calls.some(action => action === 'work.start' || action === 'work.prepare'), false)
  calls.length = 0
  await checkpoint.rejects(attachDeliverySession(input, call, async () => { throw new Error('permission revoked') }, 'https://teams.example'), /permission revoked/)
  checkpoint.deepEqual(calls, [])
})

caseTest('task work passes the authorized account and full binding into the production E guard before any work is persisted', { category: 'unit', reason: 'Deterministic client handoff plus production coordinator authority guard, with explicit project authority ports; no native launch or real account-service integration is claimed.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-authority-'))
  let currentSubject = 'alice', unexpectedEffects = 0
  const configuration = { dataDir: root, businessUrl: 'https://teams.example/tenant-one', dispatch: { call: async (_target: string, value: unknown) => {
    const command = value as { action: string; projectId: string }
    if (command.action === 'launch.authority') return { contractVersion: 1, subject: currentSubject }
    unexpectedEffects++
    if (command.action === 'launch.project') return { contractVersion: 1, subject: currentSubject, project: { projectId: command.projectId }, permissions: { read: true } }
    throw new Error('directory and Skill effects must not occur after identity change')
  } } }
  const coordinator = new WorkLaunchCoordinator(configuration, new AgentAdapterRegistry([]))
  const input = { action: 'collaboration.work.prepare' as const, selection, requestId: 'authority-switch', directory: { bindingId: 'binding-one', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: '/local/icode', environment: 'local' as const }, configuration: {}, mode: { kind: 'new' as const } }
  const call: CallClientPlugin = async (target, raw) => {
    checkpoint.equal(target, 'agent-management')
    const command = raw as WorkLaunchCommand
    checkpoint.deepEqual(command.expectedAuthority, { subject: 'alice', serviceBinding: 'https://teams.example/tenant-one' })
    return coordinator.call('team-collaboration', command, [], async () => { unexpectedEffects++; throw new Error('native effects must not occur') })
  }
  try {
    await checkpoint.rejects(collaborationWork(input, call, async command => { if (command.action === 'delivery.session.list') return { sessions: [] }; currentSubject = 'bob'; return { material } }, configuration.businessUrl), /authorization changed/)
    checkpoint.equal(unexpectedEffects, 0)
    await checkpoint.rejects(lstat(join(root, 'work-launches')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
    currentSubject = 'alice'
    await checkpoint.rejects(collaborationWork(input, call, async command => { if (command.action === 'delivery.session.list') return { sessions: [] }; configuration.businessUrl = 'https://teams.example/tenant-two'; return { material } }, configuration.businessUrl), /service binding changed/)
    checkpoint.equal(unexpectedEffects, 0)
    await checkpoint.rejects(lstat(join(root, 'work-launches')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('release work exposes four concrete objectives and changed job kind cannot reuse an unindexed E request', { category: 'unit', reason: 'Client purpose composition is checked against the public mapping and the real E durable request guard; no F authorization or native launch is simulated as acceptance.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-objective-'))
  const intents: WorkLaunchIntent[] = []
  const purposes = {
    'plan-version': 'release.version-planning', 'prepare-release': 'release.release-preparation',
    'track-release': 'release.release-tracking', 'verify-feature': 'release.feature-verification',
  } as const
  const materialFor = (value: { projectId: string; versionId: string; featureId?: string; releaseId?: string }) => {
    const guidance = { id: 'teams-collaboration' as const, componentId: 'skill-teams-collaboration' }
    return { contractVersion: 1 as const, projectId: value.projectId, versionId: value.versionId, revision: 1,
      ...(value.featureId ? { featureId: value.featureId } : {}), ...(value.releaseId ? { releaseId: value.releaseId } : {}), summary: 'Selected version', guidance,
      contextAction: { action: 'release.context' as const, ...value, expectedVersionRevision: 1, guidance }, returnActions: ['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue'] }
  }
  const forward = async (value: unknown) => {
    const command = value as { action: string; projectId: string; versionId: string; featureId?: string; releaseId?: string }
    checkpoint.equal(command.action, 'release.context', 'blocked preparation must not save a business attempt or open native work')
    return { principal: { subject: 'alice' }, workMaterial: materialFor(command) }
  }
  const chosen = { directory: { bindingId: 'binding-one', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: '/local/icode', environment: 'local' as const }, configuration: {}, mode: { kind: 'new' as const }, association: { associationId: 'root-one', expectedRevision: 0 } }
  try {
    for (const jobKind of Object.keys(purposes) as Array<keyof typeof purposes>) {
      const selection = { kind: 'release' as const, projectId: 'project-one', versionId: 'version-one', jobKind,
        ...(['track-release', 'verify-feature'].includes(jobKind) ? { releaseId: 'published-one' } : {}), ...(jobKind === 'verify-feature' ? { featureId: 'feature-one' } : {}) }
      await collaborationWork({ action: 'collaboration.work.prepare', selection, requestId: `objective-${jobKind}`, ...chosen }, async (_target, input) => {
        const command = input as { intent: WorkLaunchIntent; context: { summary: string } }
        intents.push(command.intent); checkpoint.equal(command.intent.business.purpose, purposes[jobKind]); checkpoint.ok(command.context.summary.startsWith(`[${jobKind}] `))
        return { ...receipt(command.intent), preparation: 'blocked', launch: 'not-started', native: undefined }
      }, forward, 'https://teams.example')
    }
    checkpoint.equal(new Set(intents.map(intent => intent.business.purpose)).size, 4)
    const coordinator = new WorkLaunchCoordinator({ dataDir: root, businessUrl: 'https://teams.example', dispatch: { call: async (_target, input) => {
      const command = input as { action: string; projectId?: string }
      if (command.action === 'launch.authority') return { contractVersion: 1, subject: 'alice' }
      return { contractVersion: 1, subject: 'alice', project: { projectId: command.projectId }, permissions: { read: true } }
    } } }, new AgentAdapterRegistry([]))
    const call: CallClientPlugin = async (_target, input) => coordinator.call('team-collaboration', input as WorkLaunchCommand, [], async () => { throw new Error('no native effects expected') })
    const selection = { kind: 'release' as const, projectId: 'project-one', versionId: 'version-one', jobKind: 'plan-version' as const }
    await collaborationWork({ action: 'collaboration.work.prepare', selection, requestId: 'same-release-request', ...chosen }, call, forward, 'https://teams.example')
    await checkpoint.rejects(collaborationWork({ action: 'collaboration.work.prepare', selection: { ...selection, jobKind: 'prepare-release' }, requestId: 'same-release-request', ...chosen }, call, forward, 'https://teams.example'), /request-conflict/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Mission preparation retries keep the original request and unresolved attempts cannot spawn another preparation', {
  category:'unit',reason:'Exercises the client coordinator against explicit owner/receipt ports; it proves retry and uncertainty guards, not native-session interoperability.',
},async()=>{
  const {missionLaunch}=await import('../../../domain/team-collaboration/src/client/mission-work.js')
  const workId='00000000-0000-4000-8000-000000000021',intent='Retain the original work intent'
  const original=receipt({...receipt().intent,business:{componentId:'team-collaboration',purpose:'mission-work',objects:[{type:'mission',id:taskId},{type:'work',id:workId}]},supplement:intent})
  original.launch='not-started';original.preparation='blocked';delete original.native
  const work:MissionWork={projectId:selection.projectId,missionId:taskId,workId,actorId:'alice',revision:1,intent,attempts:[{requestId:original.requestId,requestDigest:original.requestSha256,localReference:original.localReference,mode:original.intent.mode,launch:original.launch,association:original.association,observedAt:original.updatedAt}]}
  const commands:WorkLaunchCommand[]=[]
  const manager:CallClientPlugin=async(_id,value)=>{const c=value as WorkLaunchCommand;commands.push(c);checkpoint.equal(c.action,'work.get');return original}
  const forward=async(c:any)=>{
    if(c.action==='mission.overview')return {subject:'alice',mission:{goal:'Current goal',sources:[]}}
    if(c.action==='mission.work.get')return {subject:'alice',work}
    throw new Error('Retry must not write or create another work')
  }
  const prepare={action:'mission.launch.prepare' as const,projectId:selection.projectId,missionId:taskId,workId,requestId:original.requestId,expectedRevision:0,intent,owner:original.intent.owner,directory:original.intent.directory,configuration:original.intent.configuration,mode:{kind:'new' as const}}
  const replay=await missionLaunch(prepare,manager,forward,'https://teams.example') as {work:{workId:string}}
  checkpoint.equal(replay.work?.workId,workId);checkpoint.deepEqual(commands.map(c=>c.action),['work.get'])
  await checkpoint.rejects(missionLaunch({...prepare,configuration:{role:'different'}},manager,forward,'https://teams.example'),/configuration changed/)
  work.attempts[0].launch='unknown'
  const count=commands.length
  await checkpoint.rejects(missionLaunch({...prepare,requestId:'replacement',expectedRevision:1},manager,forward,'https://teams.example'),/original Mission work request/)
  checkpoint.equal(commands.length,count)
})

caseTest('delivery context preserves node descriptions, configuration and completion requirements independently of Skills', { category: 'unit', reason: 'Production provider projection must retain the complete business work requirements returned to CLI consumers.' }, async () => {
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
  const validation = validateSource(source)
  checkpoint.equal(validation.valid, true)
  if (!validation.valid) return
  const { manifest } = validation
  const publication = { provider: 'collaboration-workflow', kind: 'template', id: manifest.id, version: '1.0.0', digest: manifest.manifestSha256 }
  const provider = deliveryWorkflowProvider(async (_target, raw) => {
    const command = raw as {action: string}
    if (command.action === 'template.read') return { contractVersion: 1, teamId: 'team-one', template: { id: manifest.id, version: '1.0.0' }, source, manifest }
    return validation
  }, async () => ({ project: { teamId: 'team-one' } }) as any)
  const workflow = await provider.workflow(selection.projectId, publication)
  const index = manifest.nodes.findIndex(node => node.id === 'develop')
  const node = workflow.nodes[index], standard = manifest.standards.find(item => item.id === manifest.nodes[index].standard.id)!
  checkpoint.equal(node.purpose, standard.purpose)
  checkpoint.deepEqual(node.outputDescriptions, { conclusion: standard.outputs.conclusion.description })
  checkpoint.deepEqual(node.guidance, standard.guidance)
  checkpoint.deepEqual(node.completionCriteria, standard.completion)
  checkpoint.deepEqual(node.confirmationCriteria, standard.confirmation)
  checkpoint.deepEqual(node.configuration, { ...manifest.nodes[index].configuration })
  checkpoint.equal('skills' in node, false)
})

caseTest('release attachment projects historical guidance identity while hashing the complete original context', { category: 'unit', reason: 'Exercises the actual attachment and strict release command validator with a historical frozen receipt; no native launch is claimed.' }, async () => {
  const { attachReleaseSession } = await import('../../../domain/team-collaboration/src/client/release-session.js')
  const { createHash } = await import('node:crypto')
  const selected = { kind: 'release' as const, projectId: 'project-one', versionId: 'version-one', jobKind: 'plan-version' as const }
  const original = receipt()
  original.intent.business = { componentId: 'team-collaboration', purpose: 'release.version-planning', objects: [{ type: 'version', id: 'version-one' }] }
  const historicalGuide = { id: 'teams-collaboration', version: '1.0.0-dev.1', sha256: 'a'.repeat(64) }
  original.context = { summary: 'Original business objective', sources: [{ componentId: 'team-collaboration', kind: 'release-version', id: 'project-one/version-one', revision: { kind: 'object-revision', value: 7 } }], basis: [], guidance: [{ componentId: 'skill-teams-collaboration', kind: 'business-guidance', ...historicalGuide, revision: { kind: 'published-version', value: historicalGuide.version } }], reads: [{ componentId: 'team-collaboration', commandId: 'release-context', values: { input: JSON.stringify({ projectId: selected.projectId, versionId: selected.versionId, expectedVersionRevision: 7, guidance: historicalGuide }) } }], returns: [], skills: [] }
  const originalBytes = JSON.stringify(original.context)
  let recorded: any
  const forward = async (command: any) => {
    if (command.action === 'release.context') return { principal: { subject: 'alice' } }
    recorded = command
    return { contractVersion: 1, projectId: selected.projectId, versionId: selected.versionId, associationId: 'association-release', actorId: 'alice', principal: { subject: 'alice' }, attempts: [{ requestId: original.requestId, requestDigest: original.requestSha256 }] }
  }
  const input = { action: 'collaboration.work.attach' as const, selection: selected, requestId: original.requestId, associationId: 'association-release', operationId: 'record-original', expectedRevision: 0 }
  await attachReleaseSession(input, async () => original, forward, 'https://teams.example')
  checkpoint.deepEqual(recorded.receipt.context.guidance, { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' })
  checkpoint.equal(recorded.receipt.context.versionRevision, 7)
  checkpoint.equal(recorded.receipt.context.sha256, createHash('sha256').update(originalBytes).digest('hex'))
  checkpoint.equal(JSON.stringify(original.context), originalBytes)
  original.context.guidance[0].id = 'another-guide'
  await checkpoint.rejects(attachReleaseSession(input, async () => original, forward, 'https://teams.example'), /guidance identity is inconsistent/)
})
