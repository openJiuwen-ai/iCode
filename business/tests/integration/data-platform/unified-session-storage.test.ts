// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testGate } from '../../../../engineering/testing/async.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { portableFixture } from '../../support/portable-database.js'
import { tableName } from '../../../../framework/shared/plugin-contracts/database.js'
import type { CallBusinessPlugin, CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { checkedAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { sessionText } from '../../support/data-platform/shared-session-fixture.js'
import { PROJECT_SESSION_OWNER, historyExcerpt, type PersonalSessionEntry, type PersonalSessionForkReceipt, type PersonalSessionInspectResult, type PersonalSessionResumeResult, type ProjectSessionTextPage, type ProjectSessionTextTurn, type SessionObjectRef, type SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import { SharedSessionService } from '../../../domain/data-platform/src/service/shared-session/service.js'
import { SHARED_ARCHIVE_ACTIONS } from '../../../domain/data-platform/src/service/shared-session/observe.js'
import { SessionManagementService } from '../../../domain/session-management/src/service/service.js'
import { PersonalSessionClient } from '../../../domain/session-management/src/client/personal-client.js'
import { ProjectSessionClient } from '../../../domain/session-management/src/client/project-client.js'
import { SessionMaterializer } from '../../../domain/session-management/src/client/materialize.js'
import { DomainSessionBridge } from '../../../domain/data-platform/src/client/domain-session-bridge.js'
import { redactSessionText } from '../../../domain/data-platform/src/service/shared-session/redact.js'
import { taskSessionFork } from '../../../domain/team-collaboration/src/client/task-session-fork.js'
import { isTaskContextComplete } from '../../../domain/session-management/src/client/ui/project-session-operation.js'
import { ContextPackages } from '../../../foundation/agent-execution/src/client/context-package.js'
import type { ContextPackageCommand, ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function memoryStorage() {
  const objects = new Map<string, { bytes: Buffer; changeTag: string }>()
  const storage: PluginObjectStorage = {
    limits: {
      maxUploadBytes: 16 * 1024 * 1024,
      maxAccessTtlSeconds: 300,
      permissions: ['upload', 'download', 'stat'],
      capabilities: { createOnlyUpload: false, matchChangeTagDownload: true },
    },
    async createUploadAccess(req) {
      return {
        key: req.key,
        url: `memory://upload/${encodeURIComponent(req.key)}`,
        method: 'PUT',
        body: { kind: 'raw' },
        headers: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        successStatuses: [200],
      }
    },
    async createDownloadAccess(req) {
      return {
        key: req.key,
        url: `memory://download/${encodeURIComponent(req.key)}`,
        method: 'GET',
        headers: { 'if-match': req.condition?.changeTag ?? '' },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        successStatuses: [200],
        ...(req.condition ? { condition: req.condition } : {}),
      }
    },
    async stat(req) {
      const hit = objects.get(req.key)
      if (!hit) return { found: false }
      return { found: true, sizeBytes: hit.bytes.length, changeTag: hit.changeTag }
    },
    async delete(req) {
      objects.delete(req.key)
    },
  }
  const activity = { reads: 0, writes: 0, uploadedBytes: 0 }
  const transfer: typeof fetch = async (url, init) => {
    const key = decodeURIComponent(new URL(String(url)).pathname.slice(1))
    if (init?.method === 'PUT') {
      const bytes = Buffer.from(init.body as Uint8Array)
      objects.set(key, { bytes, changeTag: randomUUID() })
      activity.writes++
      activity.uploadedBytes += bytes.length
      return new Response(null, { status: 200 })
    }
    const stored = objects.get(key)
    if (!stored) return new Response(null, { status: 404 })
    if (stored.changeTag !== new Headers(init?.headers).get('if-match')) return new Response(null, { status: 412 })
    activity.reads++
    return new Response(new Uint8Array(stored.bytes), { status: 200 })
  }
  return Object.assign(storage, { transfer, objects, activity })
}

const ARCHIVE_ACTION_SET = new Set<string>(SHARED_ARCHIVE_ACTIONS)

async function openTempSqliteDb(name: string) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), `unified-session-${name}-`))
  const fixture = await portableFixture(`sqlite://${join(dir, 'test.sqlite')}`, [])
  return {
    db: fixture.database,
    close: async () => {
      await fixture.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function openSplitServices(
  name: string,
  options?: { storage?: ReturnType<typeof memoryStorage>; hasPeerPlugin?: (componentId: string) => boolean },
) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), `unified-session-${name}-`))
  const archiveFixture = await portableFixture(`sqlite://${join(dir, 'archive.sqlite')}`, [])
  const smFixture = await portableFixture(`sqlite://${join(dir, 'sm.sqlite')}`, [])
  const storage = options?.storage ?? memoryStorage()
  const archiveService = new SharedSessionService(archiveFixture.database, storage, storage.transfer)
  await archiveService.initialize()
  const sessionService = new SessionManagementService(smFixture.database, options?.hasPeerPlugin)
  await sessionService.initialize()
  const call = (
    body: Record<string, unknown>,
    principal: { subject: string },
    caller?: { componentId: string },
    externalCallPlugin?: CallBusinessPlugin,
    targetComponent?: string,
  ) => {
    const action = String(body.action)
    const isArchive = targetComponent
      ? targetComponent === 'data-platform-server'
      : (action === 'shared-session.binding.get' || action === 'shared-session.operation.get')
        ? (body.scope as { kind?: string } | undefined)?.kind !== 'project-session'
        : ARCHIVE_ACTION_SET.has(action)
    if (isArchive) {
      return archiveService.call(body, principal, caller)
    }
    return sessionService.call(body, principal, async (componentId, raw) => {
      if (componentId === 'data-platform-server') {
        return archiveService.call(raw, principal, { componentId: 'session-management-server' })
      }
      if (!externalCallPlugin) throw new Error(`Unexpected callPlugin ${componentId}:${String((raw as Record<string, unknown>)?.action)}`)
      return externalCallPlugin(componentId, raw)
    }, caller)
  }
  return {
    archiveDb: archiveFixture.database,
    smDb: smFixture.database,
    storage,
    archiveService,
    sessionService,
    call,
    close: async () => {
      await smFixture.close()
      await archiveFixture.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

caseTest('project-session.query bounds one project and hands off slots in order after failure', {
  category: 'unit',
  reason: 'Hold project access calls open to exercise admission, overflow and recovery through the service with a local database.',
}, async t => {
  const { db, close } = await openTempSqliteDb('query-capacity')
  try {
    const service = new SessionManagementService(db)
    await service.initialize()
    const started: number[] = []
    const active = Array.from({ length: 6 }, (_, i) => testGate(t, `query ${i}`))
    const query = (id: number) => service.call({ action: 'project-session.query', projectId: 'p' },
      { subject: 'member' }, async () => {
        started.push(id)
        if (id < 6) await active[id].enter()
        if (id === 0) throw new Error('access unavailable')
        return { subject: 'member', projectId: 'p', access: 'member', permissions: { manage: false } }
      })
    const admitted = Promise.allSettled(Array.from({ length: 18 }, (_, i) => query(i)))
    try {
      await Promise.all(active.map(gate => gate.entered))
      await assert.rejects(query(18), { code: 'capacity-exceeded', status: 429 })
      assert.deepEqual(started, [0, 1, 2, 3, 4, 5])
    } finally {
      active.forEach(gate => gate.release())
      await admitted
    }
    const results = await admitted
    assert.equal(results[0].status, 'rejected')
    if (results[0].status === 'rejected') assert.match(results[0].reason.message, /access unavailable/)
    assert.ok(results.slice(1).every(result => result.status === 'fulfilled'))
    assert.deepEqual(started, Array.from({ length: 18 }, (_, i) => i))
    await query(19)
    assert.equal(started.at(-1), 19)
  } finally {
    await close()
  }
})

caseTest('project-session.query shares six slots and rotates projects within a global waiting limit', {
  category: 'unit',
  reason: 'Hold five queries throughout the rotation so a single slot determines the exact access order, including a denied request.',
}, async t => {
  const { db, close } = await openTempSqliteDb('query-fairness')
  const active = Array.from({ length: 6 }, (_, i) => testGate(t, `active A${i}`))
  const firstB = testGate(t, 'first B access')
  const requests: Promise<unknown>[] = []
  try {
    const service = new SessionManagementService(db)
    await service.initialize()
    const started: string[] = []
    const query = (projectId: string, i: number) => {
      const id = projectId + i
      const request = service.call({ action: 'project-session.query', projectId }, { subject: 'member' }, async (_, input) => {
        assert.deepEqual(input, { action: 'project.access.resolve', projectId })
        started.push(id)
        if (projectId === 'A' && i < 6) await active[i].enter()
        if (id === 'B0') await firstB.enter()
        return { subject: 'member', projectId, access: id === 'B1' ? 'viewer' : 'member', permissions: { manage: false } }
      })
      requests.push(request)
      return request
    }
    const a = Array.from({ length: 18 }, (_, i) => query('A', i))
    const b = Array.from({ length: 12 }, (_, i) => query('B', i))
    const admitted = Promise.allSettled([...a, ...b])
    await Promise.all(active.map(gate => gate.entered))
    await assert.rejects(query('C', 0), { code: 'capacity-exceeded', status: 429 })
    assert.deepEqual(started, ['A0', 'A1', 'A2', 'A3', 'A4', 'A5'])

    active[0].release()
    await firstB.entered
    assert.deepEqual(started.slice(6), ['A6', 'B0'])
    const late = query('C', 1)
    firstB.release()
    await late
    assert.deepEqual(started.slice(6, 11), ['A6', 'B0', 'A7', 'B1', 'C1'])
    await assert.rejects(b[1], { code: 'permission-denied', status: 403 })
    await b[11]
    assert.deepEqual(started.slice(11), Array.from({ length: 10 }, (_, i) => [`A${i + 8}`, `B${i + 2}`]).flat())
    active.forEach(gate => gate.release())
    const results = await admitted
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 29)
  } finally {
    active.forEach(gate => gate.release())
    firstB.release()
    await Promise.allSettled(requests)
    await close()
  }
})

caseTest('Target-1: unified shared-session.index.upsert, project-session.query, text.read, domain.set, and revoke keep a single canonical store with redaction and 403 isolation', {
  category: 'unit',
  reason: 'Verifies Option 3 unified session storage, redaction, unified query/facets, task-domain 409 protection, and revoke-to-personal behavior.',
}, async () => {
  const { call, close } = await openSplitServices('core')
  try {
    const projectId = `proj-${randomUUID().slice(0, 8)}`
    const owner = { subject: 'user-owner' }
    const manager = { subject: 'user-manager' }
    const member = { subject: 'user-member' }
    const viewer = { subject: 'user-viewer' }

    const callPlugin: CallBusinessPlugin = async (componentId, input) => {
      const req = input as Record<string, unknown>
      if (componentId === 'project-management-server' && req.action === 'project.access.resolve') {
        const subject = req.__subject as string | undefined
        const resolvedSubject = subject ?? owner.subject
        if (resolvedSubject === viewer.subject) {
          return { subject: resolvedSubject, projectId, access: 'viewer', permissions: { read: true, write: false, manage: false } }
        }
        return {
          subject: resolvedSubject,
          projectId,
          access: 'member',
          permissions: { read: true, write: true, manage: resolvedSubject === owner.subject || resolvedSubject === manager.subject },
        }
      }
      if (componentId === 'project-blueprint-server' && req.action === 'project.blueprint.get') {
        return {
          contractVersion: 1,
          subject: req.__subject ?? owner.subject,
          projectId,
          blueprint: {
            domains: [
              { key: 'area-data-platform', title: '数据平台' },
              { key: 'area-collaboration', title: '协作域' },
              { key: 'area-agent-runtime', title: 'Agent 运行时' },
            ],
          },
        }
      }
      throw new Error(`Unexpected callPlugin ${componentId}:${String(req.action)}`)
    }

    const callAs = (principal: { subject: string }, body: Record<string, unknown>, caller?: { componentId: string }) =>
      call(body, principal, caller, async (comp, input) => callPlugin(comp, { ...(input as Record<string, unknown>), __subject: principal.subject }))

    const streamId = `stream-${randomUUID().slice(0, 8)}`
    const personalCtx = {
      scope: { kind: 'personal-session', sessionSpaceId: `space-${streamId}` },
      bindingId: `personal-${streamId}`,
      scopeRevision: 1,
    }

    await callAs(owner, {
      ...personalCtx,
      action: 'shared-session.source.register',
      operationId: `reg-${randomUUID()}`,
      streamId,
      title: 'Fix auth token ghp_1234567890abcdefghij123456',
      identity: {
        adapterId: 'agy',
        instanceId: 'dev-mac-1',
        nativeSessionId: 'agy-native-001',
        workspaceId: 'ws-1',
      },
    })

    const indexed = await callAs(owner, {
      action: 'shared-session.index.upsert',
      operationId: `idx-${randomUUID()}`,
      streamId,
      adapterId: 'agy',
      tool: 'agy',
      title: 'Fix auth token ghp_1234567890abcdefghij123456',
      cwd: '/Users/dev/repo/icode-teams',
      repoIdentity: 'github.com/example/icode-teams',
      touchedFiles: ['business/auth.ts', 'business/session.ts'],
      text: sessionText([
        {
          turnId: 't1',
          turnNumber: 1,
          role: 'user',
          content: 'Please debug Bearer secret_token_1234567890abcdef in business/auth.ts',
          touchedFiles: ['business/auth.ts'],
          createdAt: '2026-12-18T10:00:00.000Z',
        },
        {
          turnId: 't2',
          turnNumber: 2,
          role: 'assistant',
          content: 'Checked business/auth.ts and fixed the token refresh flow cleanly.',
          touchedFiles: ['business/auth.ts', 'business/session.ts'],
          createdAt: '2026-12-18T10:01:00.000Z',
        },
      ]),
      projectAttribution: {
        projectId,
        domainKey: 'area-data-platform',
        attributionSource: 'repo-path',
      },
    }) as Record<string, unknown>

    assert.equal(indexed.streamId, streamId)
    assert.ok(typeof indexed.projectSessionId === 'string' && indexed.projectSessionId.length > 0)
    const projectSessionId = String(indexed.projectSessionId)

    const queried = await callAs(member, {
      action: 'project-session.query',
      projectId,
      includeFacets: true,
      limit: 20,
    }) as { sessions: Array<Record<string, unknown>>; facets?: Record<string, unknown> }

    assert.equal(queried.sessions.length, 1)
    const row = queried.sessions[0]!
    assert.equal(row.sessionId, projectSessionId)
    assert.equal(row.projectSessionId, projectSessionId)
    assert.equal(row.nativeSessionId, 'agy-native-001')
    assert.equal(row.adapterId, 'agy')
    assert.equal(row.domainKey, 'area-data-platform')
    assert.equal(row.canContinue, true)
    assert.ok(!String(row.title).includes('ghp_1234567890abcdefghij123456'), 'title must redact secrets')
    assert.ok(String(row.title).includes('[REDACTED_GITHUB_TOKEN]'))

    const textRead = await callAs(member, {
      action: 'project-session.text.read',
      projectId,
      sessionId: projectSessionId,
      fromTurn: 1,
    }) as { session: Record<string, unknown>; turns: Array<Record<string, unknown>> }

    assert.equal(textRead.turns.length, 2)
    assert.equal(textRead.turns[0]!.redacted, true)
    assert.ok(!String(textRead.turns[0]!.content).includes('secret_token_1234567890abcdef'))

    await assert.rejects(
      () => callAs(viewer, { action: 'project-session.query', projectId }),
      /permission-denied/,
    )

    await assert.rejects(
      () => callAs(member, {
        action: 'project-session.domain.set',
        operationId: `dom-member-denied-${randomUUID()}`,
        projectId,
        sessionId: projectSessionId,
        domainKey: 'area-collaboration',
      }),
      (err: unknown) => (err as { status?: number })?.status === 403,
    )

    await assert.rejects(
      () => callAs(owner, {
        action: 'project-session.domain.set',
        operationId: `dom-unknown-${randomUUID()}`,
        projectId,
        sessionId: projectSessionId,
        domainKey: 'area-does-not-exist',
      }),
      (err: unknown) => (err as { status?: number })?.status === 404,
    )

    const managerUpdated = await callAs(manager, {
      action: 'project-session.domain.set',
      operationId: `dom-manager-${randomUUID()}`,
      projectId,
      sessionId: projectSessionId,
      domainKey: 'area-collaboration',
    }) as Record<string, unknown>
    assert.equal(managerUpdated.domainKey, 'area-collaboration')
    assert.equal(managerUpdated.attributionSource, 'explicit')

    const clearedDomain = await callAs(owner, {
      action: 'project-session.domain.set',
      operationId: `dom-clear-${randomUUID()}`,
      projectId,
      sessionId: projectSessionId,
      domainKey: null,
    }) as Record<string, unknown>
    assert.equal(clearedDomain.domainKey, null)
    assert.equal(clearedDomain.attributionSource, 'project-fallback')

    const updatedDomain = await callAs(owner, {
      action: 'project-session.domain.set',
      operationId: `dom-${randomUUID()}`,
      projectId,
      sessionId: projectSessionId,
      domainKey: 'area-collaboration',
    }) as Record<string, unknown>
    assert.equal(updatedDomain.domainKey, 'area-collaboration')
    assert.equal(updatedDomain.attributionSource, 'explicit')

    await callAs(owner, {
      action: 'project-session.reference.add',
      projectId,
      sessionId: projectSessionId,
      referenceId: `task-ref-${randomUUID().slice(0, 8)}`,
      label: '任务 task-99',
      taskId: 'task-99',
      createdBy: owner.subject,
      taskMeta: {
        taskTitle: '重构统一会话',
        primaryDomain: 'area-agent-runtime',
        relatedDomains: ['area-data-platform'],
      },
    }, { componentId: 'team-collaboration-server' })

    const afterLink = await callAs(member, {
      action: 'project-session.query',
      projectId,
      taskLinkState: 'linked',
      domainKey: 'area-data-platform',
    }) as { sessions: Array<Record<string, unknown>> }
    assert.equal(afterLink.sessions.length, 1)
    assert.equal(afterLink.sessions[0]!.domainKey, 'area-agent-runtime')
    assert.equal(afterLink.sessions[0]!.attributionSource, 'task-inherited')

    await assert.rejects(
      () => callAs(owner, {
        action: 'project-session.domain.set',
        operationId: `dom-blocked-${randomUUID()}`,
        projectId,
        sessionId: projectSessionId,
        domainKey: 'area-collaboration',
      }),
      (err: unknown) => (err as { status?: number })?.status === 409,
    )

    const refs = (afterLink.sessions[0]!.taskRefs as Array<{ referenceId?: string }>) ?? []
    assert.equal(refs.length, 1)
    await callAs(owner, {
      action: 'project-session.reference.remove',
      projectId,
      referenceId: refs[0]!.referenceId,
    }, { componentId: 'team-collaboration-server' })

    const revoked = await callAs(owner, {
      action: 'project-session.revoke',
      projectId,
      sessionId: projectSessionId,
    }) as { revoked: boolean }
    assert.equal(revoked.revoked, true)

    const afterRevoke = await callAs(member, { action: 'project-session.query', projectId }) as { sessions: unknown[] }
    assert.equal(afterRevoke.sessions.length, 0)
  } finally {
    await close()
  }
})

caseTest('Target-2: text-ready sessions without native snapshots fork cleanly via context-package', {
  category: 'unit',
  reason: 'Verifies that a text-ready project session can be continued via ProjectSessionClient context-package fork without requiring native binary snapshots.',
}, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'unified-text-fork-'))
  try {
    const dataDir = join(root, 'data')
    const workDir = join(root, 'work')
    await mkdir(dataDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    const businessUrl = 'http://127.0.0.1:45832'
    const identity = { contractVersion: 1 as const, subject: 'user-1', serviceBindingId: `sha256:${sha256(new URL(businessUrl).href)}` }

    let capturedPlan: Record<string, unknown> | undefined
    const client = new ProjectSessionClient({ dataDir, businessUrl }, {
      async materialize() {
        throw new Error('Materialize must not be called for text-only context-package fork')
      },
    } as never, () => true)

    const peer: CallClientPlugin = async (componentId, rawInput) => {
      const input = (rawInput ?? {}) as Record<string, unknown>
      if (componentId === 'account-access' && input.action === 'request-identity') return identity
      if (componentId === 'account-access' && input.action === 'invoke-bound') {
        const inner = input.input as Record<string, unknown>
        if (inner.action === 'project-session.get') {
          return {
            sessionId: 'ps-text-1',
            scope: { kind: 'project-session', projectId: 'proj-1' },
            bindingId: 'ps-text-1',
            scopeRevision: 1,
            streamId: 'stream-text-1',
            ownerId: 'user-author',
            selection: 'entire-session',
            identity: { adapterId: 'agy', instanceId: 'device', nativeSessionId: 'agy-text-1', workspaceId: 'ws' },
            title: 'AGY Session',
            hasTextIndex: true,
            textVersion: 'text-001',
          }
        }
        if (inner.action === 'project-session.text.read') {
          assert.equal(inner.view, 'qa')
          assert.equal(inner.version, 'text-001')
          return {
            version: 'text-001',
            sourceRevision: 1,
            turns: [
              { turnId: 't1', turnNumber: 1, role: 'user', phase: 'unknown', content: 'Investigate startup latency', redacted: false, createdAt: '2026-12-18T08:00:00.000Z' },
              { turnId: 't2', turnNumber: 2, role: 'assistant', phase: 'unknown', content: 'Found redundant scan in src/app.ts', redacted: false, createdAt: '2026-12-18T08:01:00.000Z' },
            ],
            nextFromTurn: null,
          }
        }
      }
      if (componentId === 'project-management' && input.action === 'binding.resolve') {
        return { valid: true, root: workDir }
      }
      if (componentId === 'agent-management' && input.action === 'context.prepare') {
        capturedPlan = input.plan as Record<string, unknown>
        return {
          requestId: input.requestId,
          projectId: 'proj-1',
          preparation: 'prepared',
          start: 'pending',
          context: 'pending',
        }
      }
      throw new Error(`Unexpected peer call ${componentId}:${String(input.action)}`)
    }

    const receipt = await client.call({
      action: 'project-session.fork.prepare',
      mode: 'qa',
      projectId: 'proj-1',
      sessionId: 'ps-text-1',
      requestId: 'req-text-fork-1',
      owner: { adapterId: 'agy', instanceId: 'agy', environment: 'local' },
      directory: { bindingId: 'bind-1', expectedRevision: 1 },
      configuration: { role: 'default', model: 'default' },
      expectedIdentity: identity,
    }, peer) as Record<string, unknown>

    assert.equal(receipt.forkMode, 'context-package')
    assert.equal(receipt.stage, 'prepared')
    assert.ok(capturedPlan, 'context.prepare must receive plan built from redacted text index')
    const inlineValue = ((capturedPlan!.manifest as Record<string, unknown>).inlineContext as Record<string, unknown>).value as Record<string, unknown>
    assert.equal(inlineValue.title, 'AGY Session')
    assert.equal((inlineValue.recentMessages as unknown[]).length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Target-3: declarative sessionEnvVars contract + pending task-link reconciliation + batch task association work without adapter ID hardcoding', {
  category: 'unit',
  reason: 'Verifies synthetic adapters declare sessionEnvVars cleanly, task writes auto-link immediately or via pending queue upon upload, and batch linking works idempotently.',
}, async () => {
  const desc = checkedAdapterDescription({
    id: 'synthetic-agent',
    name: 'Synthetic Agent',
    toolType: 'synthetic-agent',
    uiBundleId: 'agent-adapter-synthetic',
    actions: ['adapter.probe'],
    sessionCapabilities: {
      capture: true,
      export: true,
      import: false,
      sessionIdFormat: 'opaque',
      canonicalToolId: 'synthetic-agent',
      sessionEnvVars: ['SYNTHETIC_AGENT_SESSION_ID'],
    },
  }, 'agent-adapter-synthetic')
  assert.deepEqual(desc.sessionCapabilities?.sessionEnvVars, ['SYNTHETIC_AGENT_SESSION_ID'])

  assert.throws(() => checkedAdapterDescription({
    id: 'synthetic-agent',
    name: 'Synthetic Agent',
    uiBundleId: 'agent-adapter-synthetic',
    actions: ['adapter.probe'],
    sessionCapabilities: { sessionEnvVars: ['lowercase_bad'] },
  }, 'agent-adapter-synthetic'))

  const { call, close } = await openSplitServices('pending-links')
  try {
    const projectId = `proj-${randomUUID().slice(0, 8)}`
    const owner = { subject: 'user-owner' }
    const callPlugin: CallBusinessPlugin = async (componentId, input) => {
      if (componentId === 'project-management-server' && (input as Record<string, unknown>).action === 'project.access.resolve') {
        return { subject: owner.subject, projectId, access: 'member', permissions: { read: true, write: true, manage: true } }
      }
      throw new Error(`Unexpected callPlugin ${componentId}`)
    }

    const pendingRes = await call({
      action: 'project-session.pending-task-link.register',
      projectId,
      adapterId: 'synthetic-agent',
      nativeSessionId: 'synth-sess-100',
      taskId: 'task-auto-1',
      nodeId: 'node-dev-1',
      linkId: 'link-auto-1',
      label: '任务 task-auto-1 / 节点 node-dev-1',
      taskMeta: { taskTitle: '自动关联验证', primaryDomain: 'area-data-platform' },
    }, owner, { componentId: 'team-collaboration-server' }, callPlugin) as Record<string, unknown>
    assert.equal(pendingRes.linked, false)
    assert.equal(pendingRes.pending, true)

    const streamId = `stream-${randomUUID().slice(0, 8)}`
    await call({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${streamId}` },
      bindingId: `personal-${streamId}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-${randomUUID()}`,
      streamId,
      title: 'Synthetic work session',
      identity: { adapterId: 'synthetic-agent', instanceId: 'dev-1', nativeSessionId: 'synth-sess-100', workspaceId: 'ws-1' },
    }, owner, undefined, callPlugin)

    const indexed = await call({
      action: 'shared-session.index.upsert',
      operationId: `idx-${randomUUID()}`,
      streamId,
      adapterId: 'synthetic-agent',
      tool: 'synthetic-agent',
      title: 'Synthetic work session',
      text: sessionText([
        { turnId: 'u1', turnNumber: 1, role: 'user', content: 'Implement feature X cleanly', createdAt: '2026-12-18T11:00:00.000Z' },
        { turnId: 'a1', turnNumber: 2, role: 'assistant', content: 'Implemented feature X and ran tests', createdAt: '2026-12-18T11:01:00.000Z' },
      ]),
      projectAttribution: { projectId, domainKey: 'area-collaboration', attributionSource: 'repo-path' },
    }, owner, undefined, callPlugin) as Record<string, unknown>

    const queried = await call({
      action: 'project-session.query',
      projectId,
      taskId: 'task-auto-1',
    }, owner, undefined, callPlugin) as { sessions: Array<Record<string, unknown>> }

    assert.equal(queried.sessions.length, 1)
    assert.equal(queried.sessions[0]!.sessionId, indexed.projectSessionId)
    assert.equal(queried.sessions[0]!.domainKey, 'area-data-platform', 'task-inherited domain must apply after pending link reconciliation')

    const stream2 = `stream-${randomUUID().slice(0, 8)}`
    await call({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${stream2}` },
      bindingId: `personal-${stream2}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg2-${randomUUID()}`,
      streamId: stream2,
      title: 'Old backfilled session',
      identity: { adapterId: 'synthetic-agent', instanceId: 'dev-1', nativeSessionId: 'synth-sess-200', workspaceId: 'ws-1' },
    }, owner, undefined, callPlugin)
    const idx2 = await call({
      action: 'shared-session.index.upsert',
      operationId: `idx2-${randomUUID()}`,
      streamId: stream2,
      adapterId: 'synthetic-agent',
      tool: 'synthetic-agent',
      title: 'Old backfilled session',
      text: sessionText([
        { turnId: 'u1', turnNumber: 1, role: 'user', content: 'Backfilled historical session prompt', createdAt: '2026-12-18T09:00:00.000Z' },
        { turnId: 'a1', turnNumber: 2, role: 'assistant', content: 'Historical session result', createdAt: '2026-12-18T09:01:00.000Z' },
      ]),
      projectAttribution: { projectId, domainKey: 'area-data-platform', attributionSource: 'repo-path' },
    }, owner, undefined, callPlugin) as Record<string, unknown>

    const batch = await call({
      action: 'project-session.task-links.batch',
      projectId,
      taskId: 'task-batch-1',
      label: '任务 task-batch-1',
      sessionIds: [String(indexed.projectSessionId), String(idx2.projectSessionId)],
      taskMeta: { taskTitle: '批量归档任务', primaryDomain: 'area-data-platform' },
    }, owner, { componentId: 'team-collaboration-server' }, callPlugin) as { linked: string[]; failed: unknown[] }

    assert.equal(batch.linked.length, 2)
    assert.deepEqual(batch.failed, [])
  } finally {
    await close()
  }
})

