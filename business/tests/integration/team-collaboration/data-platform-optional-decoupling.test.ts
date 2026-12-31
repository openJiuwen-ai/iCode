// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { ClientComponents } from '../../../../framework/shared/plugin-contracts/client-components.js'
import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { TaskSessions } from '../../../domain/team-collaboration/src/service/task-session.js'
import { taskSessionAction } from '../../../domain/team-collaboration/src/client/task-session.js'

;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'

const projectRoot = resolve(import.meta.dirname, '../../../..')
const businessUrl = 'https://service.example.test/tenant/'
const identity = {
  contractVersion: 1 as const,
  subject: 'alice',
  serviceBindingId: 'sha256:' + createHash('sha256').update(businessUrl).digest('hex'),
}

function makeComponents(activeIds: readonly string[]): ClientComponents {
  return {
    getSnapshot: () => ({
      contractVersion: 1,
      revision: 1,
      ready: true,
      components: activeIds.map(id => ({ id, type: 'feature' as const, version: '1.0.0', active: true })),
    }),
    subscribe: () => () => {},
  }
}

caseTest('team-collaboration manifest marks session-management and data-platform dependencies optional', {
  category: 'harness',
  reason: 'Verifies authored manifest optionality for session-management, data-platform, and session-management-server.',
}, async () => {
  const collabManifest = JSON.parse(await readFile(resolve(projectRoot, 'business/domain/team-collaboration/manifest.json'), 'utf8')) as {
    client: { dependencies: Array<{ componentId: string; optional?: boolean }> }
    service: { dependencies: Array<{ componentId: string; optional?: boolean }> }
  }

  assert.equal(collabManifest.client.dependencies.find(d => d.componentId === 'session-management')?.optional, true)
  assert.equal(collabManifest.client.dependencies.find(d => d.componentId === 'data-platform')?.optional, true)
  assert.equal(collabManifest.service.dependencies.find(d => d.componentId === 'session-management-server')?.optional, true)
  assert.equal(collabManifest.service.dependencies.find(d => d.componentId === 'data-platform-server'), undefined)
})

caseTest('team-collaboration post-commit sync skips session-management-server when absent and invokes it when installed', {
  category: 'unit',
  reason: 'Verifies Guard 4 runtime behavior of syncCommittedTaskProgressToDomain across absent and installed session-management-server states.',
}, async () => {
  const { syncCommittedTaskProgressToDomain } = await import('../../../domain/team-collaboration/src/service/index.js')
  const command = {
    action: 'node.complete',
    operationId: 'op-sync-1',
    scope: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-1' },
    input: { reason: 'done' },
  }
  const receipt = {
    state: 'committed',
    data: {
      task: {
        projectId: 'proj-1',
        taskId: 'task-1',
        title: 'Task One',
        purpose: 'ordinary',
        primaryDomain: 'auth',
        relatedDomains: ['billing'],
      },
      node: { nodeId: 'node-1', title: 'Implement' },
      reference: { decisionId: 'dec-1' },
    },
  }
  const warnings: unknown[] = []
  const logger = { warn: (...args: unknown[]) => warnings.push(args) }

  const callsAbsent: Array<{ componentId: string; input: any }> = []
  await syncCommittedTaskProgressToDomain(
    command,
    receipt,
    async (componentId, input) => {
      callsAbsent.push({ componentId, input })
      if (componentId === 'session-management-server' || componentId === 'data-platform-server') throw new Error(`${componentId} must not be called when absent`)
      return { ok: true }
    },
    logger,
    undefined,
    undefined,
    id => id !== 'session-management-server' && id !== 'data-platform-server',
  )
  assert.equal(callsAbsent.some(c => c.componentId === 'session-management-server' || c.componentId === 'data-platform-server'), false)
  assert.equal(callsAbsent.filter(c => c.componentId === 'project-blueprint-server').length, 2)
  assert.equal(warnings.length, 0)

  const callsPresent: Array<{ componentId: string; input: any }> = []
  await syncCommittedTaskProgressToDomain(
    command,
    receipt,
    async (componentId, input: any) => {
      callsPresent.push({ componentId, input })
      if (componentId === 'session-management-server' && input.action === 'project-session.references.for-task') {
        return { references: [{ sessionId: 'sess-1' }] }
      }
      return { ok: true }
    },
    logger,
    undefined,
    undefined,
    () => true,
  )
  assert.deepEqual(
    callsPresent.filter(c => c.componentId === 'session-management-server').map(c => c.input.action),
    ['project-session.reference.update-task-meta', 'project-session.references.for-task'],
  )
  assert.equal(callsPresent.some(c => c.componentId === 'data-platform-server'), false)
  const activityCall = callsPresent.find(c => c.componentId === 'project-blueprint-server' && c.input.action === 'project.domain.activity.record')
  assert.deepEqual(activityCall?.input.sessionIds, ['sess-1'])
})

