// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { AgentAdapterRegistry } from '../../../foundation/agent-execution/contracts/adapter-registry.js'
import { withProgressSession, type ProgressScopeResolver } from '@icode-teams/plugin-sdk/foundation/agent-runtime/progress-session'
import { progressScope } from '../../../domain/team-collaboration/src/client/progress-scope.js'
import { beforeOwnerDispatch, captureWrite, clearPending, listPending, readPending, type PendingStorage } from '@icode-teams/plugin-sdk/ui/workspace'
import { deliveryInputProvider } from '../../../domain/team-collaboration/src/service/delivery/inputs.js'
import { DeliveryIntakeProvider } from '../../../domain/team-collaboration/src/service/delivery/intake.js'
import { ProjectWorkService } from '../../../domain/team-collaboration/src/service/project-work.js'
import { invokeWork, workChoices } from '../../../domain/team-collaboration/src/client/ui/project-real-work-api.js'
import { ContextPackages } from '../../../foundation/agent-execution/src/client/context-package.js'
import { ContextPackageCoordinator } from '../../../foundation/agent-execution/src/client/context-coordinator.js'
import { WorkLaunchCoordinator } from '../../../foundation/agent-execution/src/client/work-launch.js'

const projectRoot = resolve(import.meta.dirname, '../../../..')
const businessUrl = 'https://service.example.test/tenant/'
const serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
const identity = {
  contractVersion: 1 as const,
  subject: 'alice',
  serviceBindingId,
}

async function listTsFiles(dir: string): Promise<string[]> {
  const files: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await listTsFiles(full))
    else if (/\.[cm]?tsx?$/.test(entry.name)) files.push(full)
  }
  return files
}