caseTest('Target-5: declarative sessionEnvVars resolves synthetic adapters with zero hardcoding and auto-links only on task write CLI actions', {
  category: 'unit',
  reason: 'Verifies Option 3 declarative session.current.env-keys / session.current.resolve with a synthetic adapter and confirms read CLI never auto-links while write CLI auto-links.',
}, async () => {
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0-test' })
  const agentCarrier = observedTestContext('unified-synth-agent')
  const taskCarrier = observedTestContext('unified-synth-task')
  const dataDir = await mkdtemp(join(tmpdir(), 'teams-unified-t5-'))
  try {
    const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
    const { default: teamCollaboration } = await import('../../../domain/team-collaboration/src/client/index.js')
    const { testAgentExtensions } = await import('../../support/agent-management/extension-registry-fixture.js')

    const syntheticComponents = {
      getSnapshot: () => ({
        revision: 1,
        components: [],
      }),
      subscribe: () => () => {},
    }
    const adapterPeer: CallClientPlugin = async (componentId, input) => {
      if ((componentId === 'agent-adapter-agy' || componentId === 'agent-adapter-pi') && (input as { action?: string })?.action === 'adapter.describe') {
        const outer = componentId === 'agent-adapter-pi'
        return {
          id: outer ? 'synthetic-parent' : 'synthetic-probe',
          name: 'Synthetic Probe',
          uiBundleId: componentId,
          actions: ['adapter.probe'],
          sessionCapabilities: {
            capture: true,
            export: false,
            import: false,
            sessionIdFormat: 'opaque',
            sessionEnvVars: outer ? ['SYNTH_PARENT_ID'] : ['SYNTH_PROBE_SESSION_ID', 'SYNTH_PROBE_ALIAS'],
          },
        }
      }
      if (componentId.startsWith('agent-adapter-') && (input as { action?: string })?.action === 'adapter.describe') {
        const id = componentId.slice('agent-adapter-'.length)
        return {
          id,
          name: id,
          uiBundleId: componentId,
          actions: ['adapter.probe'],
          sessionCapabilities: {
            capture: false,
            export: false,
            import: false,
            sessionIdFormat: 'opaque',
          },
        }
      }
      throw new Error(`Unexpected adapter peer call ${componentId}:${JSON.stringify(input)}`)
    }
    await agentManagement(agentCarrier.context, {
      dataDir: join(dataDir, 'agent'),
      businessUrl: 'https://teams.example.test',
      extensions: testAgentExtensions(['agent-adapter-agy', 'agent-adapter-pi']),
      components: syntheticComponents as never,
      dependencies: { call: adapterPeer } as never,
    })
    teamCollaboration(taskCarrier.context, {
      dataDir: join(dataDir, 'task'),
      businessUrl: 'https://teams.example.test',
    })

    const agentPlugin = agentCarrier.context.get('agent-management') as {
      call(input: unknown, peer?: CallClientPlugin): Promise<unknown>
    }
    const taskPlugin = taskCarrier.context.get('team-collaboration') as {
      call(input: unknown, peer?: CallClientPlugin, caller?: unknown, requestContext?: unknown): Promise<unknown>
    }

    const envKeysResult = await agentPlugin.call({ action: 'session.current.env-keys' }, adapterPeer) as { envKeys: string[] }
    assert.ok(envKeysResult.envKeys.includes('SYNTH_PROBE_SESSION_ID'))

    const resolved = await agentPlugin.call({
      action: 'session.current.resolve',
      env: { SYNTH_PROBE_SESSION_ID: 'synth-live-999', UNRELATED_SECRET: 'ignored' },
    }, adapterPeer) as Record<string, unknown>
    assert.equal(resolved.resolved, true)
    assert.equal(resolved.adapterId, 'synthetic-probe')
    assert.equal(resolved.nativeSessionId, 'synth-live-999')
    assert.equal(resolved.envKey, 'SYNTH_PROBE_SESSION_ID')
    assert.deepEqual(await agentPlugin.call({
      action: 'session.current.resolve',
      env: { SYNTH_PROBE_SESSION_ID: 'synth-live-999', SYNTH_PROBE_ALIAS: 'synth-live-999' },
    }, adapterPeer), resolved)
    for (const conflict of [{ SYNTH_PROBE_ALIAS: 'other' }, { SYNTH_PARENT_ID: 'synth-live-999' }]) {
      assert.deepEqual(await agentPlugin.call({
        action: 'session.current.resolve',
        env: { SYNTH_PROBE_SESSION_ID: 'synth-live-999', ...conflict },
      }, adapterPeer), { resolved: false })
    }

    const unresolved = await agentPlugin.call({
      action: 'session.current.resolve',
      env: { OTHER_VAR: 'nope' },
    }, adapterPeer) as Record<string, unknown>
    assert.equal(unresolved.resolved, false)

    const autoLinkCalls: Array<Record<string, unknown>> = []
    let resolveCalls = 0
    const taskPeer: CallClientPlugin = async (componentId, input) => {
      const req = input as Record<string, unknown>
      if (componentId === 'agent-management' && req.action === 'session.current.resolve') {
        resolveCalls += 1
        return await agentPlugin.call(req, adapterPeer)
      }
      if (componentId === 'account-access' && req.action === 'request-identity') {
        return { contractVersion: 1, subject: 'owner-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
      }
      if (componentId === 'account-access' && req.action === 'invoke-bound') {
        const payload = (req.input ?? req.payload) as Record<string, unknown>
        if (payload.action === 'task.list') {
          return { items: [] }
        }
        if (payload.action === 'task.create') {
          return { task: { taskId: 'task-synth-1', title: 'Synthetic Task' } }
        }
        if (payload.action === 'task.session.auto-link') {
          autoLinkCalls.push(payload)
          return { outcome: 'pending' }
        }
      }
      throw new Error(`Unexpected task peer call ${componentId}:${JSON.stringify(input)}`)
    }

    const cliRequestContext = {
      cliSessionContext: {
        env: { SYNTH_PROBE_SESSION_ID: 'synth-live-999' },
        cwd: '/work/repo',
      },
    }

    const readRes = await taskPlugin.call({
      action: 'unified-task.cli.read',
      values: {
        kind: 'task.list',
        input: JSON.stringify({ scope: { projectId: 'proj-1' }, input: { limit: 20 } }),
      },
    }, taskPeer, undefined, cliRequestContext) as Record<string, unknown>
    assert.equal(readRes.status, 'ok')
    assert.equal(resolveCalls, 0)
    assert.equal(autoLinkCalls.length, 0)

    const write = {
      action: 'unified-task.cli.write',
      values: {
        kind: 'task.create',
        'operation-id': 'op-synth-create-1',
        input: JSON.stringify({
          scope: { projectId: 'proj-1', taskId: 'task-synth-1' },
          input: { title: 'Synthetic Task', goal: 'Verify auto-link', completionCriteria: 'Done' },
        }),
      },
    }
    const writeRes = await taskPlugin.call(write, taskPeer, undefined, cliRequestContext) as { status: string; value?: { sessionAutoLink?: Record<string, unknown> } }
    assert.equal(writeRes.status, 'ok')
    assert.equal(resolveCalls, 1)
    assert.equal(autoLinkCalls.length, 1)
    assert.equal(autoLinkCalls[0]!.adapterId, 'synthetic-probe')
    assert.equal(autoLinkCalls[0]!.nativeSessionId, 'synth-live-999')
    assert.equal(autoLinkCalls[0]!.trigger, 'task.create')
    assert.equal(writeRes.value?.sessionAutoLink?.status, 'pending')
    const nested = await taskPlugin.call({
      ...write, values: { ...write.values, 'operation-id': 'op-synth-nested' },
    }, taskPeer, undefined, {
      cliSessionContext: { cwd: '/work/repo', env: { SYNTH_PARENT_ID: 'outer', SYNTH_PROBE_SESSION_ID: 'inner' } },
    }) as typeof writeRes
    assert.equal(nested.status, 'ok')
    assert.equal(nested.value?.sessionAutoLink?.status, 'unresolved')
    assert.equal(autoLinkCalls.length, 1)
  } finally {
    await agentCarrier.context.fiber.dispose()
    await taskCarrier.context.fiber.dispose()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('project task writes link the verified launch session without a shell session variable', {
  category: 'unit',
  reason: 'Runs the collaboration CLI with controlled launch receipts and account calls, including cross-project writes and a missing native source.',
}, async () => {
  const { default: teamCollaboration } = await import('../../../domain/team-collaboration/src/client/index.js')
  const { taskAssistantSessionScope } = await import('../../../domain/team-collaboration/src/shared/assistant-scope.js')
  const carrier = observedTestContext('project-session-link')
  const dataDir = await mkdtemp(join(tmpdir(), 'project-session-link-'))
  const businessUrl = 'https://teams.example.test/'
  const authority = { subject: 'member', serviceBindingId: 'sha256:' + sha256(businessUrl) }
  const owner = { adapterId: 'synthetic-probe', instanceId: 'instance', environment: 'local' }
  const componentId = 'team-collaboration'
  const context = (sessionId: string) => JSON.stringify({
    contractVersion: 1, componentId, authority, scope: { projectId: 'project' }, workId: 'work',
    source: { owner, sessionId, cwd: '/shared' }, locator: { componentId, requestId: 'launch' },
  })
  const links: Record<string, unknown>[] = []
  let failLink = false
  const peer: CallClientPlugin = async (component, raw) => {
    const request = raw as Record<string, unknown>
    if (component === 'agent-management' && request.action === 'work.get') return {
      contractVersion: 1, requestId: 'launch', requestSha256: 'digest', launch: 'confirmed',
      localReference: { clientNodeId: 'device' }, authority: { subject: 'member', serviceBinding: businessUrl },
      intent: { projectId: 'project', owner, business: { componentId, purpose: 'project-stage', objects: [{ type: 'project-work', id: 'work' }] } },
      native: { sessionId: 'origin', cwd: '/shared' }, context: { cliCapability: taskAssistantSessionScope({}) },
    }
    if (component === 'account-access' && request.action === 'request-identity') return { contractVersion: 1, ...authority }
    if (component === 'account-access' && request.action === 'invoke-bound') {
      const command = request.input as Record<string, unknown>
      if (command.action === 'project.work.get') return { work: { actorId: 'member', attempts: [{ requestId: 'launch', requestDigest: 'digest' }] } }
      if (command.action === 'task.create') return { committed: true, scope: command.scope }
      if (command.action === 'task.session.auto-link') {
        if (failLink) throw new Error('link unavailable')
        links.push(command)
        return { outcome: 'pending' }
      }
    }
    throw new Error('Unexpected call ' + component + ':' + request.action)
  }
  try {
    teamCollaboration(carrier.context, { dataDir, businessUrl, device: { nodeId: 'device', bind: async () => ({}) } })
    const plugin = carrier.context.get(componentId) as { call(input: unknown, peer: CallClientPlugin): Promise<{
      status: string; value: { committed: boolean; scope: { projectId: string; taskId: string }; sessionAutoLink: { status: string } }
    }> }
    const create = async (operation: string, sessionId?: string, project = 'project') => {
      const result = await plugin.call({ action: 'unified-task.cli.write', values: {
        kind: 'task.create', 'operation-id': operation, project, ...(sessionId && { context: context(sessionId) }),
        input: JSON.stringify({ input: { title: 'Source session', goal: 'Link', completionCriteria: 'Traceable' } }),
      } }, peer)
      assert.equal(result.status, 'ok')
      assert.equal(result.value.committed, true)
      return result.value
    }
    const first = await create('one', 'origin')
    assert.equal(first.sessionAutoLink.status, 'pending')
    assert.deepEqual(links, [{ action: 'task.session.auto-link', adapterId: owner.adapterId, nativeSessionId: 'origin',
      scope: { projectId: 'project', taskId: first.scope.taskId }, trigger: 'task.create' }])
    assert.deepEqual((await create('one', 'origin')).scope, first.scope)
    assert.notEqual((await create('two', 'origin')).scope.taskId, first.scope.taskId)
    assert.equal((await create('three', 'other')).sessionAutoLink.status, 'error')
    assert.equal((await create('four', 'origin', 'different')).sessionAutoLink.status, 'unresolved')
    assert.equal((await create('five')).sessionAutoLink.status, 'unresolved')
    failLink = true
    assert.equal((await create('six', 'origin')).sessionAutoLink.status, 'error')
    assert.equal(links.length, 3)
  } finally {
    await carrier.context.fiber.dispose()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('P1-1 & P1-2: cross-project upsert rejects before writing turns, and revoked sessions are not re-shared by passive scan', {
  category: 'unit',
  reason: 'Regression test against real SharedSessionService proving (1) cross-project index.upsert never leaks turns into Project A and (2) revoking a versioned session prevents passive re-sharing under a new streamId while allowing explicit re-attach.',
}, async () => {
  const { archiveDb: db, storage, call, close } = await openSplitServices('p1-1-2')
  try {
    const projA = `proj-a-${randomUUID().slice(0, 8)}`
    const projB = `proj-b-${randomUUID().slice(0, 8)}`
    const owner = { subject: 'user-owner' }
    const memberA = { subject: 'user-member-a' }
    const memberB = { subject: 'user-member-b' }

    const callAs = (principal: { subject: string }, body: Record<string, unknown>) =>
      call(body, principal, undefined, async (componentId, raw) => {
        const req = raw as Record<string, unknown>
        if (componentId === 'project-management-server' && req.action === 'project.access.resolve') {
          const pid = String(req.projectId)
          if ((pid === projA && principal.subject === memberB.subject) || (pid === projB && principal.subject === memberA.subject)) {
            return { subject: principal.subject, projectId: pid, access: 'none', permissions: { read: false, write: false, manage: false } }
          }
          return { subject: principal.subject, projectId: pid, access: 'member', permissions: { read: true, write: true, manage: principal.subject === owner.subject } }
        }
        throw new Error(`Unexpected callPlugin ${componentId}:${String(req.action)}`)
      })

    const sharedStream = `stream-cross-${randomUUID().slice(0, 8)}`
    await callAs(owner, {
      scope: { kind: 'personal-session', sessionSpaceId: `space-${sharedStream}` },
      bindingId: `personal-${sharedStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-cross-${randomUUID()}`,
      streamId: sharedStream,
      title: 'Project A original work',
      identity: { adapterId: 'codex', instanceId: 'dev-1', nativeSessionId: 'native-cross-1', workspaceId: 'ws-a' },
    })

    const indexedA = await callAs(owner, {
      action: 'shared-session.index.upsert',
      streamId: sharedStream,
      adapterId: 'codex',
      tool: 'codex',
      title: 'Project A original work',
      text: sessionText([
        { turnId: 'a1', turnNumber: 1, role: 'user', content: 'Project A prompt', createdAt: '2026-12-18T10:00:00.000Z' },
        { turnId: 'a2', turnNumber: 2, role: 'assistant', content: 'Project A answer', createdAt: '2026-12-18T10:01:00.000Z' },
      ]),
      projectAttribution: { projectId: projA },
    }) as { projectSessionId: string }

    await assert.rejects(
      () => callAs(owner, {
        action: 'shared-session.index.upsert',
        streamId: sharedStream,
        adapterId: 'codex',
        tool: 'codex',
        title: 'Project B secret work',
        text: sessionText([
          { turnId: 'b3', turnNumber: 3, role: 'user', content: 'SECRET_PROJECT_B_CONFIDENTIAL_TURN', createdAt: '2026-12-18T10:05:00.000Z' },
        ]),
        projectAttribution: { projectId: projB },
      }),
      (err: unknown) => (err as { status?: number })?.status === 409,
    )

    const readA = await callAs(memberA, {
      action: 'project-session.text.read',
      projectId: projA,
      sessionId: indexedA.projectSessionId,
    }) as { session: { title: string }; turns: Array<{ content: string }> }
    assert.equal(readA.turns.length, 2)
    assert.equal(readA.turns.some(t => t.content.includes('SECRET_PROJECT_B_CONFIDENTIAL_TURN')), false)
    assert.equal(readA.session.title, 'Project A original work')

    const queryB = await callAs(memberB, { action: 'project-session.query', projectId: projB }) as { sessions: unknown[] }
    assert.equal(queryB.sessions.length, 0)

    const originalStream = `original-${randomUUID().slice(0, 8)}`
    const nativeId = 'native-revoke-01'
    await callAs(owner, {
      scope: { kind: 'personal-session', sessionSpaceId: `original-space-${originalStream}` },
      bindingId: `personal-${originalStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-original-${randomUUID()}`,
      streamId: originalStream,
      title: 'Original session to revoke',
      identity: { adapterId: 'agy', instanceId: 'original-import', nativeSessionId: nativeId, workspaceId: 'original-ws' },
    })
    const originalIdx = await callAs(owner, {
      action: 'shared-session.index.upsert',
      streamId: originalStream,
      adapterId: 'agy',
      tool: 'agy',
      title: 'Original session to revoke',
      text: sessionText([
        { turnId: 'l1', turnNumber: 1, role: 'user', content: 'Original question', createdAt: '2026-12-18T08:00:00.000Z' },
        { turnId: 'l2', turnNumber: 2, role: 'assistant', content: 'Original answer', createdAt: '2026-12-18T08:01:00.000Z' },
      ]),
      projectAttribution: { projectId: projB },
    }) as { projectSessionId: string }

    const revokeRes = await callAs(owner, {
      action: 'project-session.revoke',
      projectId: projB,
      sessionId: originalIdx.projectSessionId,
    }) as { revoked: boolean }
    assert.equal(revokeRes.revoked, true)

    const newClientStream = `client-stream-${randomUUID().slice(0, 8)}`
    await callAs(owner, {
      scope: { kind: 'personal-session', sessionSpaceId: `space-${newClientStream}` },
      bindingId: `personal-${newClientStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-new-${randomUUID()}`,
      streamId: newClientStream,
      title: 'Original session re-scanned passively',
      identity: { adapterId: 'agy', instanceId: 'mac-local', nativeSessionId: nativeId, workspaceId: 'local-ws' },
    })
    const writes = storage.activity.writes
    const passiveRes = await callAs(owner, {
      action: 'shared-session.index.upsert',
      streamId: newClientStream,
      adapterId: 'agy',
      tool: 'agy',
      title: 'Original session re-scanned passively',
      text: sessionText([
        { turnId: 'l1', turnNumber: 1, role: 'user', content: 'Original question', createdAt: '2026-12-18T08:00:00.000Z' },
        { turnId: 'l2', turnNumber: 2, role: 'assistant', content: 'Original answer', createdAt: '2026-12-18T08:01:00.000Z' },
        { turnId: 'l3', turnNumber: 3, role: 'user', content: 'Follow-up after revoke', createdAt: '2026-12-18T08:05:00.000Z' },
      ]),
      projectAttribution: { projectId: projB },
    }) as { projectSessionId?: string; excluded?: boolean; turnCount?: number }
    assert.equal(passiveRes.projectSessionId, undefined, 'passive scan must not re-share a revoked session')
    assert.equal(passiveRes.excluded, true, 'passive scan on revoked session must short-circuit as excluded')
    assert.equal(passiveRes.turnCount, 0, 'passive scan on revoked session must not persist private turns')
    assert.equal(storage.activity.writes, writes)
    const leakedTurns = (await db.query<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${tableName(db, 'ss_text_blocks')} WHERE stream_id = ?`, [newClientStream])).rows[0]
    assert.equal(Number(leakedTurns?.cnt ?? 0), 0, 'no turns may be persisted for excluded passive scan')

    const queryAfterPassive = await callAs(memberB, { action: 'project-session.query', projectId: projB }) as { sessions: unknown[] }
    assert.equal(queryAfterPassive.sessions.length, 0)

    const explicitRes = await callAs(owner, {
      action: 'shared-session.index.upsert',
      streamId: newClientStream,
      adapterId: 'agy',
      tool: 'agy',
      title: 'Original session explicitly re-shared',
      projectAttribution: { projectId: projB, explicit: true },
    }) as { projectSessionId?: string; streamId: string }
    assert.equal(explicitRes.projectSessionId, originalIdx.projectSessionId)
    assert.equal(explicitRes.streamId, originalStream)
    const restored = await callAs(memberB, { action: 'project-session.text.read', projectId: projB, sessionId: explicitRes.projectSessionId }) as ProjectSessionTextPage
    assert.deepEqual(restored.turns.map(t => t.turnId), ['l1', 'l2'])
  } finally {
    await close()
  }
})

caseTest('P1-3: text-only session continuation passes REAL ContextPackages manifest validation, real context.authorize, load, and revoke invalidation', {
  category: 'unit',
  reason: 'Regression test wiring real SharedSessionService + real ProjectSessionClient + real ContextPackages (no mocked context.prepare) for text-only continuation.',
}, async () => {
  const { call, close } = await openSplitServices('p1-3-real-ctx')
  const root = await mkdtemp(join(await realpath(tmpdir()), 'unified-p1-3-'))
  try {
    const dataDir = join(root, 'data')
    const ctxDataDir = join(root, 'ctx')
    const workDir = join(root, 'work')
    await mkdir(dataDir, { recursive: true })
    await mkdir(ctxDataDir, { recursive: true })
    await mkdir(workDir, { recursive: true })

    const projectId = `proj-text-cont-${randomUUID().slice(0, 8)}`
    const businessUrl = 'http://127.0.0.1:45832'
    const serviceBinding = new URL(businessUrl).href
    const owner = { subject: 'user-text-owner' }
    const identity = { contractVersion: 1 as const, subject: owner.subject, serviceBindingId: `sha256:${sha256(serviceBinding)}` }
    const authority = { subject: owner.subject, serviceBinding, deviceId: 'dev-mac-1' }

    const serverCall = (body: Record<string, unknown>, targetComponent?: string) =>
      call(body, owner, undefined, async (componentId, raw) => {
        if (componentId === 'project-management-server' && (raw as Record<string, unknown>).action === 'project.access.resolve') {
          return { subject: owner.subject, projectId, access: 'member', permissions: { read: true, write: true, manage: true } }
        }
        throw new Error(`Unexpected server callPlugin ${componentId}`)
      }, targetComponent)

    const streamId = `original-text-only-${randomUUID().slice(0, 8)}`
    await serverCall({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${streamId}` },
      bindingId: `personal-${streamId}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-t3-${randomUUID()}`,
      streamId,
      title: 'Text-only Codex session',
      identity: { adapterId: 'codex', instanceId: 'dev-1', nativeSessionId: 'codex-text-only-1', workspaceId: 'ws-1' },
    })
    const indexed = await serverCall({
      action: 'shared-session.index.upsert',
      streamId,
      adapterId: 'codex',
      tool: 'codex',
      title: 'Text-only Codex session',
      touchedFiles: ['src/worker.ts'],
      text: sessionText([
        { turnId: 't1', turnNumber: 1, role: 'user', content: 'Refactor worker retry queue', createdAt: '2026-12-18T12:00:00.000Z' },
        { turnId: 't2', turnNumber: 2, role: 'assistant', content: 'Refactored src/worker.ts with exponential backoff', createdAt: '2026-12-18T12:01:00.000Z' },
      ]),
      projectAttribution: { projectId },
    }) as { projectSessionId: string }

    const client = new ProjectSessionClient({ dataDir, businessUrl }, {
      async materialize() {
        throw new Error('Materialize must not be called for text-only continuation')
      },
    } as never, () => true)

    let authorizeCount = 0
    const realContextPackages = new ContextPackages(ctxDataDir, {
      async authorize(resourceId: string, _componentId: string, _plan?: ContextPackagePlan) {
        authorizeCount += 1
        const res = await client.call({
          action: 'context.authorize',
          projectId: resourceId,
          requestId: 'req-real-text-cont-1',
          expectedIdentity: identity,
        }, peer) as { subject: string; serviceBinding: string }
        return { ...res, deviceId: authority.deviceId }
      },
      async directory() {
        return workDir
      },
      async content() {
        throw new Error('No external materials expected for inline text-only continuation')
      },
      async capabilities() {
        return { contextPackage: true, mechanism: 'native' as const }
      },
      async load(input) {
        return {
          requestId: input.requestId,
          manifestSha256: input.manifestSha256,
          context: 'loaded',
          start: 'started',
          evidence: { kind: 'native-context-ack', packageSha256: input.manifestSha256 },
          native: { sessionId: 'child-codex-session-01', cwd: workDir },
        }
      },
      async get(input) {
        return {
          requestId: input.requestId,
          manifestSha256: input.manifestSha256,
          context: 'loaded',
          start: 'started',
          evidence: { kind: 'native-context-ack', packageSha256: input.manifestSha256 },
          native: { sessionId: 'child-codex-session-01', cwd: workDir },
        }
      },
    })

    const peerInstanceId = randomUUID()
    const peer: CallClientPlugin = async (componentId, rawInput) => {
      const input = (rawInput ?? {}) as Record<string, unknown>
      if (componentId === 'account-access' && input.action === 'request-identity') return identity
      if (componentId === 'account-access' && input.action === 'invoke-bound') {
        return await serverCall(input.input as Record<string, unknown>, typeof input.componentId === 'string' ? input.componentId : undefined)
      }
      if (componentId === 'data-platform') {
        if (input.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
        if (input.action === 'shared-session.queue.status') return { sourceIdentity: { instanceId: peerInstanceId }, sources: [] }
        if (input.action === 'shared-session.capture') return { outcome: 'queued', streamId: 'child-stream-text-cont-1' }
        if (input.action === 'shared-session.drain') return { completed: 0, remaining: 1 }
      }
      if (componentId === 'project-management' && input.action === 'binding.resolve') {
        return { valid: true, root: workDir }
      }
      if (componentId === 'agent-management' && input.action === 'session.export.capabilities') {
        return {
          supported: true,
          format: 'codex-rollout-jsonl',
          source: { nativeOwner: input.owner },
        }
      }
      if (componentId === 'agent-management' && ['context.prepare', 'context.load', 'context.get'].includes(String(input.action))) {
        return await realContextPackages.call('session-management', input as unknown as ContextPackageCommand, authority)
      }
      throw new Error(`Unexpected peer call ${componentId}:${String(input.action)}`)
    }

    const prepared = await client.call({
      action: 'project-session.fork.prepare',
      mode: 'qa',
      projectId,
      sessionId: indexed.projectSessionId,
      requestId: 'req-real-text-cont-1',
      owner: { adapterId: 'codex', instanceId: 'codex', environment: 'local' },
      directory: { bindingId: 'bind-1', expectedRevision: 1 },
      configuration: { role: 'default', model: 'default' },
      expectedIdentity: identity,
    }, peer) as Record<string, unknown>

    assert.equal(prepared.forkMode, 'context-package')
    assert.equal(prepared.stage, 'prepared')
    assert.ok(authorizeCount >= 1, 'real ContextPackages.prepare must invoke real context.authorize')

    const loaded = await client.call({
      action: 'project-session.fork.load',
      projectId,
      requestId: 'req-real-text-cont-1',
      expectedIdentity: identity,
    }, peer) as Record<string, unknown>

    assert.equal(loaded.historyLoaded, true)
    assert.equal((loaded.native as { sessionId?: string })?.sessionId, 'child-codex-session-01')
    assert.ok(typeof loaded.projectSessionId === 'string' && loaded.projectSessionId.length > 0)

    const fetched = await client.call({
      action: 'project-session.fork.get',
      projectId,
      requestId: 'req-real-text-cont-1',
      expectedIdentity: identity,
    }, peer) as Record<string, unknown>
    assert.equal(fetched.projectSessionId, loaded.projectSessionId)

    const parentRevokeBlocked = await serverCall({ action: 'project-session.revoke', projectId, sessionId: indexed.projectSessionId }) as { revoked: boolean }
    assert.equal(parentRevokeBlocked.revoked, false, 'text-only parent with derived child must not be revocable until child is revoked')
    const parentChildren = await serverCall({ action: 'project-session.children.get', projectId, sessionId: indexed.projectSessionId }) as { children: Array<{ sessionId?: string }> }
    assert.equal(parentChildren.children.length, 1)
    assert.equal(parentChildren.children[0]!.sessionId, loaded.projectSessionId)

    assert.equal((await serverCall({ action: 'project-session.revoke', projectId, sessionId: loaded.projectSessionId }) as { revoked: boolean }).revoked, true)
    assert.equal((await serverCall({ action: 'project-session.revoke', projectId, sessionId: indexed.projectSessionId }) as { revoked: boolean }).revoked, true)
    await assert.rejects(
      () => client.call({
        action: 'context.authorize',
        projectId,
        requestId: 'req-real-text-cont-1',
        expectedIdentity: identity,
      }, peer),
      /not-found/,
    )
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('P1-5: DomainSessionBridge preserves all 105 turns across multi-batch ingest when converging onto an existing project session', {
  category: 'unit',
  reason: 'Regression test wiring real DomainSessionBridge + real SharedSessionService proving turns > MAX_TURNS_PER_INGEST (100) are never dropped when converging onto an existing project stream.',
}, async () => {
  const { call, close } = await openSplitServices('p1-5-bridge-batches')
  const root = await mkdtemp(join(await realpath(tmpdir()), 'unified-p1-5-'))
  try {
    const dataDir = join(root, 'data')
    const repoDir = join(root, 'repo')
    await mkdir(dataDir, { recursive: true })
    await mkdir(repoDir, { recursive: true })

    const projectId = `proj-p1-5-${randomUUID().slice(0, 8)}`
    const owner = { subject: 'user-bridge-owner' }
    const identity = { contractVersion: 1 as const, subject: owner.subject, serviceBindingId: `sha256:${sha256('http://127.0.0.1:45832/')}` }

    const serverCall = (body: Record<string, unknown>, targetComponent?: string) =>
      call(body, owner, undefined, async (componentId, raw) => {
        if (componentId === 'project-management-server' && (raw as Record<string, unknown>).action === 'project.access.resolve') {
          return { subject: owner.subject, projectId, access: 'member', permissions: { read: true, write: true, manage: true } }
        }
        throw new Error(`Unexpected server callPlugin ${componentId}`)
      }, targetComponent)

    const originalStream = `original-long-${randomUUID().slice(0, 8)}`
    const nativeSessionId = 'codex-long-session-105'
    await serverCall({
      scope: { kind: 'personal-session', sessionSpaceId: `original-space-${originalStream}` },
      bindingId: `personal-${originalStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-p1-5-${randomUUID()}`,
      streamId: originalStream,
      title: 'Existing long session',
      identity: { adapterId: 'codex', instanceId: 'original-import', nativeSessionId, workspaceId: 'original-ws' },
    })
    const seeded = await serverCall({
      action: 'shared-session.index.upsert',
      streamId: originalStream,
      adapterId: 'codex',
      tool: 'codex',
      title: 'Existing long session',
      projectAttribution: { projectId },
    }) as { projectSessionId: string }

    const bridge = new DomainSessionBridge({
      dataDir,
      consent: () => true,
      logger: { info() {}, warn() {}, error() {} },
    })

    const all105Turns = Array.from({ length: 105 }, (_, i) => ({
      turnId: `turn-${i + 1}`,
      turnNumber: i + 1,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${i + 1} substantive payload content`,
      createdAt: new Date(Date.parse('2026-12-18T09:00:00.000Z') + (i + 1) * 1000).toISOString(),
    }))

    const publish = (turns: typeof all105Turns) => bridge.bridgeExtractedSessions({
      identity,
      call: async (componentId, raw) => {
        const req = raw as Record<string, unknown>
        if (componentId === 'project-management' && req.action === 'domain.resolve-attribution') {
          return { matched: true, projectId, domainKey: 'area-data-platform', attributionSource: 'repo-path' }
        }
        if (componentId === 'account-access' && req.action === 'invoke-bound') {
          return await serverCall(req.input as Record<string, unknown>, typeof req.componentId === 'string' ? req.componentId : undefined)
        }
        throw new Error(`Unexpected bridge call ${componentId}:${String(req.action)}`)
      },
      sessions: [{
        sessionId: nativeSessionId,
        tool: 'codex',
        adapterId: 'codex',
        nativeOwner: { adapterId: 'codex', instanceId: 'local-mac', environment: 'local' },
        title: 'Existing long session grew to 105 turns',
        cwd: repoDir,
        turns,
        watermark: `wm-${turns.length}`,
        contentHash: sha256(JSON.stringify(turns)),
      }],
    })
    const initial = await publish(all105Turns.slice(0, 2))
    assert.equal(initial.bridged, 1, JSON.stringify(initial.failures))
    const bridgeRes = await publish(all105Turns)
    assert.equal(bridgeRes.bridged, 1, JSON.stringify(bridgeRes.failures))
    assert.equal(bridgeRes.failed, 0)

    const listed = await serverCall({ action: 'project-session.query', projectId, limit: 20 }) as { sessions: Array<{ sessionId: string; turnCount: number }> }
    assert.equal(listed.sessions.length, 1, 'must converge onto single existing session without duplicating')
    assert.equal(listed.sessions[0]!.sessionId, seeded.projectSessionId)
    assert.equal(listed.sessions[0]!.turnCount, 105)

    const textRead = await serverCall({
      action: 'project-session.text.read',
      projectId,
      sessionId: seeded.projectSessionId,
      fromTurn: 1,
      limit: 200,
    }) as { turns: Array<{ turnNumber: number }> }
    assert.equal(textRead.turns.length, 105)
    assert.equal(textRead.turns[0]!.turnNumber, 1)
    assert.equal(textRead.turns[50]!.turnNumber, 51)
    assert.equal(textRead.turns[104]!.turnNumber, 105)
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('P1-6: project-session.text.read and project-session.domain.stats cover all sessions beyond 100', {
  category: 'unit',
  reason: 'Regression test against real SharedSessionService proving sessions ranked beyond top 100 remain readable via text.read (by both sessionId and nativeSessionId) and are fully counted by domain.stats.',
}, async () => {
  const { call, close } = await openSplitServices('p1-6-over-100')
  try {
    const projectId = `proj-105-${randomUUID().slice(0, 8)}`
    const owner = { subject: 'user-bulk-owner' }
    const serverCall = (body: Record<string, unknown>) =>
      call(body, owner, undefined, async (componentId, raw) => {
        if (componentId === 'project-management-server' && (raw as Record<string, unknown>).action === 'project.access.resolve') {
          return { subject: owner.subject, projectId, access: 'member', permissions: { read: true, write: true, manage: true } }
        }
        throw new Error(`Unexpected server callPlugin ${componentId}`)
      })

    const created: Array<{ sessionId: string; nativeSessionId: string; domainKey: string }> = []
    for (let i = 1; i <= 105; i++) {
      const streamId = `stream-bulk-${String(i).padStart(3, '0')}`
      const nativeSessionId = `native-bulk-${String(i).padStart(3, '0')}`
      const domainKey = i <= 60 ? 'area-data-platform' : 'area-collaboration'
      await serverCall({
        scope: { kind: 'personal-session', sessionSpaceId: `space-${streamId}` },
        bindingId: `personal-${streamId}`,
        scopeRevision: 1,
        action: 'shared-session.source.register',
        operationId: `reg-bulk-${i}`,
        streamId,
        title: `Bulk Session #${i}`,
        identity: { adapterId: 'agy', instanceId: 'dev-1', nativeSessionId, workspaceId: `ws-${i}` },
      })
      const idx = await serverCall({
        action: 'shared-session.index.upsert',
        streamId,
        adapterId: 'agy',
        tool: 'agy',
        title: `Bulk Session #${i}`,
        text: sessionText([
          { turnId: `u-${i}`, turnNumber: 1, role: 'user', content: `Bulk prompt number ${i}`, createdAt: new Date(Date.now() - (110 - i) * 1000).toISOString() },
          { turnId: `a-${i}`, turnNumber: 2, role: 'assistant', content: `Bulk answer number ${i}`, createdAt: new Date(Date.now() - (110 - i) * 1000 + 500).toISOString() },
        ]),
        projectAttribution: { projectId, domainKey, attributionSource: 'repo-path' },
      }) as { projectSessionId: string }
      created.push({ sessionId: idx.projectSessionId, nativeSessionId, domainKey })
    }

    const oldest = created[0]!
    const readById = await serverCall({
      action: 'project-session.text.read',
      projectId,
      sessionId: oldest.sessionId,
    }) as { session: { sessionId: string }; turns: Array<{ content: string }> }
    assert.equal(readById.session.sessionId, oldest.sessionId)
    assert.equal(readById.turns.length, 2)
    assert.ok(readById.turns[0]!.content.includes('Bulk prompt number 1'))

    const readByNative = await serverCall({
      action: 'project-session.text.read',
      projectId,
      sessionId: oldest.nativeSessionId,
    }) as { session: { sessionId: string }; turns: Array<{ content: string }> }
    assert.equal(readByNative.session.sessionId, oldest.sessionId)
    assert.equal(readByNative.turns.length, 2)

    const stats = await serverCall({
      action: 'project-session.domain.stats',
      projectId,
    }) as { totalByDomain: Record<string, number>; recent7dByDomain: Record<string, number> }
    assert.equal(stats.totalByDomain['area-data-platform'], 60)
    assert.equal(stats.totalByDomain['area-collaboration'], 45)
    assert.equal(stats.recent7dByDomain['area-data-platform'], 60)
    assert.equal(stats.recent7dByDomain['area-collaboration'], 45)
  } finally {
    await close()
  }
})

caseTest('Audit P0/P1: facets.total + pending sourceKind + combined task/node filter + lossless turn pagination + URL-@ redaction + taskSessionFork text-only context-package', {
  category: 'unit',
  reason: 'Regression test for systematic audit P0/P1 fixes across query/pagination contracts, redaction, and task-scoped text-only fork.',
}, async () => {
  const redactedUrl = redactSessionText('Connect postgres://admin:p@ssw0rd@db.internal:5432/prod')
  assert.equal(redactedUrl.redacted, true)
  assert.equal(redactedUrl.text, 'Connect postgres://[REDACTED]@db.internal:5432/prod')

  const { call, close } = await openSplitServices('audit-p0-p1')
  try {
    const projectId = `proj-audit-${randomUUID().slice(0, 8)}`
    const owner = { subject: 'user-audit-owner' }
    const serverCall = (body: Record<string, unknown>, caller?: { componentId: string }) =>
      call(body, owner, caller, async (componentId, raw) => {
        if (componentId === 'project-management-server' && (raw as Record<string, unknown>).action === 'project.access.resolve') {
          return { subject: owner.subject, projectId, access: 'member', permissions: { read: true, write: true, manage: true } }
        }
        throw new Error(`Unexpected server callPlugin ${componentId}`)
      })

    const liveStream = `live-stream-${randomUUID().slice(0, 8)}`
    await serverCall({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${liveStream}` },
      bindingId: `personal-${liveStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-live-${randomUUID()}`,
      streamId: liveStream,
      title: 'Session with turn zero',
      identity: { adapterId: 'agent-adapter-codex', instanceId: 'mac-1', nativeSessionId: 'native-rehome-1', workspaceId: 'live-ws' },
    })
    const originalIdx = await serverCall({
      action: 'shared-session.index.upsert',
      streamId: liveStream,
      adapterId: 'codex',
      tool: 'codex',
      title: 'Session with turn zero',
      text: sessionText([
        { turnId: 'dup-u0', turnNumber: 0, role: 'user', content: 'Turn zero user prompt ' + 'A'.repeat(220), createdAt: '2026-12-18T08:00:00.000Z' },
        { turnId: 'dup-a0', turnNumber: 0, role: 'assistant', content: 'Turn zero assistant answer ' + 'B'.repeat(220), createdAt: '2026-12-18T08:00:01.000Z' },
        { turnId: 'dup-u1', turnNumber: 1, role: 'user', content: 'Turn one user prompt ' + 'C'.repeat(220), createdAt: '2026-12-18T08:00:02.000Z' },
        { turnId: 'dup-a1', turnNumber: 1, role: 'assistant', content: 'Turn one assistant answer ' + 'D'.repeat(220), createdAt: '2026-12-18T08:00:03.000Z' },
      ]),
      projectAttribution: { projectId, domainKey: 'area-data-platform' },
    }) as { projectSessionId: string }

    const collectedIds: string[] = []
    let cursorTurn: number | null = 0
    while (cursorTurn !== null) {
      const page = await serverCall({
        action: 'project-session.text.read',
        projectId,
        sessionId: 'native-rehome-1',
        fromTurn: cursorTurn,
        maxBytes: 1100,
      }) as { turns: Array<{ turnId: string }>; nextFromTurn: number | null }
      for (const t of page.turns) collectedIds.push(t.turnId)
      assert.ok(page.nextFromTurn === null || page.nextFromTurn > cursorTurn)
      cursorTurn = page.nextFromTurn
    }
    assert.deepEqual(collectedIds, ['dup-u0', 'dup-a0', 'dup-u1', 'dup-a1'], 'fromTurn=0 pagination with duplicate turnNumbers must never skip turns')

    await serverCall({
      action: 'project-session.reference.add',
      projectId,
      sessionId: originalIdx.projectSessionId,
      referenceId: 'ref-a1',
      label: 'Task A / Node 1',
      taskId: 'task-A',
      nodeId: 'node-1',
      linkId: 'link-a1',
      createdBy: owner.subject,
    }, { componentId: 'team-collaboration-server' })
    await serverCall({
      action: 'project-session.reference.add',
      projectId,
      sessionId: originalIdx.projectSessionId,
      referenceId: 'ref-b2',
      label: 'Task B / Node 2',
      taskId: 'task-B',
      nodeId: 'node-2',
      linkId: 'link-b2',
      createdBy: owner.subject,
    }, { componentId: 'team-collaboration-server' })

    const mismatch = await serverCall({ action: 'project-session.query', projectId, taskId: 'task-A', nodeId: 'node-2' }) as { sessions: unknown[] }
    assert.equal(mismatch.sessions.length, 0, 'taskId and nodeId must match on the same taskRef')
    const matched = await serverCall({ action: 'project-session.query', projectId, taskId: 'task-A', nodeId: 'node-1', includeFacets: true }) as {
      sessions: unknown[]
      facets: { total: number; totalCount: number }
    }
    assert.equal(matched.sessions.length, 1)
    assert.equal(matched.facets.total, 1, 'facets.total must be populated for UI tab count')

    const pendingStream = `pending-stream-${randomUUID().slice(0, 8)}`
    await serverCall({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${pendingStream}` },
      bindingId: `personal-${pendingStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-pend-${randomUUID()}`,
      streamId: pendingStream,
      title: 'Pending snapshot session',
      identity: { adapterId: 'chrys', instanceId: 'mac-1', nativeSessionId: 'native-pending-1', workspaceId: 'ws-p' },
    })
    const pendingClaim = await serverCall({ action: 'project-session.claim', projectId, streamId: pendingStream }) as { sessionId: string }
    const allQuery = await serverCall({ action: 'project-session.query', projectId, visibilityMode: 'all' }) as {
      sessions: Array<{ sessionId: string; sourceKind: string; snapshotState: string }>
    }
    const pendingRow = allQuery.sessions.find(s => s.sessionId === pendingClaim.sessionId)
    assert.ok(pendingRow)
    assert.equal(pendingRow!.snapshotState, 'pending')
    assert.equal(pendingRow!.sourceKind, 'shared-snapshot', 'unsynced pending session must not be misclassified as domain-indexed')

    const trivialStream = `trivial-stream-${randomUUID().slice(0, 8)}`
    await serverCall({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${trivialStream}` },
      bindingId: `personal-${trivialStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-triv-${randomUUID()}`,
      streamId: trivialStream,
      title: 'hi',
      identity: { adapterId: 'agy', instanceId: 'mac-1', nativeSessionId: 'native-trivial-1', workspaceId: 'ws-t' },
    })
    const trivialIdx = await serverCall({
      action: 'shared-session.index.upsert',
      streamId: trivialStream,
      adapterId: 'agy',
      tool: 'agy',
      title: 'hi',
      text: sessionText([{ turnId: 'hi1', turnNumber: 1, role: 'user', content: 'hi', createdAt: '2026-12-18T09:00:00.000Z' }]),
      projectAttribution: { projectId },
    }) as { projectSessionId: string; meaningful: boolean }
    assert.equal(trivialIdx.meaningful, false)
    const includesGreeting = async (visibilityMode?: 'all') => {
      const page = await serverCall({ action: 'project-session.query', projectId, visibilityMode }) as { sessions: Array<{ sessionId: string }> }
      return page.sessions.some(row => row.sessionId === trivialIdx.projectSessionId)
    }
    assert.equal(await includesGreeting(), false)
    assert.equal(await includesGreeting('all'), true)
    await assert.rejects(
      () => serverCall({ action: 'project-session.text.read', projectId, sessionId: trivialIdx.projectSessionId }),
      (err: unknown) => (err as { status?: number })?.status === 404,
    )
    await serverCall({
      action: 'project-session.reference.add', projectId, sessionId: trivialIdx.projectSessionId,
      referenceId: 'ref-greeting', taskId: 'task-A', linkId: 'link-greeting', label: 'Task A', createdBy: owner.subject,
    }, { componentId: 'team-collaboration-server' })
    assert.equal(await includesGreeting(), true)
    const linkedText = await serverCall({ action: 'project-session.text.read', projectId, sessionId: trivialIdx.projectSessionId }) as ProjectSessionTextPage
    assert.equal(linkedText.turns[0]?.content, 'hi')
  } finally {
    await close()
  }

  const businessUrl = 'http://127.0.0.1:45832'
  const identity = { contractVersion: 1 as const, subject: 'user-fork', serviceBindingId: `sha256:${sha256(new URL(businessUrl).href)}` }
  let boundReq: Record<string, unknown> | undefined
  let linkedTaskCall: Record<string, unknown> | undefined
  let context: Record<string, unknown> | undefined
  let assignments = 0
  let allowLoad = false
  const forkPeer: CallClientPlugin = async (componentId, raw) => {
    const req = raw as Record<string, unknown>
    if (componentId === 'account-access' && req.action === 'request-identity') return identity
    if (componentId === 'account-access' && req.action === 'invoke-bound') {
      const inner = req.input as Record<string, unknown>
      if (inner.action === 'task.session.fork.bind') {
        boundReq = { ...(inner.request as Record<string, unknown>), textVersion: 'qa-history' }
        return boundReq
      }
      if (inner.action === 'task.session.fork.binding.get') return boundReq
      if (inner.action === 'task.continuation.prepare') {
        return { plan: { owner: boundReq!.owner, manifest: { inlineContext: { value: { opening: 'Follow the latest task', roundId: 'r2', readSequence: 9, historySessionId: 'ps-text-only-1', historyTextVersion: 'qa-history' } } } } }
      }
      if (inner.action === 'task.continuation.get') {
        assert.equal(inner.requireCurrent, true)
        return { current: true }
      }
      if (inner.action === 'task.session.link') { linkedTaskCall = inner; return { ok: true } }
    }
    if (componentId === 'session-management' && req.action === 'project-session.text.read') {
      assert.equal(req.view, 'qa')
      assert.equal(req.version, 'qa-history')
      return { version: 'qa-history', sourceRevision: 2, turns: [visibleMessage(0), visibleMessage(1)] }
    }
    if (componentId === 'session-management' && req.action === 'project-session.assign') {
      assert.deepEqual(req.continuedFromText, {
        sessionId: 'ps-text-only-1', textVersion: 'qa-history', requestId: 'req-task-text-fork-1',
      })
      assignments++
      return { bindingId: 'ps-child-ctx-1' }
    }
    if (componentId === 'agent-management') {
      if (req.action === 'context.prepare') {
        const plan = req.plan as ContextPackagePlan
        const value = plan.manifest.inlineContext.value
        assert.equal(value.readSequence, 9)
        assert.equal((value.history as { textVersion: string }).textVersion, 'qa-history')
        context = { ...plan, preparation: 'prepared', context: 'pending', start: 'pending', association: { status: 'pending' } }
        return context
      }
      if (req.action === 'context.get') return context
      if (req.action === 'context.load') {
        context = allowLoad
          ? { ...context, context: 'loaded', start: 'started', native: { sessionId: 'child-native-ctx-1', cwd: '/tmp/work' } }
          : { ...context, context: 'failed', diagnostic: 'load failed' }
        return context
      }
      if (req.action === 'context.link') {
        assert.equal(req.associationId, 'link-task-fork-1')
        context = { ...context, association: { status: 'linked' } }
        return context
      }
    }
    throw new Error(`Unexpected forkPeer ${componentId}:${String(req.action)}`)
  }

  await assert.rejects(
    () => taskSessionFork({ action: 'task.session.fork.prepare', projectId: 'p1', requestId: 'bad' }, forkPeer, businessUrl),
    (err: unknown) => (err as { status?: number })?.status === 400,
  )

  const taskPrep = await taskSessionFork({
    action: 'task.session.fork.prepare',
    mode: 'qa',
    projectId: 'p1',
    sessionId: 'ps-text-only-1',
    requestId: 'req-task-text-fork-1',
    owner: { adapterId: 'codex', instanceId: 'codex', environment: 'local' },
    directory: { bindingId: 'dir-1', expectedRevision: 1 },
    configuration: { role: 'default', model: 'default' },
    targetScope: { projectId: 'p1', taskId: 't1', linkId: 'link-task-fork-1' },
  }, forkPeer, businessUrl) as Record<string, unknown>
  assert.equal(taskPrep.stage, 'prepared')

  const failed = await taskSessionFork({
    action: 'task.session.fork.load', projectId: 'p1', requestId: 'req-task-text-fork-1',
  }, forkPeer, businessUrl)
  assert.equal(failed.stage, 'failed')
  assert.equal(failed.historyLoaded, false)
  assert.equal(assignments, 0)
  assert.equal(linkedTaskCall, undefined)
  allowLoad = true
  const taskLoaded = await taskSessionFork({
    action: 'task.session.fork.load',
    projectId: 'p1',
    requestId: 'req-task-text-fork-1',
  }, forkPeer, businessUrl) as { taskContext?: Record<string, unknown> }
  assert.ok(linkedTaskCall, 'context-package task fork must link newly created session via task.session.link')
  assert.equal((linkedTaskCall as Record<string, unknown> | undefined)?.sessionId, 'ps-child-ctx-1')
  assert.equal((linkedTaskCall as Record<string, unknown> | undefined)?.roundId, 'r2')
  assert.equal(assignments, 1)
  assert.equal(isTaskContextComplete(taskLoaded.taskContext), true, 'taskContext must satisfy isTaskContextComplete so ForkModal finishes instead of hanging')
})

caseTest('project session SQL bounds page hydration, lineage and aggregation independently of project size', {
  category: 'unit',
  reason: 'Measures actual SQLite result sizes through the plugin database while exercising filters and tied page boundaries.',
}, async () => {
  const { db, close } = await openTempSqliteDb('project-page')
  try {
    const reads: number[] = []
    const trace = (tx: Pick<typeof db, 'schema' | 'dialect' | 'query'>) => ({
      schema: tx.schema, dialect: tx.dialect,
      async query<Row>(sql: string, values?: unknown[]) {
        const result = await tx.query<Row>(sql, values)
        reads.push(result.rows.length)
        return result
      },
    })
    const service = new SessionManagementService({
      ...trace(db),
      transaction: (body, options) => db.transaction(tx => body(trace(tx)), options),
    })
    await service.initialize()
    const projectId = 'page-test'
    const scope = JSON.stringify({ kind: 'project-session', projectId })
    const peer = PROJECT_SESSION_OWNER
    const t = (name: string) => tableName(db, name)
    const series = (n: number) => `WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i+1<${n})`
    const now = Date.now()
    const old = now - 8 * 86_400_000
    await db.query(`${series(1000)} INSERT INTO ${t('sm_session_index')}
      (stream_id,owner_id,owner_peer,identity,adapter_id,title,touched_files,turn_count,latest_preview,meaningful,updated_at)
      SELECT 's'||i,'owner',?,json_object('adapterId','agent-adapter-test','instanceId','dev','nativeSessionId','native'||i),
        'Agent-Adapter-TEST','CAFÉ[*?]'||i,json_array('a.cc','src_'||i||'%'),1000-i,'预览',i>=2,
        CASE WHEN i<40 THEN ? ELSE ? END FROM seq`, [peer, old, now])
    await db.query(`${series(1000)} INSERT INTO ${t('sm_bindings')}
      (binding_id,owner_id,owner_peer,scope,scope_revision,stream_id,selection,claimed_at,domain_key,related_domain_keys)
      SELECT printf('b%04d',i),'owner',?,?,1,'s'||i,'entire-session',?,CASE WHEN i<60 THEN 'small' ELSE 'large' END,
        CASE WHEN i<80 THEN '["small","small"]' ELSE '[]' END FROM seq`, [peer, scope, now])
    await db.query(`${series(500)} INSERT INTO ${t('sm_session_nodes')}(node_id,owner_id,owner_peer,adapter_id,instance_id,native_session_id)
      SELECT 'n'||i,'owner',?,'agent-adapter-test','dev','native'||(500+i) FROM seq`, [peer])
    await db.query(`${series(500)} INSERT INTO ${t('sm_derivations')}
      (derivation_id,owner_id,owner_peer,parent_snapshot_id,parent_stream_id,parent_source_revision,child_node_id,origin,scope,binding_id)
      SELECT 'd'||i,'owner',?,'snap'||i,'s'||i,2,'n'||i,'import',?,printf('b%04d',i) FROM seq`, [peer, scope])
    await db.query(`${series(100)} INSERT INTO ${t('sm_references')}
      (reference_id,project_id,session_id,kind,label,created_by,task_id,node_id,task_title,removed_at)
      SELECT 'r'||i,?,printf('b%04d',i),'task-link','label','owner','task'||i,'node'||i,'标题'||i,
        CASE WHEN i=0 THEN ? END FROM seq`, [projectId, now])

    const call = (input: Record<string, unknown>) => {
      reads.length = 0
      return service.call({ action: 'project-session.query', projectId, ...input }, { subject: 'owner' },
        async () => ({ projectId, subject: 'owner', access: 'member', permissions: { read: true, manage: false } }))
    }
    const page = async (input: Record<string, unknown>) => await call(input) as {
      sessions: Array<{ sessionId: string; lineage?: { parentSessionId?: string; childCount: number } }>
      nextCursor: string | null; totalCount?: number
      facets?: { total: number; linkedCount: number; byDomain: Record<string, number>; byAdapter: Record<string, number> }
    }
    const first = await page({ limit: 50 })
    assert.deepEqual(reads, [50, 0, 0, 50])
    assert.equal(first.sessions[0]?.lineage?.parentSessionId, 'b0499')
    const second = await page({ limit: 50, cursor: first.nextCursor })
    assert.deepEqual(reads, [50, 0, 0, 50])
    assert.deepEqual([...first.sessions, ...second.sessions].map(s => s.sessionId), Array.from({ length: 100 }, (_, i) => 'b0' + (999 - i)))
    assert.equal(second.nextCursor, 'o:100')

    const small = await page({ domainKeys: ['small'], includeFacets: true, includeTotal: true, limit: 8 })
    assert.equal(small.sessions[0]?.sessionId, 'b0079')
    assert.equal(small.totalCount, 79)
    assert.equal(small.facets?.total, 999)
    assert.equal(small.facets?.linkedCount, 99)
    assert.deepEqual(small.facets?.byDomain, { small: 79, large: 940 })
    assert.deepEqual(small.facets?.byAdapter, { test: 999 })
    assert.deepEqual(reads, [8, 8, 8, 0, 4])
    const exact = new Date(now).toISOString()
    const match = await page({
      domainKey: 'small', query: 'A.CC src_1%', taskLinkState: 'linked', sourceKind: 'domain-indexed',
      since: exact, until: exact, adapterId: 'test', authorId: 'owner', taskId: 'task1', nodeId: 'node1', sortBy: 'turnCount',
    })
    assert.equal(match.sessions[0]?.sessionId, 'b0001')
    assert.equal(match.sessions[0]?.lineage?.childCount, 1)
    assert.equal(match.nextCursor, null)
    assert.equal((await page({ query: 'café[*?]1 预览' })).sessions[0]?.sessionId, 'b0001')
    assert.equal((await page({ query: 'café*预览' })).sessions.length, 0)
    assert.equal((await page({ query: '标题0', visibilityMode: 'all' })).sessions.length, 0)
    assert.equal((await page({ query: '标题1  label' })).sessions[0]?.sessionId, 'b0001')
    assert.equal((await page({ sortBy: 'turnCount', limit: 1, taskLinkState: 'unlinked' })).sessions[0]?.sessionId, 'b0100')
    assert.equal((await page({ sortBy: 'syncedAt', domainKey: 'small', cursor: 'o:78' })).sessions[0]?.sessionId, 'b0001')
    assert.equal((await page({ visibilityMode: 'all', sortBy: 'turnCount', limit: 1 })).sessions[0]?.sessionId, 'b0000')
    assert.equal((await page({ visibilityMode: 'all', meaningfulOnly: true, sortBy: 'turnCount', limit: 1 })).sessions[0]?.sessionId, 'b0001')
    const stats = await call({ action: 'project-session.domain.stats' }) as { totalByDomain: unknown; recent7dByDomain: unknown }
    assert.deepEqual(reads, [2])
    assert.deepEqual(stats.totalByDomain, { small: 79, large: 940 })
    assert.deepEqual(stats.recent7dByDomain, { small: 40, large: 940 })
  } finally {
    await close()
  }
})

async function textFixture(name: string) {
  const { storage, call: splitCall, archiveService, close } = await openSplitServices(name)
  const streamId = 'stream-' + randomUUID()
  const projectId = 'project-' + randomUUID()
  const call = (input: Record<string, unknown>, subject = 'owner', targetComponent?: string) =>
    splitCall(input, { subject }, undefined, async (_, raw) => ({
      projectId: (raw as { projectId: string }).projectId, subject,
      access: subject === 'former-member' ? 'viewer' : 'member', permissions: { read: true, write: true, manage: false },
    }), targetComponent)
  await call({
    action: 'shared-session.source.register', streamId,
    operationId: randomUUID(), scopeRevision: 1, bindingId: 'personal-' + streamId,
    scope: { kind: 'personal-session', sessionSpaceId: streamId },
    identity: { adapterId: 'synthetic-agent', instanceId: 'device', workspaceId: 'workspace', nativeSessionId: 'native-' + streamId },
  })
  const upsert = (data: Record<string, unknown>) => call({
    action: 'shared-session.index.upsert', streamId, projectAttribution: { projectId }, ...data,
  }) as Promise<{ projectSessionId: string; turnCount: number; version: string; published: boolean; excluded?: boolean }>
  const { projectSessionId: sessionId } = await upsert({ title: 'Synthetic session' })
  const read = (data: Record<string, unknown>, subject = 'member') =>
    call({ action: 'project-session.text.read', projectId, sessionId, ...data }, subject) as Promise<ProjectSessionTextPage>
  return { close, storage, streamId, projectId, sessionId, call, upsert, read, archiveService }
}

function visibleMessage(i: number): ProjectSessionTextTurn {
  return {
    turnId: 'message-' + i.toString().padStart(4, '0'), turnNumber: Math.floor(i / 2), role: i % 2 ? 'assistant' : 'user',
    content: 'Visible message ' + i, phase: 'unknown', createdAt: '2026-01-01T00:00:00Z',
  }
}

caseTest('Session text blocks publish atomically, read a bounded tail, pin cursors to history, and guard revocation', {
  category: 'unit', reason: 'Checks the version directory, object reads, access checks, byte limits and idempotent uploads.',
}, async () => {
  const f = await textFixture('versions')
  const { storage, projectId, streamId, sessionId, call, read, upsert } = f
  try {
    const messages = Array.from({ length: 200 }, (_, i) => visibleMessage(i))
    messages[199]!.content = 'Password=hidden-value'
    const first = { version: 'first', baseVersion: null, offset: 0, final: false, messages: messages.slice(0, 128) }
    const last = { ...first, offset: 128, final: true, messages: messages.slice(128) }
    assert.equal((await upsert({ text: first })).published, false)
    await assert.rejects(() => read({ view: 'qa' }), /content-missing/)
    await assert.rejects(() => upsert({ text: { ...last, offset: 129 } }), /revision-conflict/)
    const writes = storage.activity.writes
    await upsert({ text: first })
    assert.equal(storage.activity.writes, writes)
    await assert.rejects(() => upsert({ text: { ...first, messages: messages.slice(0, 3) } }), /revision-conflict/)
    assert.equal((await upsert({ text: last })).published, true)
    const uploaded = storage.activity.uploadedBytes
    await upsert({ text: last })
    await upsert({ title: 'Renamed session' })
    assert.equal(storage.activity.uploadedBytes, uploaded)
    const entry = await call({ action: 'project-session.get', projectId, sessionId }) as Record<string, unknown>
    assert.equal(entry.textVersion, 'first')
    assert.equal(entry.latestPreview, 'Password=[REDACTED]')
    assert.equal(entry.latestReadySnapshotRef, undefined)
    storage.activity.reads = 0
    const tail = await read({ lastTurns: 30 })
    assert.equal(storage.activity.reads, 2)
    assert.deepEqual(tail.turns.map(t => t.turnId), messages.slice(-30).map(t => t.turnId))
    assert.equal(tail.turns.at(-1)?.content, 'Password=[REDACTED]')
    assert.equal(tail.turns.at(-1)?.redacted, true)
    assert.ok(tail.nextCursor)
    await assert.rejects(() => read({ cursor: tail.nextCursor, view: 'qa' }), /invalid-input/)
    await assert.rejects(() => read({ cursor: tail.nextCursor }, 'former-member'), /permission-denied/)
    await assert.rejects(() => read({ cursor: tail.nextCursor }, 'another-member'), /invalid-input/)
    await assert.rejects(() => read({ cursor: tail.nextCursor, projectId: 'different-project' }), /not-found/)
    const bounded = await read({ view: 'qa', lastTurns: 20, maxBytes: 660 })
    assert.ok(bounded.nextCursor && bounded.turns.length > 0 && bounded.turns.length < 20)
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 660)
    assert.equal(bounded.turns.at(-1)?.turnId, messages[199]!.turnId)
    assert.equal('session' in bounded, false)
    const append = { version: 'second', baseVersion: 'first', offset: 200, final: true, messages: [visibleMessage(200)] }
    const priorWrites = storage.activity.writes
    const otherDevice = 'other-' + streamId
    await call({
      action: 'shared-session.source.register', streamId: otherDevice,
      operationId: randomUUID(), scopeRevision: 1, bindingId: 'personal-' + otherDevice,
      scope: { kind: 'personal-session', sessionSpaceId: otherDevice },
      identity: { adapterId: 'synthetic-agent', instanceId: 'other-device', workspaceId: 'workspace', nativeSessionId: 'native-' + streamId },
    })
    const probe = await upsert({ streamId: otherDevice, text: { probe: true, recoverFrom: null } })
    assert.equal(probe.version, 'first')
    assert.equal('recoverable' in probe, false)
    await assert.rejects(() => upsert({ streamId: otherDevice, text: append }), /another device/)
    assert.equal(storage.activity.writes, priorWrites)
    await upsert({ text: append })
    assert.equal(storage.activity.writes, priorWrites + 1)
    assert.equal((await read({ lastTurns: 1 })).turns[0]!.turnId, 'message-0200')
    const older = await read({ cursor: tail.nextCursor })
    assert.equal(older.version, 'first')
    assert.deepEqual(older.turns.map(t => t.turnId), messages.slice(140, 170).map(t => t.turnId))
    await assert.rejects(() => upsert({ text: last }), /revision-conflict/)
    await assert.rejects(() => upsert({ turns: messages.slice(0, 2) }), /invalid-input/)
    await assert.rejects(() => read({ version: 'unpublished' }), /revision-conflict/)
    await upsert({ text: { ...append, baseVersion: 'second', version: 'rewrite', offset: 161, messages: [{ ...visibleMessage(161), content: 'Edited reply' }] } })
    const edited = await read({ lastTurns: 2 })
    assert.deepEqual(edited.turns.map(t => t.content), ['Visible message 160', 'Edited reply'])
    assert.equal((await read({ version: 'second', lastTurns: 1 })).turns[0]!.turnId, 'message-0200')
    await upsert({ text: { ...append, baseVersion: 'rewrite', version: 'truncate', offset: 160, messages: [] } })
    assert.equal((await read({ lastTurns: 1 })).turns[0]!.turnId, 'message-0159')
    const otherProject = { projectAttribution: { projectId: 'another-project' }, text: { ...append, baseVersion: 'truncate', version: 'cross', offset: 160 } }
    await assert.rejects(() => upsert(otherProject), /revision-conflict/)
    await call({ action: 'project-session.revoke', projectId, sessionId })
    await assert.rejects(() => read({ cursor: tail.nextCursor }), /not-found/)
    assert.equal((await upsert({ text: append })).excluded, true)
    assert.equal((await upsert({ projectAttribution: undefined, text: { probe: true } })).version, 'truncate')
    assert.ok([...storage.objects.keys()].every(key => key.startsWith('session-text/v1/') && !key.includes(streamId)))
  } finally {
    await f.close()
  }
})

caseTest('Session text reads handle single-message appends and stop if the project is revoked during the object download', {
  category: 'unit', reason: 'Exercises a fragmented tail and a delayed storage response across the real contribution lifecycle.',
}, async () => {
  const { call, upsert, read, storage, projectId, sessionId, close } = await textFixture('fragmented')
  try {
    const messages = Array.from({ length: 33 }, (_, i) => visibleMessage(i))
    for (const [offset, message] of messages.entries()) {
      const text = { version: 'v' + (offset + 1), baseVersion: offset ? 'v' + offset : null, offset, final: true, messages: [message] }
      await upsert({ text })
    }
    storage.activity.reads = 0
    const tail = await read({ lastTurns: 30 })
    assert.deepEqual(tail.turns.map(t => t.turnId), messages.slice(-30).map(t => t.turnId))
    assert.equal(storage.activity.reads, 30)
    assert.ok(tail.nextCursor)
    const download = storage.createDownloadAccess
    storage.createDownloadAccess = async input => {
      await call({ action: 'project-session.revoke', projectId, sessionId })
      storage.createDownloadAccess = download
      return download(input)
    }
    await assert.rejects(() => read({ cursor: tail.nextCursor }), /not-found/)
    await upsert({ explicit: true })
    await assert.rejects(() => read({ cursor: tail.nextCursor }), /invalid-input/)
    assert.equal((await read({ lastTurns: 1 })).turns[0]!.turnId, messages.at(-1)!.turnId)
  } finally {
    await close()
  }
})

caseTest('Session text qa skips pure progress objects and offers separately bounded progress pages, even without a final answer', {
  category: 'unit', reason: 'A long same-turn progress run must leave its prompt and conclusion in the initial answer.',
}, async () => {
  const { read, upsert, storage, close } = await textFixture('progress')
  try {
    const run = Array.from({ length: 100 }, (_, i) => ({
      ...visibleMessage(i + 1), turnNumber: 0, role: 'assistant' as const, phase: 'progress' as const, content: 'step ' + i,
    }))
    const prompt = visibleMessage(0)
    const answer = { ...visibleMessage(101), turnNumber: 0, phase: 'final', content: 'A final answer' }
    await upsert({ text: { version: 'work', baseVersion: null, offset: 0, messages: [prompt, ...run], final: true } })
    const interrupted = await read({ view: 'qa' })
    assert.deepEqual(interrupted.turns.map(t => t.content), [prompt.content])
    assert.equal(interrupted.turns[0]!.progressCount, 100)
    await upsert({ text: { version: 'done', baseVersion: 'work', offset: 101, messages: [answer], final: true } })
    storage.activity.reads = 0
    const qa = await read({ view: 'qa' })
    assert.deepEqual(qa.turns.map(t => t.content), [prompt.content, answer.content])
    assert.equal(storage.activity.reads, 2)
    assert.equal(qa.turns[0]!.progressCount, 100)
    assert.equal(qa.turns[1]!.phase, 'final')
    let cursor = qa.turns[0]!.progressCursor
    const ids: string[] = []
    while (cursor) {
      const page = await read({ cursor, maxBytes: 2048 })
      assert.equal(page.version, 'done')
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 2048)
      assert.ok(page.turns.every(item => item.phase === 'progress'))
      ids.push(...page.turns.map(item => item.turnId))
      cursor = page.nextCursor
    }
    assert.deepEqual(ids, run.map(m => m.turnId))
    await upsert({ text: { version: 'only', baseVersion: 'done', offset: 0, messages: run, final: true } })
    const orphan = await read({ view: 'qa' })
    assert.equal(orphan.turns[0]?.content, '')
    assert.equal(orphan.turns[0]?.progressCount, 100)
    assert.equal((await read({ cursor: orphan.turns[0]?.progressCursor })).turns[0]?.turnId, run[0]?.turnId)
    const long = { ...answer, content: '文'.repeat(5000) }
    await upsert({ text: { version: 'large', baseVersion: 'only', offset: 0, messages: [prompt, long], final: true } })
    await assert.rejects(() => read({ view: 'qa', version: 'large', lastTurns: 16, maxBytes: 12288 }), { status: 413, code: 'capacity-exceeded' })
    assert.equal((await read({ view: 'qa', version: 'large', lastTurns: 16, maxBytes: 32768 })).turns.at(-1)?.content, long.content)
    const corrupt = storage.objects.values().next().value!
    corrupt.bytes[0] = 0
    await assert.rejects(() => read({ version: 'work', view: 'qa' }), /digest-mismatch/)
  } finally {
    await close()
  }
})

caseTest('Session text rejects unversioned writes and fails explicitly when an archived block disappears', {
  category: 'unit', reason: 'Both write endpoints reject turns before storing anything and missing content cannot resolve from the index.',
}, async () => {
  const { archiveService, storage, streamId, read, upsert, close } = await textFixture('version-required')
  try {
    const turns = [visibleMessage(0)]
    const text = { version: 'only', baseVersion: null, offset: 0, final: true, messages: turns }
    for (const payload of [{ turns }, { turns, text }]) {
      await assert.rejects(() => upsert(payload), /invalid-input/)
      await assert.rejects(() => archiveService.call({
        action: 'archive.text.publish', streamId, ownerId: 'owner', ...payload,
      }, { subject: 'owner' }, { componentId: 'session-management-server' }), /invalid-input/)
    }
    assert.equal(storage.activity.writes, 0)
    await assert.rejects(() => read({}), /content-missing/)
    await upsert({ text })
    assert.equal((await read({})).version, text.version)
    storage.objects.clear()
    await assert.rejects(() => read({ lastTurns: 1 }), /content-missing/)
  } finally {
    await close()
  }
})

caseTest('bridge recovers only its own confirmed message prefix after a lost final acknowledgement', {
  category: 'unit', reason: 'Exercises durable incremental and replacement reads against the actual SQLite service after a lost response and a divergent local edit.',
}, async () => {
  const f = await textFixture('lost-ack')
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), 'bridge-ack-'))
  try {
    const identity = { contractVersion: 1 as const, subject: 'owner', serviceBindingId: 'sha256:' + sha256('http://127.0.0.1:45832/') }
    for (const append of [true, false]) {
      const sessionId = 'session-' + String(append)
      let sharedId: string | undefined
      let lose = false
      const offsets: number[] = []
      const call: CallClientPlugin = async (component, value) => {
        const request = value as { componentId?: string; input: Record<string, unknown> }
        if (component === 'project-management') return { matched: true, projectId: f.projectId }
        const response = await f.call(request.input, 'owner', request.componentId) as { projectSessionId?: string }
        const text = request.input.text as { final?: boolean; offset: number } | undefined
        if (text?.final) {
          offsets.push(text.offset)
          sharedId = response.projectSessionId
          if (lose) { lose = false; throw new Error('lost final response') }
        }
        return response
      }
      const report = async (size: number, divergent = false) => {
        const bridge = new DomainSessionBridge({ dataDir, consent: () => true, logger: { info() {}, warn() {}, error() {} } })
        return bridge.bridgeExtractedSessions({ call, identity, retryFailed: true, sessions: [{
          sessionId, tool: 'codex', cwd: dataDir, turns: [], watermark: String(size), contentHash: String(size),
          readText: async cursor => {
            const turns = Array.from({ length: size }, (_, i) => ({ ...visibleMessage(i), createdAt: '2026-01-01T00:00:00Z', role: i % 2 ? 'assistant' as const : 'user' as const }))
            if (divergent) turns[8]!.content = 'different ninth message'
            return { sessionId, replace: !append || !cursor, cursor: String(size), touchedFiles: [],
              turns: turns.slice(append ? Number(cursor ?? 0) : 0) }
          },
        }] })
      }
      const read = async () => (await f.call({ action: 'project-session.text.read', projectId: f.projectId, sessionId: sharedId, lastTurns: 50 }, 'member') as ProjectSessionTextPage).turns
      assert.equal((await report(2)).bridged, 1)
      lose = true
      assert.equal((await report(4)).failed, 1)
      assert.equal((await read()).length, 4)
      lose = !append
      const six = await report(6)
      assert.equal(append ? six.bridged : six.failed, 1)
      assert.equal((await read()).length, 6)
      const recovered = await report(8)
      assert.equal(recovered.bridged, 1, JSON.stringify(recovered.failures))
      assert.deepEqual(offsets, [0, 2, 4, 6])
      assert.deepEqual((await read()).map(m => m.content), Array.from({ length: 8 }, (_, i) => visibleMessage(i).content))
      lose = true
      assert.equal((await report(10)).failed, 1)
      assert.equal((await report(12, true)).failed, 1)
      assert.equal((await read()).length, 10)
      assert.equal((await read())[8]!.content, visibleMessage(8).content)
    }
  } finally {
    await f.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('D5 evolution: project-fallback sessions remain queryable without project-blueprint-server and support manual backfill once deployed', {
  category: 'unit',
  reason: 'Verifies hasPeerPlugin gating on project-blueprint-server, project-fallback persistence, 404 when blueprint plugin is absent, and manual backfill after deployment.',
}, async () => {
  let blueprintDeployed = false
  const { call, close } = await openSplitServices('d5-evolution', {
    hasPeerPlugin: id => id === 'data-platform-server' || (blueprintDeployed && id === 'project-blueprint-server'),
  })
  try {
    const projectId = `proj-${randomUUID().slice(0, 8)}`
    const owner = { subject: 'user-owner' }
    let blueprintCalls = 0
    const callPlugin: CallBusinessPlugin = async (componentId, raw) => {
      const req = raw as Record<string, unknown>
      if (componentId === 'project-management-server' && req.action === 'project.access.resolve') {
        return { subject: owner.subject, projectId, access: 'member', permissions: { read: true, write: true, manage: true } }
      }
      if (componentId === 'project-blueprint-server' && req.action === 'project.blueprint.get') {
        blueprintCalls += 1
        return {
          contractVersion: 1,
          subject: owner.subject,
          projectId,
          blueprint: {
            domains: [
              { key: 'area-data-platform', title: '数据平台' },
            ],
          },
        }
      }
      throw new Error(`Unexpected callPlugin ${componentId}:${String(req.action)}`)
    }

    const streamId = `stream-${randomUUID().slice(0, 8)}`
    await call({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${streamId}` },
      bindingId: `personal-${streamId}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-${randomUUID()}`,
      streamId,
      title: 'Lean mode session',
      identity: { adapterId: 'codex', instanceId: 'dev-1', nativeSessionId: 'lean-native-1', workspaceId: 'ws-lean' },
    }, owner, undefined, callPlugin)

    const indexed = await call({
      action: 'shared-session.index.upsert',
      operationId: `idx-${randomUUID()}`,
      streamId,
      adapterId: 'codex',
      tool: 'codex',
      title: 'Lean mode session',
      text: sessionText([
        { turnId: 'u1', turnNumber: 1, role: 'user', content: 'Build core workflow without blueprint plugin', createdAt: '2026-12-20T01:00:00.000Z' },
        { turnId: 'a1', turnNumber: 1, role: 'assistant', content: 'Completed core workflow implementation', createdAt: '2026-12-20T01:01:00.000Z' },
      ]),
      projectAttribution: { projectId, attributionSource: 'project-fallback' },
    }, owner, undefined, callPlugin) as { projectSessionId: string }

    const sessionId = indexed.projectSessionId
    const beforeQuery = await call({ action: 'project-session.query', projectId }, owner, undefined, callPlugin) as {
      sessions: Array<{ sessionId: string; domainKey: string | null; attributionSource: string }>
    }
    assert.equal(beforeQuery.sessions.length, 1)
    assert.equal(beforeQuery.sessions[0]!.sessionId, sessionId)
    assert.equal(beforeQuery.sessions[0]!.domainKey, null)
    assert.equal(beforeQuery.sessions[0]!.attributionSource, 'project-fallback')

    await assert.rejects(
      () => call({
        action: 'project-session.domain.set',
        projectId,
        sessionId,
        domainKey: 'area-data-platform',
      }, owner, undefined, callPlugin),
      (err: unknown) => (err as { status?: number })?.status === 404 && /project blueprint plugin is not deployed/.test((err as Error).message),
    )
    assert.equal(blueprintCalls, 0)

    const clearedWithoutBlueprint = await call({
      action: 'project-session.domain.set',
      projectId,
      sessionId,
      domainKey: null,
    }, owner, undefined, callPlugin) as { domainKey: string | null; attributionSource: string }
    assert.equal(clearedWithoutBlueprint.domainKey, null)
    assert.equal(clearedWithoutBlueprint.attributionSource, 'project-fallback')
    assert.equal(blueprintCalls, 0)

    blueprintDeployed = true
    const afterDeployQuery = await call({ action: 'project-session.query', projectId }, owner, undefined, callPlugin) as {
      sessions: Array<{ sessionId: string; domainKey: string | null; attributionSource: string }>
    }
    assert.equal(afterDeployQuery.sessions.length, 1)
    assert.equal(afterDeployQuery.sessions[0]!.domainKey, null)
    assert.equal(afterDeployQuery.sessions[0]!.attributionSource, 'project-fallback')

    const backfilled = await call({
      action: 'project-session.domain.set',
      projectId,
      sessionId,
      domainKey: 'area-data-platform',
    }, owner, undefined, callPlugin) as { domainKey: string | null; attributionSource: string }
    assert.equal(blueprintCalls, 1)
    assert.equal(backfilled.domainKey, 'area-data-platform')
    assert.equal(backfilled.attributionSource, 'explicit')

    const finalQuery = await call({ action: 'project-session.query', projectId, domainKey: 'area-data-platform' }, owner, undefined, callPlugin) as {
      sessions: Array<{ sessionId: string; domainKey: string | null; attributionSource: string }>
    }
    assert.equal(finalQuery.sessions.length, 1)
    assert.equal(finalQuery.sessions[0]!.domainKey, 'area-data-platform')
    assert.equal(finalQuery.sessions[0]!.attributionSource, 'explicit')
  } finally {
    await close()
  }
})

caseTest('personal-session.get and personal-session.text.read enforce owner isolation and support both bound and text-only personal sessions', {
  category: 'unit',
  reason: 'Verifies personal session metadata and QA text read endpoints authorize strictly by owner_id and reuse the shared text-read pipeline.',
}, async () => {
  const { storage, call, close } = await openSplitServices('personal-session-server')
  try {
    const alice = { subject: 'user-alice' }
    const bob = { subject: 'user-bob' }
    const nativeId = 'personal-native-001'
    const streamId = `stream-${randomUUID().slice(0, 8)}`
    const scope = { kind: 'personal-session' as const, sessionSpaceId: `space-${streamId}` }
    const bindingId = `binding-${streamId}`
    const ctx = { scope, bindingId, scopeRevision: 1 }

    await call({
      ...ctx,
      action: 'shared-session.source.register',
      operationId: `reg-${streamId}`,
      streamId,
      title: 'Alice personal coding session',
      identity: { adapterId: 'agent-adapter-chrys', instanceId: 'dev-alice', nativeSessionId: nativeId, workspaceId: 'ws-alice' },
    }, alice)
    await call({
      ...ctx,
      action: 'shared-session.bind',
      operationId: `bind-${streamId}`,
      streamId,
      selection: 'entire-session',
      expectedScopeRevision: 0,
    }, alice)

    const payload = Buffer.from(JSON.stringify({ sessionId: nativeId, cwd: '/workspace/alice-app', messages: [] }))
    const chunk: SessionObjectRef = { kind: 'chunk', sha256: sha256(payload), sizeBytes: payload.length }
    const pageBytes = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: [chunk] }))
    const rootRef: SessionObjectRef = { kind: 'page', sha256: sha256(pageBytes), sizeBytes: pageBytes.length }
    const pub = await call({
      ...ctx,
      action: 'shared-session.snapshot.prepare',
      operationId: `prep-${streamId}`,
      streamId,
      sourceRevision: 1,
      root: rootRef,
      descriptor: {
        mode: 'full-stream',
        format: 'icode-session-json/v1',
        checkpoint: 'cp-1',
        branchId: 'cp-1',
        selection: 'entire-session',
        complete: true,
        native: {
          format: 'icode-session-json',
          schemaVersion: 1,
          sessionId: nativeId,
          checkpoint: 'cp-1',
          sha256: sha256(payload),
          bytes: payload.length,
          turnCounter: 2,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
        source: { cwd: '/workspace/alice-app', deviceId: 'dev-alice' },
      },
    }, alice) as { publicationId: string }

    for (const [obj, bytes] of [[chunk, payload], [rootRef, pageBytes]] as const) {
      const prepared = await call({ ...ctx, action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: obj }, alice) as { state: string; ticket?: { url: string; method: string; headers: Record<string, string> } }
      if (prepared.state === 'upload' && prepared.ticket) {
        await storage.transfer(prepared.ticket.url, { method: prepared.ticket.method, headers: prepared.ticket.headers, body: new Uint8Array(bytes) })
      }
      await call({ ...ctx, action: 'shared-session.object.verify', publicationId: pub.publicationId, object: obj }, alice)
    }
    const finalized = await call({
      ...ctx,
      action: 'shared-session.snapshot.finalize',
      operationId: `fin-${streamId}`,
      publicationId: pub.publicationId,
    }, alice) as { snapshotRef: SharedSnapshotRef }

    await call({
      action: 'shared-session.index.upsert',
      streamId,
      adapterId: 'chrys',
      tool: 'icode',
      title: 'Alice personal coding session',
      cwd: '/workspace/alice-app',
      text: sessionText([
        { turnId: 't1', turnNumber: 1, role: 'user', content: 'Implement personal session continuation engine', createdAt: '2026-12-20T02:00:00.000Z' },
        { turnId: 't2', turnNumber: 1, role: 'assistant', content: 'Implemented unified continuation with resume, native, and qa modes', createdAt: '2026-12-20T02:01:00.000Z' },
      ]),
    }, alice)

    const byNative = await call({ action: 'personal-session.get', sessionId: nativeId }, alice) as PersonalSessionEntry
    assert.equal(byNative.sessionId, nativeId)
    assert.equal(byNative.streamId, streamId)
    assert.equal(byNative.bindingId, bindingId)
    assert.deepEqual(byNative.scope, scope)
    assert.equal(byNative.scopeRevision, 1)
    assert.equal(byNative.ownerId, alice.subject)
    assert.equal(byNative.latestReadySnapshotRef?.snapshotId, finalized.snapshotRef.snapshotId)
    assert.equal(byNative.hasTextIndex, true)
    assert.ok(byNative.textVersion)
    assert.equal(byNative.cwd, '/workspace/alice-app')
    assert.equal(byNative.sourceRevision, 1)

    const byBinding = await call({ action: 'personal-session.get', sessionId: bindingId }, alice) as PersonalSessionEntry
    assert.equal(byBinding.streamId, streamId)

    const qaPage = await call({
      action: 'personal-session.text.read',
      sessionId: nativeId,
      view: 'qa',
      version: byNative.textVersion,
      lastTurns: 16,
      maxBytes: 12288,
    }, alice) as ProjectSessionTextPage
    const excerpt = historyExcerpt(nativeId, byNative.textVersion!, qaPage)
    assert.equal(excerpt.recentMessages.length, 2)
    assert.equal(excerpt.recentMessages[0]!.role, 'user')

    await assert.rejects(
      () => call({ action: 'personal-session.get', sessionId: nativeId }, bob),
      (err: unknown) => (err as { status?: number; code?: string })?.status === 404 && (err as { code?: string })?.code === 'not-found',
    )
    await assert.rejects(
      () => call({ action: 'personal-session.get', sessionId: bindingId }, bob),
      (err: unknown) => (err as { status?: number; code?: string })?.status === 404 && (err as { code?: string })?.code === 'not-found',
    )
    await assert.rejects(
      () => call({ action: 'personal-session.text.read', sessionId: nativeId, view: 'qa' }, bob),
      (err: unknown) => (err as { status?: number; code?: string })?.status === 404 && (err as { code?: string })?.code === 'not-found',
    )

    const textOnlyStream = `stream-text-${randomUUID().slice(0, 8)}`
    const textOnlyNative = 'personal-text-only-002'
    await call({
      scope: { kind: 'personal-session', sessionSpaceId: `space-${textOnlyStream}` },
      bindingId: `binding-${textOnlyStream}`,
      scopeRevision: 1,
      action: 'shared-session.source.register',
      operationId: `reg-${textOnlyStream}`,
      streamId: textOnlyStream,
      title: 'Text only personal session',
      identity: { adapterId: 'agent-adapter-codex', instanceId: 'dev-alice', nativeSessionId: textOnlyNative, workspaceId: 'ws-text' },
    }, alice)
    await call({
      action: 'shared-session.index.upsert',
      streamId: textOnlyStream,
      adapterId: 'codex',
      tool: 'codex',
      title: 'Text only personal session',
      cwd: '/workspace/text-only',
      text: sessionText([
        { turnId: 'to-1', turnNumber: 1, role: 'user', content: 'Question without native snapshot', createdAt: '2026-12-20T03:00:00.000Z' },
        { turnId: 'to-2', turnNumber: 1, role: 'assistant', content: 'Answer available via QA mode', createdAt: '2026-12-20T03:01:00.000Z' },
      ]),
    }, alice)
    const textOnlyEntry = await call({ action: 'personal-session.get', sessionId: textOnlyNative }, alice) as PersonalSessionEntry
    assert.equal(textOnlyEntry.hasTextIndex, true)
    assert.equal(textOnlyEntry.latestReadySnapshotRef, undefined)
    assert.equal(textOnlyEntry.bindingId, undefined)
    const textOnlyQa = await call({
      action: 'personal-session.text.read',
      sessionId: textOnlyNative,
      view: 'qa',
      version: textOnlyEntry.textVersion,
    }, alice) as ProjectSessionTextPage
    assert.equal(textOnlyQa.turns.length, 2)
  } finally {
    await close()
  }
})

caseTest('PersonalSessionClient supports inspect, local resume, native snapshot fork, and qa context-package fork with local directory binding', {
  category: 'unit',
  reason: 'Exercises PersonalSessionClient end-to-end against SharedSessionService, local session probe, work.native.return, session.import.*, context.*, context.directory.resolve, and context.authorize.',
}, async () => {
  const { storage, archiveService, call, close } = await openSplitServices('personal-session-client')
  const root = await mkdtemp(join(await realpath(tmpdir()), 'personal-continue-'))
  try {
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    const originalCwd = join(root, 'orig-repo')
    const targetCwd = join(root, 'target-repo')
    const extraRepo = join(root, 'extra-repo')
    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(originalCwd, { recursive: true }),
      mkdir(targetCwd, { recursive: true }),
      mkdir(extraRepo, { recursive: true }),
    ])

    const subject = 'user-alice'
    const businessUrl = 'https://teams.example.test/'
    const serviceBindingId = 'sha256:' + sha256(businessUrl)
    const requestIdentity = { contractVersion: 1 as const, subject, serviceBindingId }
    const authority = { subject, serviceBinding: businessUrl }
    const nativeId = 'local-session-abc'
    const streamId = `stream-${randomUUID().slice(0, 8)}`
    const scope = { kind: 'personal-session' as const, sessionSpaceId: `space-${streamId}` }
    const bindingId = `binding-${streamId}`
    const ctx = { scope, bindingId, scopeRevision: 1 }

    const localSessionDir = join(sessionsRoot, nativeId)
    await mkdir(localSessionDir, { recursive: true })
    const localSessionFile = join(localSessionDir, 'session.json')
    const snapshotBody = Buffer.from(JSON.stringify({ sessionId: nativeId, cwd: originalCwd, messages: [{ role: 'user', content: 'hello' }] }))
    await writeFile(localSessionFile, snapshotBody)

    await call({
      ...ctx,
      action: 'shared-session.source.register',
      operationId: `reg-${streamId}`,
      streamId,
      title: 'Personal Unified Session',
      identity: { adapterId: 'agent-adapter-chrys', instanceId: 'dev-1', nativeSessionId: nativeId, workspaceId: 'ws-1' },
    }, { subject })
    await call({
      ...ctx,
      action: 'shared-session.bind',
      operationId: `bind-${streamId}`,
      streamId,
      selection: 'entire-session',
      expectedScopeRevision: 0,
    }, { subject })

    const chunk: SessionObjectRef = { kind: 'chunk', sha256: sha256(snapshotBody), sizeBytes: snapshotBody.length }
    const pageBytes = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: [chunk] }))
    const rootRef: SessionObjectRef = { kind: 'page', sha256: sha256(pageBytes), sizeBytes: pageBytes.length }
    const pub = await call({
      ...ctx,
      action: 'shared-session.snapshot.prepare',
      operationId: `prep-${streamId}`,
      streamId,
      sourceRevision: 1,
      root: rootRef,
      descriptor: {
        mode: 'full-stream',
        format: 'icode-session-json/v1',
        checkpoint: 'cp-v1',
        branchId: 'cp-v1',
        selection: 'entire-session',
        complete: true,
        native: {
          format: 'icode-session-json',
          schemaVersion: 1,
          sessionId: nativeId,
          checkpoint: 'cp-v1',
          sha256: sha256(snapshotBody),
          bytes: snapshotBody.length,
          turnCounter: 2,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
        source: { cwd: originalCwd, deviceId: 'dev-1' },
      },
    }, { subject }) as { publicationId: string }

    for (const [obj, bytes] of [[chunk, snapshotBody], [rootRef, pageBytes]] as const) {
      const prepared = await call({ ...ctx, action: 'shared-session.object.prepare', publicationId: pub.publicationId, object: obj }, { subject }) as { state: string; ticket?: { url: string; method: string; headers: Record<string, string> } }
      if (prepared.state === 'upload' && prepared.ticket) {
        await storage.transfer(prepared.ticket.url, { method: prepared.ticket.method, headers: prepared.ticket.headers, body: new Uint8Array(bytes) })
      }
      await call({ ...ctx, action: 'shared-session.object.verify', publicationId: pub.publicationId, object: obj }, { subject })
    }
    const finalized = await call({
      ...ctx,
      action: 'shared-session.snapshot.finalize',
      operationId: `fin-${streamId}`,
      publicationId: pub.publicationId,
    }, { subject }) as { snapshotRef: SharedSnapshotRef }

    await call({
      action: 'shared-session.index.upsert',
      streamId,
      adapterId: 'chrys',
      tool: 'icode',
      title: 'Personal Unified Session',
      cwd: originalCwd,
      text: sessionText([
        { turnId: 'p1', turnNumber: 1, role: 'user', content: 'Continue my previous debugging session', createdAt: '2026-12-20T04:00:00.000Z' },
        { turnId: 'p2', turnNumber: 1, role: 'assistant', content: 'Found root cause in scheduler queue', createdAt: '2026-12-20T04:01:00.000Z' },
      ]),
    }, { subject })

    const selectedOwner = { adapterId: 'chrys', instanceId: 'inst-1', environment: 'local' as const }
    const workNativeReturns: Array<Record<string, unknown>> = []
    let capturedContextPlan: ContextPackagePlan | undefined
    let contextStage: 'prepared' | 'loaded' | 'opened' = 'prepared'
    let importReceipt: Record<string, unknown> | undefined
    const downloadFiles = new Map<string, string>()

    const callPlugin: CallClientPlugin = async (component, inputRaw) => {
      const input = inputRaw as Record<string, unknown>
      if (component === 'account-access') {
        if (input.action === 'request-identity') return requestIdentity
        if (input.action === 'invoke-bound') {
          return await call(input.input as Record<string, unknown>, { subject }, undefined, undefined, typeof input.componentId === 'string' ? input.componentId : undefined)
        }
        if (input.action === 'content.download' || input.action === 'content.transfer.download') {
          const resolved = await archiveService.call({ action: 'shared-session.content.resolve', reference: input.reference }, { subject }) as { key: string; sha256: string; sizeBytes: number }
          const stored = storage.objects.get(resolved.key)
          if (!stored) throw new Error('missing stored object')
          const downloadId = randomUUID()
          const filePath = join(root, `dl-${downloadId}`)
          await writeFile(filePath, stored.bytes, { mode: 0o600 })
          downloadFiles.set(downloadId, filePath)
          return { downloadId, path: filePath, sizeBytes: stored.bytes.length, sha256: resolved.sha256 }
        }
        if (input.action === 'content.release') {
          const filePath = downloadFiles.get(String(input.downloadId))
          if (filePath) await rm(filePath, { force: true })
          return { released: true }
        }
      }
      if (component === 'agent-management') {
        if (input.action === 'work.instances') {
          return {
            contractVersion: 1,
            instances: [
              { owner: selectedOwner, name: 'iCode · Local', selected: true, version: '0.40.0', capability: { status: 'supported' } },
            ],
          }
        }
        if (input.action === 'work.defaults') {
          return { contractVersion: 1, owner: selectedOwner, configuration: { role: 'developer', model: 'sonnet', roleLabel: '开发', modelLabel: 'Sonnet' } }
        }
        if (input.action === 'session.import.capabilities') {
          return { supported: true, format: 'icode-session-json' }
        }
        if (input.action === 'session.export.capabilities') {
          return { format: 'icode-session-json', source: { nativeOwner: selectedOwner, sessionsRoot } }
        }
        if (input.action === 'session.snapshot.inspect') {
          return { format: 'icode-session-json', schemaVersion: 1, sessionId: nativeId, checkpoint: 'cp-v1', cwd: originalCwd, title: 'Local Inspected Title', compatible: true }
        }
        if (input.action === 'session.snapshot.verify') {
          return { ok: true }
        }
        if (input.action === 'work.native.return') {
          workNativeReturns.push(input)
          return { status: 'resumed', message: '已恢复原会话' }
        }
        if (input.action === 'session.import.prepare') {
          const plan = input.plan as { snapshot: { metadata: unknown }; source: { snapshotId: string; streamId: string; contributorId: string }; mapping: Array<{ targetRoot: string }>; configuration: { role: string; model: string } }
          importReceipt = {
            requestId: input.requestId,
            owner: input.owner,
            configuration: plan.configuration,
            snapshot: plan.snapshot.metadata,
            source: plan.source,
            authority: { ...authority, deviceId: 'dev-1' },
            stage: 'prepared',
            native: { sessionId: 'forked-native-999', cwd: plan.mapping[0]!.targetRoot },
          }
          return importReceipt
        }
        if (input.action === 'session.import.get') return importReceipt
        if (input.action === 'session.import.load') {
          importReceipt = {
            ...importReceipt!,
            stage: 'loaded',
            loadedEvidence: { cwd: targetCwd, historySha256: 'a'.repeat(64) },
          }
          return importReceipt
        }
        if (input.action === 'session.import.open') {
          importReceipt = {
            ...importReceipt!,
            stage: 'opened',
            loadedEvidence: { cwd: targetCwd, historySha256: 'a'.repeat(64) },
          }
          return importReceipt
        }
        if (input.action === 'context.prepare') {
          capturedContextPlan = input.plan as ContextPackagePlan
          contextStage = 'prepared'
          return { contractVersion: 1, requestId: input.requestId, preparation: 'prepared', context: 'unloaded', start: 'not-started' }
        }
        if (input.action === 'context.load') {
          contextStage = 'loaded'
          return { contractVersion: 1, requestId: input.requestId, preparation: 'prepared', context: 'loaded', start: 'started', native: { sessionId: 'qa-fork-777', cwd: targetCwd } }
        }
        if (input.action === 'context.get') {
          if (input.review === true) contextStage = 'opened'
          return {
            contractVersion: 1,
            requestId: input.requestId,
            preparation: 'prepared',
            context: contextStage === 'prepared' ? 'unloaded' : 'loaded',
            start: contextStage === 'prepared' ? 'not-started' : 'started',
            ...(contextStage !== 'prepared' ? { native: { sessionId: 'qa-fork-777', cwd: targetCwd } } : {}),
          }
        }
      }
      if (component === 'data-platform') {
        if (input.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
        if (input.action === 'shared-session.queue.status') return { sourceIdentity: { instanceId: '11111111-1111-4111-8111-111111111111' }, sources: [] }
      }
      throw new Error(`Unexpected peer call ${component}:${String(input.action)}`)
    }

    const materializer = new SessionMaterializer(dataDir)
    const personalClient = new PersonalSessionClient(
      { dataDir, businessUrl },
      materializer,
      () => true,
      async () => [{ root: extraRepo, identity: 'github.com/example/extra', remoteUrl: 'https://github.com/example/extra' }],
      () => new Set(['cached-local-session-1']),
    )

    const presence = await personalClient.call({
      action: 'personal-session.presence',
      sessionIds: [nativeId, 'cached-local-session-1', 'remote-only-session-xyz'],
      expectedIdentity: requestIdentity,
    }, callPlugin) as { locations: Record<string, 'local' | 'cloud'>; localCount: number }
    assert.deepEqual(presence, {
      locations: {
        [nativeId]: 'local',
        'cached-local-session-1': 'local',
        'remote-only-session-xyz': 'cloud',
      },
      localCount: 2,
    })

    const inspected = await personalClient.call({
      action: 'personal-session.inspect',
      sessionId: nativeId,
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionInspectResult
    assert.equal(inspected.localResume.available, true)
    assert.equal(inspected.localResume.cwd, originalCwd)
    assert.deepEqual(inspected.localResume.owner, selectedOwner)
    assert.equal(inspected.cloud.available, true)
    assert.equal(inspected.cloud.snapshot?.snapshotId, finalized.snapshotRef.snapshotId)
    assert.equal(inspected.cloud.hasTextIndex, true)
    assert.ok(inspected.cloud.textVersion)
    assert.equal(inspected.cloud.nativeFormat, 'icode-session-json')
    assert.deepEqual(inspected.directories.map(d => d.path), [originalCwd, extraRepo])

    const missingInspected = await personalClient.call({
      action: 'personal-session.inspect',
      sessionId: 'remote-only-session-xyz',
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionInspectResult
    assert.equal(missingInspected.localResume.available, false)
    assert.equal(missingInspected.cloud.available, false)

    const resumed = await personalClient.call({
      action: 'personal-session.resume',
      sessionId: nativeId,
      owner: selectedOwner,
      cwd: originalCwd,
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionResumeResult
    assert.equal(resumed.status, 'resumed')
    assert.equal(resumed.cwd, originalCwd)
    assert.equal(workNativeReturns.length, 1)

    const qaReqId = 'qa-req-001'
    const qaPrepared = await personalClient.call({
      action: 'personal-session.fork.prepare',
      sessionId: nativeId,
      requestId: qaReqId,
      mode: 'qa',
      textVersion: inspected.cloud.textVersion,
      owner: selectedOwner,
      directoryPath: targetCwd,
      configuration: { role: 'developer', model: 'sonnet' },
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionForkReceipt
    assert.equal(qaPrepared.stage, 'prepared')
    assert.equal(qaPrepared.forkMode, 'context-package')
    assert.ok(capturedContextPlan)
    assert.equal(capturedContextPlan!.sessionShareId, nativeId)
    assert.equal(capturedContextPlan!.directory.kind, 'local')

    const resolvedDir = await personalClient.call({
      action: 'context.directory.resolve',
      bindingId: capturedContextPlan!.directory.bindingId,
      expectedRevision: capturedContextPlan!.directory.expectedRevision,
      expectedIdentity: requestIdentity,
    }, callPlugin) as { contractVersion: number; subject: string; valid: boolean; root: string; binding: { bindingId: string; revision: number } }
    assert.equal(resolvedDir.contractVersion, 1)
    assert.equal(resolvedDir.valid, true)
    assert.equal(resolvedDir.root, targetCwd)

    const auth = await personalClient.call({
      action: 'context.authorize',
      sessionShareId: nativeId,
      requestId: qaReqId,
      expectedIdentity: requestIdentity,
    }, callPlugin) as { subject: string; serviceBinding: string }
    assert.deepEqual(auth, authority)

    const qaLoaded = await personalClient.call({
      action: 'personal-session.fork.load',
      sessionId: nativeId,
      requestId: qaReqId,
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionForkReceipt
    assert.equal(qaLoaded.stage, 'opened')
    assert.equal(qaLoaded.historyLoaded, true)
    assert.equal(qaLoaded.native?.sessionId, 'qa-fork-777')
    assert.ok(qaLoaded.derivation)

    const nativeReqId = 'native-req-001'
    const nativePrepared = await personalClient.call({
      action: 'personal-session.fork.prepare',
      sessionId: nativeId,
      requestId: nativeReqId,
      mode: 'native',
      snapshotId: finalized.snapshotRef.snapshotId,
      owner: selectedOwner,
      directoryPath: targetCwd,
      configuration: { role: 'developer', model: 'sonnet' },
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionForkReceipt
    assert.equal(nativePrepared.stage, 'prepared')
    assert.equal(nativePrepared.forkMode, 'native-import')

    const nativeLoaded = await personalClient.call({
      action: 'personal-session.fork.load',
      sessionId: nativeId,
      requestId: nativeReqId,
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionForkReceipt
    assert.equal(nativeLoaded.stage, 'loaded')
    assert.equal(nativeLoaded.historyLoaded, true)
    assert.ok(nativeLoaded.derivation)

    const nativeOpened = await personalClient.call({
      action: 'personal-session.fork.open',
      sessionId: nativeId,
      requestId: nativeReqId,
      expectedIdentity: requestIdentity,
    }, callPlugin) as PersonalSessionForkReceipt
    assert.equal(nativeOpened.stage, 'opened')
    assert.equal(nativeOpened.native?.sessionId, 'forked-native-999')
    assert.equal(nativeOpened.native?.cwd, targetCwd)
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})