caseTest('TaskSessions service guards every session-management-server call when absent and queries normally when installed', {
  category: 'unit',
  reason: 'Verifies TaskSessions returns empty list on task.session.list and rejects mutating or lookup session operations with 503 when session-management-server is absent, while working normally when installed.',
}, async () => {
  const stubDb = {} as unknown as PluginDatabase
  const stubKernel = {
    call: async (_raw: unknown, subject: string) => ({
      subject,
      access: 'member',
      task: { projectId: 'proj-1', taskId: 'task-1' },
    }),
  }
  const guidance = { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }
  const stubTrial = {} as any
  const stubMaterials = {} as any

  const absentSessions = new TaskSessions(
    stubDb,
    stubKernel,
    guidance,
    stubTrial,
    stubMaterials,
    undefined,
    id => id !== 'session-management-server',
  )
  const absentPeerCalls: string[] = []
  const absentPeer = async (componentId: string, _input: unknown) => {
    absentPeerCalls.push(componentId)
    if (componentId === 'project-management-server') {
      return { subject: 'alice', access: 'member' }
    }
    throw new Error(`unexpected peer call: ${componentId}`)
  }

  const listResult = await absentSessions.call(
    { action: 'task.session.list', scope: { projectId: 'proj-1', taskId: 'task-1' }, after: '' },
    'alice',
    absentPeer,
  ) as { sessions: unknown[]; hasMore: boolean; nextCursor: null }
  assert.deepEqual(listResult, { sessions: [], hasMore: false, nextCursor: null })

  for (const cmd of [
    { action: 'task.session.get', scope: { projectId: 'proj-1', taskId: 'task-1', linkId: 'link-1' } },
    { action: 'task.session.link', scope: { projectId: 'proj-1', taskId: 'task-1', linkId: 'link-1' }, sessionId: 'sess-1', roundId: null, operationId: 'op-1' },
    { action: 'task.session.unlink', scope: { projectId: 'proj-1', taskId: 'task-1', linkId: 'link-1' }, operationId: 'op-2' },
    { action: 'task.session.auto-link', scope: { projectId: 'proj-1', taskId: 'task-1' }, adapterId: 'codex', nativeSessionId: 'ns-1', trigger: 'task.create' },
    { action: 'task.session.batch-link', projectId: 'proj-1', links: [{ taskId: 'task-1', sessionId: 'sess-1' }] },
    { action: 'task.session.fork.binding.get', projectId: 'proj-1', requestId: 'req-1' },
  ]) {
    await assert.rejects(
      absentSessions.call(cmd, 'alice', absentPeer),
      (err: unknown) => (err as { status?: number }).status === 503,
    )
  }
  assert.equal(absentPeerCalls.includes('session-management-server'), false)
  assert.equal(absentPeerCalls.includes('data-platform-server'), false)

  const presentSessions = new TaskSessions(
    stubDb,
    stubKernel,
    guidance,
    stubTrial,
    stubMaterials,
    undefined,
    () => true,
  )
  const presentPeerCalls: Array<{ componentId: string; action: string }> = []
  const presentPeer = async (componentId: string, input: any) => {
    presentPeerCalls.push({ componentId, action: String(input?.action) })
    if (componentId === 'session-management-server' && input.action === 'project-session.references.for-task') {
      return {
        references: [{
          referenceId: 'ref-1',
          projectId: 'proj-1',
          sessionId: 'sess-1',
          taskId: 'task-1',
          linkId: 'link-1',
          createdBy: 'alice',
          createdAt: '2026-12-20T00:00:00Z',
        }],
      }
    }
    if (componentId === 'session-management-server' && input.action === 'project-session.get') {
      return {
        scope: { kind: 'project-session', projectId: 'proj-1' },
        bindingId: 'sess-1',
        scopeRevision: 1,
        streamId: 'stream-1',
        ownerId: 'alice',
        selection: 'entire-session',
        sessionId: 'sess-1',
        identity: { adapterId: 'codex', instanceId: 'inst-1', nativeSessionId: 'ns-1', workspaceId: 'ws-1' },
        title: 'Design Discussion',
        hasTextIndex: true,
      }
    }
    throw new Error(`unexpected peer call: ${componentId}`)
  }

  const populated = await presentSessions.call(
    { action: 'task.session.list', scope: { projectId: 'proj-1', taskId: 'task-1' }, after: '' },
    'alice',
    presentPeer,
  ) as { sessions: Array<{ projectSessionId: string; title: string; canContinue: boolean }>; hasMore: boolean }
  assert.equal(populated.hasMore, false)
  assert.equal(populated.sessions.length, 1)
  assert.equal(populated.sessions[0]!.projectSessionId, 'sess-1')
  assert.equal(populated.sessions[0]!.title, 'Design Discussion')
  assert.equal(populated.sessions[0]!.canContinue, true)
  assert.deepEqual(presentPeerCalls, [
    { componentId: 'session-management-server', action: 'project-session.references.for-task' },
    { componentId: 'session-management-server', action: 'project-session.get' },
  ])
})