caseTest('team-collaboration manifest marks requirement-intake optional and has zero direct source imports from requirement-intake', {
  category: 'harness',
  reason: 'Verifies optional manifest declarations and guarantees team-collaboration compiles without in-repo requirement-intake source.',
}, async () => {
  const manifest = JSON.parse(await readFile(resolve(projectRoot, 'business/domain/team-collaboration/manifest.json'), 'utf8')) as {
    client: { dependencies: Array<{ componentId: string; optional?: boolean }> }
    service: { dependencies: Array<{ componentId: string; optional?: boolean }> }
  }
  assert.equal(manifest.client.dependencies.find(d => d.componentId === 'requirement-intake')?.optional, true)
  assert.equal(manifest.service.dependencies.find(d => d.componentId === 'requirement-intake-server')?.optional, true)

  const collabFiles = await listTsFiles(resolve(projectRoot, 'business/domain/team-collaboration'))
  const offenders: string[] = []
  for (const file of collabFiles) {
    const content = await readFile(file, 'utf8')
    if (/from\s+['"][^'"]*requirement-intake\//.test(content) || /import\(['"][^'"]*requirement-intake\//.test(content)) {
      offenders.push(file)
    }
  }
  assert.deepEqual(offenders, [])
})

caseTest('deliveryInputProvider and DeliveryIntakeProvider fail with 503 without calling requirement-intake-server when absent and succeed when installed', {
  category: 'unit',
  reason: 'Verifies explicit optional peer guarding in team-collaboration delivery intake bridges across absent and installed states.',
}, async () => {
  const digest = 'a'.repeat(64)
  const sampleInput = {
    provider: 'requirement-intake',
    kind: 'input',
    id: 'inp-1',
    revision: 'v1',
    digest,
    scope: { sourceId: 'src-1' },
  }

  const absentCalls: string[] = []
  const absentPeer = async (componentId: string) => {
    absentCalls.push(componentId)
    throw new Error(`unexpected call to ${componentId}`)
  }
  const absentValidate = deliveryInputProvider(absentPeer, id => id !== 'requirement-intake-server')
  await assert.rejects(
    absentValidate('proj-1', [sampleInput]),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  const absentIntake = new DeliveryIntakeProvider(absentPeer, 'alice', id => id !== 'requirement-intake-server')
  await assert.rejects(
    absentIntake.authorizeCandidate('proj-1', 'cand-1'),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  await assert.rejects(
    absentIntake.authorizeLegacy('proj-1', 'legacy-1'),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  assert.deepEqual(absentCalls, [])

  const presentCalls: Array<{ componentId: string; action: string }> = []
  const presentPeer = async (componentId: string, input: any) => {
    presentCalls.push({ componentId, action: String(input?.action) })
    if (input?.action === 'collaboration.input.get') {
      return {
        projectId: 'proj-1',
        ref: { sourceId: 'src-1', inputId: 'inp-1', digest },
        externalVersion: 'v1',
        sourceRevision: 1,
        externalId: 'ext-1',
        title: 'Input',
        text: 'Body',
        recordedBy: 'alice',
        recordedAt: '2026-12-26T00:00:00Z',
      }
    }
    return { ok: true }
  }
  const presentValidate = deliveryInputProvider(presentPeer, () => true)
  await presentValidate('proj-1', [sampleInput])
  const presentIntake = new DeliveryIntakeProvider(presentPeer, 'alice', () => true)
  await presentIntake.authorizeCandidate('proj-1', 'cand-1')
  assert.deepEqual(presentCalls, [
    { componentId: 'requirement-intake-server', action: 'collaboration.input.get' },
    { componentId: 'requirement-intake-server', action: 'collaboration.formation.get' },
  ])
})

caseTest('ProjectWorkService runs cleanly without requirement-intake-server and omits intake CLI reads when absent', {
  category: 'unit',
  reason: 'Verifies team-collaboration ProjectWorkService works end-to-end when requirement-intake-server is absent, rejects intake-specific selections with 503, and includes intake reads when present.',
}, async () => {
  const stubDb = {} as unknown as PluginDatabase
  const guidance = { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }
  const digest = 'b'.repeat(64)

  const makePeer = (calls: Array<{ componentId: string; action: string }>) => async (componentId: string, input: any) => {
    calls.push({ componentId, action: String(input?.action) })
    if (componentId === 'project-management-server' && input?.action === 'project.access.resolve') {
      return {
        contractVersion: 1,
        subject: 'alice',
        projectId: 'proj-1',
        projectRevision: 1,
        membershipRevision: 1,
        teamId: 'team-1',
        visibility: 'team',
        access: 'member',
        rolesRevision: 1,
        capabilities: ['project.manage'],
        businessOwnerId: 'alice',
        permissions: { read: true, contribute: true, manage: true, loadContext: true },
      }
    }
    if (componentId === 'project-management-server' && input?.action === 'project.get') {
      return { subject: 'alice', project: { projectId: 'proj-1', name: 'Demo', repositories: [] } }
    }
    if (componentId === 'requirement-intake-server') {
      if (input?.action === 'collaboration.input.get') {
        return { projectId: 'proj-1', ref: input.input, externalVersion: 'v1' }
      }
      if (input?.action === 'collaboration.discussion.get') {
        return { subject: 'alice', discussion: { discussionId: input.discussionId, revision: 1 } }
      }
      return { items: [] }
    }
    throw new Error(`unexpected peer call: ${componentId}:${String(input?.action)}`)
  }
  const taskStub = async () => ({ tasks: [], hasMore: false, nextCursor: null })

  const absentCalls: Array<{ componentId: string; action: string }> = []
  const absentService = new ProjectWorkService(stubDb, guidance, id => id !== 'requirement-intake-server')
  const absentContext = await absentService.call(
    { action: 'project.work.context', projectId: 'proj-1', selection: { stage: 'content', inputs: [], sourceIds: [], objects: [] } },
    'alice',
    makePeer(absentCalls),
    taskStub,
  ) as { context: { reads: Array<{ componentId: string; commandId: string }> } }
  assert.equal(absentContext.context.reads.some(r => r.componentId === 'requirement-intake'), false)
  assert.equal(absentCalls.some(c => c.componentId === 'requirement-intake-server'), false)

  await assert.rejects(
    absentService.call(
      { action: 'project.work.context', projectId: 'proj-1', selection: { stage: 'content', inputs: [{ sourceId: 's1', inputId: 'i1', digest }], sourceIds: [], objects: [] } },
      'alice',
      makePeer(absentCalls),
      taskStub,
    ),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  await assert.rejects(
    absentService.call(
      { action: 'project.work.context', projectId: 'proj-1', selection: { stage: 'content', inputs: [], sourceIds: ['s1'], objects: [] } },
      'alice',
      makePeer(absentCalls),
      taskStub,
    ),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  await assert.rejects(
    absentService.call(
      { action: 'project.work.context', projectId: 'proj-1', selection: { stage: 'content', inputs: [], sourceIds: [], objects: [{ kind: 'discussion', id: 'disc-1', revision: 1 }] } },
      'alice',
      makePeer(absentCalls),
      taskStub,
    ),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  assert.equal(absentCalls.some(c => c.componentId === 'requirement-intake-server'), false)

  const presentCalls: Array<{ componentId: string; action: string }> = []
  const presentService = new ProjectWorkService(stubDb, guidance, () => true)
  const presentContext = await presentService.call(
    { action: 'project.work.context', projectId: 'proj-1', selection: { stage: 'content', inputs: [], sourceIds: [], objects: [] } },
    'alice',
    makePeer(presentCalls),
    taskStub,
  ) as { context: { reads: Array<{ componentId: string; commandId: string }> } }
  assert.deepEqual(
    presentContext.context.reads.filter(r => r.componentId === 'requirement-intake').map(r => r.commandId),
    ['intake-source-list', 'intake-discussion-list'],
  )
})

caseTest('team-collaboration UI work helpers reject discussion operations when task.intake region is absent', {
  category: 'unit',
  reason: 'Verifies invokeWork and workChoices fail explicitly without issuing RPCs to requirement-intake when task.intake region is not active.',
}, async () => {
  const rpcCalls: string[] = []
  const context = {
    signal: new AbortController().signal,
    regions: { has: (target: string) => target !== 'task.intake' },
    regionInput: { requestIdentity: identity },
    observation: {
      tracedJson: async (_name: string, url: string) => {
        rpcCalls.push(url)
        throw new Error(`unexpected RPC: ${url}`)
      },
    },
  } as any
  const discussionTarget = { kind: 'discussion' as const, projectId: 'proj-1', discussionId: 'disc-1', revision: 1, title: 'Discussion' }
  await assert.rejects(
    workChoices(context, discussionTarget, context.signal),
    /需求采集插件未启用/,
  )
  await assert.rejects(
    invokeWork(
      context,
      { componentId: 'requirement-intake', command: { action: 'discussion.work.get', projectId: 'proj-1', discussionId: 'disc-1', requestId: 'req-1', associationId: 'assoc-1' } },
      discussionTarget,
      identity.subject,
      context.signal,
    ),
    /需求采集插件未启用/,
  )
  assert.deepEqual(rpcCalls, [])
})

caseTest('agent-execution supports synthetic external business plugin IDs via contracts without hardcoded allowlists', {
  category: 'unit',
  reason: 'Verifies ContextPackages, ContextPackageCoordinator, and WorkLaunchCoordinator admit arbitrary valid business plugin componentIds through dispatch authorization without hardcoding requirement-intake.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-agent-exec-ext-')))
  const externalPluginId = 'acme-intake-ext'
  const owner = { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' as const }
  const authority = { subject: 'alice', serviceBinding: businessUrl, deviceId: 'device-1' }
  const expectedAuthority = { subject: 'alice', serviceBinding: businessUrl }
  const sessionId = randomUUID()
  try {
    const workspaceDir = join(root, 'workspace')
    await mkdir(workspaceDir, { recursive: true })
    const dataDir = join(root, 'data')

    const packages = new ContextPackages(dataDir, {
      authorize: async () => authority,
      directory: async () => workspaceDir,
      content: async () => { throw new Error('no external content expected') },
      capabilities: async () => ({ contextPackage: true, mechanism: 'native' }),
      load: async ({ requestId, manifestSha256 }) => ({
        requestId,
        manifestSha256,
        context: 'loaded',
        start: 'started',
        native: { sessionId, cwd: workspaceDir },
        evidence: { kind: 'native-context-ack', packageSha256: manifestSha256 },
      }),
      get: async () => { throw new Error('unused') },
    })
    const plan = {
      projectId: 'proj-ext',
      owner,
      directory: { bindingId: 'bind-1', expectedRevision: 1 },
      configuration: { role: 'Code', model: 'model' },
      manifest: {
        contractVersion: 1 as const,
        packageId: 'pkg-ext',
        version: 'v1',
        inlineContext: { version: 'v1', value: { projectId: 'proj-ext' } },
        materials: [],
      },
    }
    const prepared = await packages.call(externalPluginId, { action: 'context.prepare', requestId: 'ctx-ext-1', expectedAuthority, plan }, authority)
    assert.equal(prepared.preparation, 'prepared')
    const loaded = await packages.call(externalPluginId, { action: 'context.load', requestId: 'ctx-ext-1', expectedAuthority }, authority)
    assert.equal(loaded.context, 'loaded')
    assert.equal(loaded.start, 'started')

    const dispatchCalls: Array<{ target: string; action: string }> = []
    const coordinatorConfig = {
      dataDir,
      businessUrl,
      resources: { skills: async () => [] },
      device: { nodeId: 'device-1', bind: async () => ({}) },
      launcher: { root, profile: 'test' as const, commandPath: '/opt/teams', invocation: { command: process.execPath, args: [] } },
      dispatch: {
        call: async (target: string, input: any) => {
          dispatchCalls.push({ target, action: String(input?.action) })
          if (target === 'project-management' && input.action === 'launch.authority') return { contractVersion: 1, subject: 'alice' }
          if (target === 'project-management' && input.action === 'launch.project') return { contractVersion: 1, subject: 'alice', project: { projectId: input.projectId }, permissions: { read: true } }
          if (target === 'project-management' && input.action === 'launch.directory-resolve') return { contractVersion: 1, subject: 'alice', valid: true, root: workspaceDir, binding: { bindingId: 'bind-1', revision: 1, root: workspaceDir, projectId: input.projectId } }
          if (target === 'project-management' && input.action === 'launch.directory-verify') return { contractVersion: 1, subject: 'alice', valid: true, root: workspaceDir, bindingState: 'unchanged', currentRevision: 1 }
          if (target === externalPluginId && (input.action === 'context.authorize' || input.action === 'work.authorize')) return { subject: 'alice', serviceBinding: businessUrl }
          throw new Error(`unexpected dispatch ${target}:${String(input?.action)}`)
        },
      },
    }
    const callPeer = async (componentId: string, input: any) => {
      if (componentId === 'account-access' && input.action === 'request-identity') return identity
      if (input.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: [] }
      if (input.command?.action === 'work.capabilities') return { status: 'supported' }
      if (input.command?.action === 'work.preflight') return { status: 'ready', requestSha256: 'c'.repeat(64) }
      if (input.command?.action === 'work.recovery') return { status: 'available', sessionId, checkedAt: new Date().toISOString() }
      throw new Error(`unexpected peer ${componentId}:${String(input?.action ?? input?.command?.action)}`)
    }
    const registry = new AgentAdapterRegistry(['agent-adapter-icode'])

    const contextCoordinator = new ContextPackageCoordinator(coordinatorConfig, registry)
    const contextSources = await contextCoordinator.invocationSources([{ sessionId, cwd: workspaceDir }], callPeer)
    assert.equal(contextSources.length, 1)
    assert.equal(contextSources[0]!.context.componentId, externalPluginId)
    await contextSources[0]!.reauthorize()
    assert.ok(dispatchCalls.some(c => c.target === externalPluginId && c.action === 'context.authorize'))

    const workCoordinator = new WorkLaunchCoordinator(coordinatorConfig, registry)
    const instances = [{
      owner,
      selected: true,
      name: 'iCode',
      installation: { id: owner.instanceId, kind: 'external' as const, entry: owner.instanceId, target: owner.instanceId, configRoot: join(root, 'cfg'), checkedAt: new Date().toISOString(), status: 'ready' as const },
    }]
    const intent = {
      contractVersion: 1 as const,
      requestId: 'work-ext-1',
      projectId: 'proj-ext',
      owner,
      directory: { bindingId: 'bind-1', expectedRevision: 1 },
      configuration: {},
      mode: { kind: 'new' as const },
      business: { componentId: externalPluginId, purpose: 'discuss-ext', objects: [{ type: 'ext-item', id: 'item-1' }] },
    }
    const workContext = { summary: 'External work', sources: [], basis: [], guidance: [], reads: [], returns: [], skills: [] }
    const preparedWork = await workCoordinator.call(externalPluginId, { action: 'work.prepare', intent, context: workContext, expectedAuthority }, instances, callPeer)
    assert.equal(preparedWork.preparation, 'ready')

    const entry = await workCoordinator.entry({ requestId: intent.requestId, componentId: externalPluginId })
    assert.equal(entry.projectId, 'proj-ext')
    assert.equal(entry.business.componentId, externalPluginId)
    assert.ok(dispatchCalls.some(c => c.target === externalPluginId && c.action === 'work.authorize'))

    const reported = await workCoordinator.session(externalPluginId, {
      action: 'work.session.report',
      projectId: 'proj-ext',
      business: intent.business,
      operationId: 'op-ext-1',
      source: { sessionId, cwd: workspaceDir, owner },
      expectedAuthority,
    }, instances, callPeer) as { associationId: string }
    assert.ok(reported.associationId)

    const workPartition = join(dataDir, 'work-launches', createHash('sha256').update(JSON.stringify([businessUrl, 'alice', externalPluginId])).digest('hex'))
    const workReceiptFile = join(workPartition, createHash('sha256').update(intent.requestId).digest('hex') + '.json')
    const savedWork = JSON.parse(await readFile(workReceiptFile, 'utf8'))
    savedWork.receipt.launch = 'confirmed'
    savedWork.receipt.native = { ...owner, sessionId, cwd: workspaceDir }
    await writeFile(workReceiptFile, JSON.stringify(savedWork))

    const workSources = await workCoordinator.invocationSources([{ sessionId, cwd: workspaceDir }])
    assert.equal(workSources.length, 1)
    assert.equal(workSources[0]!.context.componentId, externalPluginId)
    await workSources[0]!.reauthorize()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('plugin-sdk progress-session and pending-writes work for external plugins without hardcoded requirement-intake coupling', {
  category: 'unit',
  reason: 'Verifies SDK progressScope does not hardcode requirement-intake actions, withProgressSession accepts a plugin-provided scope resolver, and pending-writes accepts any valid componentId.',
}, async () => {
  assert.equal(
    progressScope({ action: 'collaboration.discussion.progress', projectId: 'proj-1', operationId: 'op-1', discussionId: 'disc-1' }),
    undefined,
  )

  const customResolver: ProgressScopeResolver = command => {
    const c = command as Record<string, unknown>
    if (c.action === 'ext.discuss.progress' && typeof c.projectId === 'string' && typeof c.operationId === 'string' && typeof c.itemId === 'string') {
      return {
        projectId: c.projectId,
        operationId: c.operationId,
        business: { componentId: 'acme-intake-ext', purpose: 'ext-discuss', objects: [{ type: 'ext-item', id: c.itemId }] },
      }
    }
    return undefined
  }
  const reportedRequests: unknown[] = []
  const source = { sessionId: 'sess-1', cwd: '/work', owner: { adapterId: 'chrys', instanceId: '/icode', environment: 'local' as const } }
  const result = await withProgressSession(
    { action: 'ext.progress', values: { session: JSON.stringify(source) } },
    businessUrl,
    async (componentId, input: any) => {
      if (componentId === 'account-access' && input.action === 'request-identity') return identity
      reportedRequests.push({ componentId, input })
      return { associationId: 'assoc-ext-1' }
    },
    async (_input, observe) => {
      observe({ action: 'ext.discuss.progress', projectId: 'proj-1', operationId: 'op-1', itemId: 'item-1' })
      return { status: 'ok', value: { state: 'succeeded' } }
    },
    customResolver,
  )
  assert.equal(result.status, 'ok')
  assert.equal(reportedRequests.length, 1)
  assert.equal((reportedRequests[0] as any).input.business.componentId, 'acme-intake-ext')

  const map = new Map<string, string>()
  const storage: PendingStorage = {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v) },
    removeItem: k => { map.delete(k) },
    get length() { return map.size },
    key: i => [...map.keys()][i] ?? null,
  }
  const controller = new AbortController()
  const scope = 'ext-scope-1'
  const guard = captureWrite(controller.signal, storage, 'alice', scope, 'op-ext-1', identity)
  beforeOwnerDispatch(controller.signal, 'acme-intake-ext', JSON.stringify({ action: 'ext.create', projectId: 'proj-1', operationId: 'op-ext-1' }), identity)
  guard.dispose()
  const saved = readPending(storage, scope)
  assert.equal(saved?.componentId, 'acme-intake-ext')
  assert.equal(listPending(storage, 'alice', 'proj-1', serviceBindingId).length, 1)
  clearPending(storage, scope, 'op-ext-1')
  assert.equal(readPending(storage, scope), null)
})