caseTest('team-collaboration client probes active session-management and data-platform before invoking session peers', {
  category: 'unit',
  reason: 'Verifies client taskSessionAction rejects fork and resume requests with 503 without calling absent session-management or data-platform peers.',
}, async () => {
  const peerCalls: Array<{ componentId: string; action: string }> = []
  const peer = async (componentId: string, command: any) => {
    peerCalls.push({ componentId, action: String(command?.action) })
    if (componentId === 'account-access') {
      if (command.action === 'request-identity') return identity
      if (command.input?.action === 'task.context.get') return { task: { projectId: 'proj-1', taskId: 'task-1' } }
      if (command.input?.action === 'task.session.get') return { projectSessionId: 'sess-1' }
      return {}
    }
    if (componentId === 'session-management' && command.action === 'project-session.get') {
      return { ownerId: identity.subject, streamId: 'stream-1' }
    }
    throw new Error(`unexpected peer call: ${componentId}`)
  }

  await assert.rejects(
    taskSessionAction(
      { action: 'task.session.fork.get', projectId: 'proj-1', requestId: 'req-1' },
      peer,
      businessUrl,
      undefined,
      undefined,
      undefined,
      makeComponents([]),
    ),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  await assert.rejects(
    taskSessionAction(
      {
        action: 'task.context.resume.prepare',
        scope: { projectId: 'proj-1', taskId: 'task-1', linkId: 'link-1' },
        owner: { adapterId: 'codex', instanceId: '/local/codex', environment: 'local' },
        sessionId: 'ns-1',
        requestId: 'req-2',
      },
      peer,
      businessUrl,
      undefined,
      undefined,
      undefined,
      makeComponents([]),
    ),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  assert.equal(peerCalls.some(c => c.componentId === 'session-management' || c.componentId === 'data-platform'), false)

  await assert.rejects(
    taskSessionAction(
      {
        action: 'task.context.resume.prepare',
        scope: { projectId: 'proj-1', taskId: 'task-1', linkId: 'link-1' },
        owner: { adapterId: 'codex', instanceId: '/local/codex', environment: 'local' },
        sessionId: 'ns-1',
        requestId: 'req-3',
      },
      peer,
      businessUrl,
      undefined,
      undefined,
      undefined,
      makeComponents(['session-management']),
    ),
    (err: unknown) => (err as { status?: number }).status === 503,
  )
  assert.equal(peerCalls.some(c => c.componentId === 'session-management' && c.action === 'project-session.get'), true)
  assert.equal(peerCalls.some(c => c.componentId === 'data-platform'), false)
})

caseTest('trimmed-mode UI components probe optional regions before issuing cross-plugin RPCs', {
  category: 'unit',
  reason: 'Verifies LiveSessionPanel, ProjectSessionsView, requirement-intake DerivedMissions, and team-collaboration intake bridges probe declared regions cleanly without calling absent plugins.',
}, async () => {
  const { targetJobs } = await import('../../../domain/team-collaboration/src/client/ui/project-real-work-api.js')
  const calledTargets: string[] = []
  const absentIntakeContext = {
    signal: new AbortController().signal,
    regions: { has: (target: string) => target !== 'task.intake' },
    regionInput: { requestIdentity: identity },
    observation: {
      tracedJson: async (_name: string, url: string) => {
        calledTargets.push(url)
        if (url.includes('/api/bundles/agent-management/')) {
          return { response: { ok: true, status: 200 }, value: { result: { contractVersion: 1, subject: identity.subject, sessions: [] } } }
        }
        throw new Error(`unexpected RPC in trimmed mode: ${url}`)
      },
    },
  } as any
  const discussionJobs = await targetJobs(
    absentIntakeContext,
    { kind: 'discussion', projectId: 'proj-1', discussionId: 'disc-1', revision: 1, title: 'Discussion' },
    identity.subject,
    absentIntakeContext.signal,
  )
  assert.deepEqual(discussionJobs, [])
  assert.equal(calledTargets.some(url => url.includes('requirement-intake')), false)

  const experienceSessionsSrc = await readFile(resolve(projectRoot, 'business/domain/team-collaboration/src/client/ui/experience-sessions.tsx'), 'utf8')
  assert.match(experienceSessionsSrc, /useRegionPresent\(context,\s*'project\.sessions',\s*true\)/)
  assert.match(experienceSessionsSrc, /if \(!hasSessionsRegion \|\| !loadedLinks\.some/)

  const projectSessionsSrc = await readFile(resolve(projectRoot, 'business/domain/session-management/src/client/ui/project-sessions.tsx'), 'utf8')
  assert.match(projectSessionsSrc, /useRegionPresent\(context,\s*'project\.experience',\s*true\)/)

  const realMaterialsSrc = await readFile(resolve(projectRoot, 'business/domain/team-collaboration/src/client/ui/project-real-materials.tsx'), 'utf8')
  assert.match(realMaterialsSrc, /useRegionPresent\(context,\s*"task\.intake",\s*true\)/)

  const realMissionSrc = await readFile(resolve(projectRoot, 'business/domain/team-collaboration/src/client/ui/project-real-mission.tsx'), 'utf8')
  assert.match(realMissionSrc, /useRegionPresent\(context,\s*"task\.intake",\s*true\)/)
})
