// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sessionText } from '../../support/data-platform/shared-session-fixture.js'
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import type { SessionObjectRef, SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import { waitFor } from '../../../../engineering/testing/async.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators } from '../../../../engineering/testing/service-pg.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { type ServerComponentId, packServerCached } from '../../support/data-platform/boundary-components.js'
import { closeBoundaryResources, createIsolatedDatabase, objectBindings } from '../../support/data-platform/boundary-host.js'

interface RegisteredAccount {
  userId: string
  accessToken: string
}

interface HostHarness {
  url: string
  managementToken: string
  callToken: string
  call: (componentId: string, input: unknown, token?: string) => Promise<{ status: number; body: any }>
  ok: (componentId: string, input: unknown, token: string | undefined, assert: Assertions) => Promise<any>
  peerCall: (componentId: string, input: unknown) => Promise<{ status: number; body: any }>
  register: (username: string, assert: Assertions) => Promise<RegisteredAccount>
}

async function withIsolatedHost(
  prefix: string,
  components: readonly ServerComponentId[],
  options: {
    objectStorageComponents: readonly ServerComponentId[]
    recordTelemetry?: (record: TelemetryRecord) => void
    callToken?: string
    beforeApply?: (url: string, componentId: ServerComponentId, callToken: string) => void
  },
  body: (host: HostHarness) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(realpathSync(tmpdir()), `dp-b-${prefix}-`))
  let db: Awaited<ReturnType<typeof createIsolatedDatabase>> | undefined
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  try {
    db = await createIsolatedDatabase()
    const keys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const managementToken = `mgmt-${randomBytes(8).toString('hex')}`
    const callToken = options.callToken ?? `svc-${randomBytes(8).toString('hex')}`
    app = await createBusinessHost({
      dataDir: join(root, 'host'),
      token: managementToken,
      callToken,
      publicKey: keys.publicKey,
      authorizerComponentId: 'account-access-server',
      pg: { url: db.pgUrl, maxConnections: 8 },
      ...(options.recordTelemetry ? { recordTelemetry: options.recordTelemetry } : {}),
      objectStorage: {
        schemaVersion: 1,
        stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: `${prefix}/` } },
        bindings: objectBindings(options.objectStorageComponents),
      },
    })
    for (const componentId of components) {
      options.beforeApply?.(app.url, componentId, callToken)
      const packed = await packServerCached(componentId)
      const digest = sha256(packed.bytes)
      const release = {
        componentId,
        version: packed.version,
        dependencies: packed.dependencies,
        hostApi: packed.hostApi,
        publisher: 'test',
        type: 'feature',
        artifact: 'artifact.json',
        sha256: digest,
        signature: signRelease(keys.privateKey, componentId, packed.version, digest),
      }
      const response = await fetch(`${app.url}/components/apply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${managementToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ release, artifact: packed.bytes.toString('base64') }),
      })
      if (response.status !== 200) {
        throw new Error(`failed to apply ${componentId}: ${response.status} ${await response.text()}`)
      }
      await response.body?.cancel()
    }
    const call = async (componentId: string, input: unknown, token?: string) => {
      const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
      traceHeaders(headers)
      const response = await fetch(`${app!.url}/business/${componentId}/call`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input }),
      })
      const text = await response.text()
      let body: any
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
      return { status: response.status, body }
    }
    const ok = async (componentId: string, input: unknown, token: string | undefined, assert: Assertions) => {
      const result = await call(componentId, input, token)
      assert.equal(result.status, 200, `${componentId}: ${JSON.stringify(result.body)}`)
      return result.body
    }
    const peerCall = async (componentId: string, input: unknown) => {
      const headers: Record<string, string> = { authorization: `Bearer ${callToken}`, 'content-type': 'application/json' }
      traceHeaders(headers)
      const response = await fetch(`${app!.url}/components/${componentId}/call`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input }),
      })
      const text = await response.text()
      let body: any
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
      return { status: response.status, body }
    }
    const register = (username: string, assert: Assertions): Promise<RegisteredAccount> =>
      ok('account-access-server', { action: 'register', username, password: `${username}-password-123` }, undefined, assert)
    await body({ url: app.url, managementToken, callToken, call, ok, peerCall, register })
  } finally {
    await closeBoundaryResources(() => app?.close(), () => db?.drop(), () => rm(root, { recursive: true, force: true }))
  }
}

function makeSnapshotObjects(payloadText: string) {
  const bytes = Buffer.from(payloadText, 'utf8')
  const mid = Math.max(1, Math.floor(bytes.length / 2))
  const bodies = [bytes.subarray(0, mid), bytes.subarray(mid)]
  const chunks: SessionObjectRef[] = bodies.map(body => ({
    kind: 'chunk',
    sha256: createHash('sha256').update(body).digest('hex'),
    sizeBytes: body.length,
  }))
  const pageBytes = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: chunks }), 'utf8')
  const page: SessionObjectRef = {
    kind: 'page',
    sha256: createHash('sha256').update(pageBytes).digest('hex'),
    sizeBytes: pageBytes.length,
  }
  const fullSha256 = createHash('sha256').update(bytes).digest('hex')
  return { bytes, bodies, chunks, pageBytes, page, fullSha256 }
}

async function uploadAndFinalizeSnapshot(
  host: HostHarness,
  token: string,
  personalCtx: { scope: { kind: 'personal-session'; sessionSpaceId: string }; bindingId: string; scopeRevision: number },
  streamId: string,
  nativeSessionId: string,
  instanceId: string,
  payloadText: string,
  sourceRevision: number,
  assert: Assertions,
  explicitProjectId?: string,
) {
  const snap = makeSnapshotObjects(payloadText)
  const prepared = await host.ok('data-platform-server', {
    ...personalCtx,
    action: 'shared-session.snapshot.prepare',
    operationId: `prepare-${streamId}-${sourceRevision}`,
    streamId,
    sourceRevision,
    root: snap.page,
    descriptor: {
      mode: 'full-stream',
      format: 'icode-session-json/v1',
      checkpoint: `ckpt-${sourceRevision}`,
      branchId: 'main',
      selection: 'entire-session',
      complete: true,
      native: {
        format: 'icode-session-json',
        schemaVersion: 1,
        sessionId: nativeSessionId,
        checkpoint: `ckpt-${sourceRevision}`,
        sha256: snap.fullSha256,
        bytes: snap.bytes.length,
        turnCounter: 2,
        completeness: 'saved-native-state',
        history: 'current-saved-branch',
      },
      source: { cwd: '/workspace/s3-repo', deviceId: instanceId },
    },
  }, token, assert) as { publicationId: string }

  for (const [object, body] of [...snap.chunks.map((c, idx) => [c, snap.bodies[idx]!] as const), [snap.page, snap.pageBytes] as const]) {
    const access = await host.ok('data-platform-server', {
      ...personalCtx,
      action: 'shared-session.object.prepare',
      direct: false,
      publicationId: prepared.publicationId,
      object,
    }, token, assert) as { state: string; ticket?: UploadAccess }
    assert.equal(access.state, 'upload')
    assert.equal(access.ticket, undefined)
    const uploadRes = await fetch(`${host.url}/business/data-platform-server/content-upload`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
        'x-icode-content-reference': Buffer.from(JSON.stringify({ ...personalCtx, publicationId: prepared.publicationId, object }), 'utf8').toString('base64url'),
      },
      body: body as Uint8Array<ArrayBuffer>,
    })
    assert.equal(uploadRes.status, 200, await uploadRes.clone().text())
    await uploadRes.body?.cancel()
    const verified = await host.ok('data-platform-server', {
      ...personalCtx,
      action: 'shared-session.object.verify',
      publicationId: prepared.publicationId,
      object,
    }, token, assert) as { state: string }
    assert.equal(verified.state, 'verified')
  }

  const finalized = await host.ok('data-platform-server', {
    ...personalCtx,
    action: 'shared-session.snapshot.finalize',
    operationId: `finalize-${streamId}-${sourceRevision}`,
    publicationId: prepared.publicationId,
    ...(explicitProjectId ? { explicitProjectId } : {}),
  }, token, assert) as { outcome: string; snapshotRef: SharedSnapshotRef }
  assert.equal(finalized.outcome, 'ready')
  return { snap, snapshotRef: finalized.snapshotRef }
}

flowTest('S3: project session sharing, task linking, cross-member L2/L3 read, revocation protection and lineage', { category: 'business', timeout: 120000 }, async flow => {
  const records: TelemetryRecord[] = []
  const linkWitness = bindObservedOperation(flow, () => records, {
    name: 'collab.task.task.session.link',
    componentId: 'team-collaboration-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'team-collaboration-server' },
      { name: 'service.business.call', componentId: 'team-collaboration-server' },
    ],
    checkpoints: {
      linked: { event: 'operation.completed', attributes: { name: 'collab.task.task.session.link' } },
    },
  })
  const revokeWitness = bindObservedOperation(flow, () => records, {
    name: 'session-management.server.project-session.revoke',
    componentId: 'session-management-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'session-management-server' },
      { name: 'service.business.call', componentId: 'session-management-server' },
    ],
    checkpoints: {
      revoked: { event: 'operation.completed', attributes: { name: 'session-management.server.project-session.revoke' } },
    },
  })

  await withIsolatedHost('s3', [
    'account-access-server',
    'team-groups-server',
    'project-management-server',
    'collaboration-workflow-server',
    'data-platform-server',
    'session-management-server',
    'team-collaboration-server',
  ], {
    objectStorageComponents: ['account-access-server', 'team-collaboration-server', 'data-platform-server'],
    recordTelemetry: record => records.push(record),
  }, async host => {
    let owner!: RegisteredAccount
    let member!: RegisteredAccount
    let outsider!: RegisteredAccount
    const titleToken = `ghp_${randomBytes(13).toString('hex')}`
    let projectId = ''
    let taskId = ''
    let nodeId = ''
    let roundId = ''
    let projectSessionId = ''
    let childProjectSessionId = ''
    let linkScope!: { projectId: string; taskId: string; nodeId: string; linkId: string }
    let snapshotRef!: SharedSnapshotRef
    let chunkRef!: SessionObjectRef
    let pageRef!: SessionObjectRef
    const streamId = 's3-owner-stream'
    const nativeSessionId = 's3-owner-native-001'
    const personalBindingId = 's3-personal-binding'
    const personalCtx = {
      scope: { kind: 'personal-session' as const, sessionSpaceId: 's3-personal-space' },
      bindingId: personalBindingId,
      scopeRevision: 1,
    }

    await linkWitness.checkpoint('linked', async (a: Assertions) => {
      owner = await host.register('s3-owner', a)
      member = await host.register('s3-member', a)
      outsider = await host.register('s3-outsider', a)
      await configureGroupAdministrators(host.url, host.managementToken, [owner.userId])
      const team = await host.ok('team-groups-server', { action: 'create', name: 'S3 Sharing Team' }, owner.accessToken, a)
      await host.ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken, a)

      projectId = randomUUID()
      await host.ok('project-management-server', {
        action: 'project.create',
        projectId,
        teamId: team.id,
        operationId: 's3-project-create',
        definition: {
          name: 'S3 Boundary Project',
          description: 'Black-box project session sharing guard',
          businessOwnerId: owner.userId,
          visibility: 'public',
          repository: {
            repositoryId: 'primary',
            remoteUrl: 'https://github.com/Example-Org/Sample-Project.git',
            identity: 'github.com/Example-Org/Sample-Project',
          },
          resources: [],
        },
      }, owner.accessToken, a)

      await host.ok('data-platform-server', {
        ...personalCtx,
        action: 'shared-session.source.register',
        operationId: 's3-source-register',
        streamId,
        title: `Debug token ${titleToken} in auth flow`,
        identity: {
          adapterId: 'chrys',
          instanceId: 'owner-device-1',
          nativeSessionId,
          workspaceId: 's3-workspace-1',
        },
      }, owner.accessToken, a)

      await host.ok('data-platform-server', {
        ...personalCtx,
        action: 'shared-session.bind',
        operationId: 's3-source-bind',
        streamId,
        selection: 'entire-session',
        expectedScopeRevision: 0,
      }, owner.accessToken, a)

      const indexed = await host.ok('session-management-server', {
        action: 'shared-session.index.upsert',
        operationId: 's3-index-upsert-1',
        streamId,
        adapterId: 'chrys',
        tool: 'chrys',
        title: `Debug token ${titleToken} in auth flow`,
        cwd: '/workspace/s3-repo',
        repoIdentity: 'github.com/Example-Org/Sample-Project',
        touchedFiles: ['business/auth.ts'],
        text: sessionText([
          {
            turnId: 't-1',
            turnNumber: 1,
            role: 'user',
            content: 'Inspect Bearer secret_token_1234567890abcdef in business/auth.ts',
            touchedFiles: ['business/auth.ts'],
            createdAt: '2026-12-20T10:00:00.000Z',
          },
          {
            turnId: 't-2',
            turnNumber: 2,
            role: 'assistant',
            content: 'Verified token validation path in business/auth.ts and added guard checks.',
            touchedFiles: ['business/auth.ts'],
            createdAt: '2026-12-20T10:01:00.000Z',
          },
        ]),
      }, owner.accessToken, a)
      a.equal(indexed.streamId, streamId)
      a.equal(indexed.turnCount, 2)
      a.equal(indexed.redactedTurns, 1)
      a.equal(indexed.meaningful, true)

      const beforeClaim = await host.ok('session-management-server', { action: 'project-session.query', projectId }, member.accessToken, a)
      a.deepEqual(beforeClaim.sessions, [])

      const uploaded = await uploadAndFinalizeSnapshot(
        host,
        owner.accessToken,
        personalCtx,
        streamId,
        nativeSessionId,
        'owner-device-1',
        JSON.stringify({ messages: [{ role: 'user', text: 'L3 full snapshot payload UTF-8 ✓' }] }),
        1,
        a,
      )
      snapshotRef = uploaded.snapshotRef
      chunkRef = uploaded.snap.chunks[0]!
      pageRef = uploaded.snap.page

      const claimed = await host.ok('session-management-server', {
        action: 'project-session.claim',
        projectId,
        streamId,
      }, owner.accessToken, a) as { sessionId: string; latestReadySnapshotRef: SharedSnapshotRef }
      a.match(claimed.sessionId, /^session-[a-f0-9]{32}$/)
      a.deepEqual(claimed.latestReadySnapshotRef, snapshotRef)
      projectSessionId = claimed.sessionId

      const postClaimNoAttr = await host.call('session-management-server', {
        action: 'shared-session.index.upsert',
        operationId: 's3-index-no-attr-after-claim',
        streamId,
        adapterId: 'chrys',
        text: sessionText([{ turnId: 't-3', turnNumber: 3, role: 'user', content: 'Follow-up turn without projectAttribution', createdAt: '2026-12-20T10:02:00.000Z' }]),
      }, owner.accessToken)
      a.equal(postClaimNoAttr.status, 409)

      const queried = await host.ok('session-management-server', {
        action: 'project-session.query',
        projectId,
        includeFacets: true,
      }, member.accessToken, a)
      a.equal(queried.sessions.length, 1)
      const row = queried.sessions[0]
      a.equal(row.sessionId, projectSessionId)
      a.equal(row.toolDisplayName, 'iCode')
      a.equal(queried.facets.mineCount, 0)
      const ownSessions = await host.ok('session-management-server', { action: 'project-session.query', projectId, includeFacets: true }, owner.accessToken, a)
      a.equal(ownSessions.facets.mineCount, 1)
      a.equal(row.authorId, owner.userId)
      a.equal(row.hasTextIndex, true)
      a.equal(row.hasNativeSnapshot, true)
      a.equal(row.canContinue, true)
      a.equal(row.turnCount, 2)
      a.equal(String(row.title).includes(titleToken), false)
      a.equal(String(row.title).includes('[REDACTED_GITHUB_TOKEN]'), true)

      const detail = await host.ok('session-management-server', {
        action: 'project-session.get',
        projectId,
        sessionId: projectSessionId,
      }, member.accessToken, a)
      a.equal(detail.sessionId, projectSessionId)
      a.equal(detail.ownerId, owner.userId)
      a.deepEqual(detail.latestReadySnapshotRef, snapshotRef)

      const textQa = await host.ok('session-management-server', {
        action: 'project-session.text.read',
        projectId,
        sessionId: projectSessionId,
        view: 'qa',
      }, member.accessToken, a)
      a.equal(textQa.turns.length, 2)
      const userTurn = textQa.turns.find((t: any) => t.turnId === 't-1')
      a.ok(userTurn)
      a.equal(userTurn.redacted, true)
      a.equal(String(userTurn.content).includes('secret_token_1234567890abcdef'), false)

      const textFull = await host.ok('session-management-server', {
        action: 'project-session.text.read',
        projectId,
        sessionId: projectSessionId,
        fromTurn: 1,
      }, member.accessToken, a)
      a.equal(textFull.turns.length, 2)
      a.equal(textFull.session.sessionId, projectSessionId)

      const versions = await host.ok('session-management-server', {
        action: 'project-session.versions.list',
        projectId,
        sessionId: projectSessionId,
      }, member.accessToken, a)
      a.equal(versions.versions.length, 1)
      a.deepEqual(versions.versions[0].snapshotRef, snapshotRef)

      const projectScopeCtx = {
        scope: { kind: 'project-session' as const, projectId },
        bindingId: projectSessionId,
        scopeRevision: 1,
      }
      const ungrantedProjectRef = {
        ...projectScopeCtx,
        snapshotId: snapshotRef.snapshotId,
        path: [pageRef.sha256, chunkRef.sha256],
      }
      a.equal((await host.call('data-platform-server', {
        action: 'shared-session.content.resolve',
        reference: ungrantedProjectRef,
      }, member.accessToken)).status, 403)

      const transferGrant = await host.ok('session-management-server', {
        ...projectScopeCtx,
        action: 'shared-session.transfer.authorize',
        snapshotId: snapshotRef.snapshotId,
      }, member.accessToken, a) as { grantId: string; expiresAt: string }
      a.ok(typeof transferGrant.grantId === 'string' && transferGrant.grantId.length > 0)

      const l3Reference = {
        grantId: transferGrant.grantId,
        snapshotId: snapshotRef.snapshotId,
        path: [pageRef.sha256, chunkRef.sha256],
      }
      const resolvedL3 = await host.ok('data-platform-server', {
        action: 'shared-session.content.resolve',
        reference: l3Reference,
      }, member.accessToken, a)
      a.equal(resolvedL3.kind, 'object')
      a.equal(resolvedL3.sha256, chunkRef.sha256)
      a.equal(resolvedL3.sizeBytes, chunkRef.sizeBytes)

      const streamedL3 = await fetch(`${host.url}/business/data-platform-server/content`, {
        method: 'POST',
        headers: { authorization: `Bearer ${member.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reference: l3Reference }),
      })
      a.equal(streamedL3.status, 200)
      const streamedBytes = Buffer.from(await streamedL3.arrayBuffer())
      a.deepEqual(streamedBytes, uploaded.snap.bodies[0])

      a.equal((await host.call('session-management-server', { action: 'project-session.query', projectId }, outsider.accessToken)).status, 403)
      a.equal((await host.call('session-management-server', { action: 'project-session.get', projectId, sessionId: projectSessionId }, outsider.accessToken)).status, 403)
      a.equal((await host.call('session-management-server', { action: 'project-session.text.read', projectId, sessionId: projectSessionId, view: 'qa' }, outsider.accessToken)).status, 403)
      a.equal((await host.call('session-management-server', { action: 'project-session.versions.list', projectId, sessionId: projectSessionId }, outsider.accessToken)).status, 403)
      a.equal((await host.call('session-management-server', { ...projectScopeCtx, action: 'shared-session.transfer.authorize', snapshotId: snapshotRef.snapshotId }, outsider.accessToken)).status, 403)
      a.equal((await host.call('data-platform-server', { action: 'shared-session.content.resolve', reference: l3Reference }, outsider.accessToken)).status, 403)
      const outsiderStream = await fetch(`${host.url}/business/data-platform-server/content`, {
        method: 'POST',
        headers: { authorization: `Bearer ${outsider.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reference: l3Reference }),
      })
      a.equal(outsiderStream.status, 403)
      await outsiderStream.body?.cancel()
      a.equal((await host.call('session-management-server', { action: 'project-session.references.get', projectId, sessionId: projectSessionId }, outsider.accessToken)).status, 403)
      a.equal((await host.call('session-management-server', { action: 'project-session.children.get', projectId, sessionId: projectSessionId }, outsider.accessToken)).status, 403)
      a.equal((await host.call('session-management-server', { action: 'project-session.revoke', projectId, sessionId: projectSessionId }, outsider.accessToken)).status, 403)
      a.equal((await host.call('session-management-server', { action: 'project-session.revoke', projectId, sessionId: projectSessionId }, member.accessToken)).status, 403)

      taskId = randomUUID()
      await host.ok('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId },
        operationId: 's3-task-create',
        input: {
          title: 'S3 linked session task',
          goal: 'Verify cross-plugin task-session linkage and revocation protection',
          completionCriteria: 'All boundary guards pass',
          ownerId: owner.userId,
        },
      }, owner.accessToken, a)
      const view = await host.ok('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.view.get',
        scope: { projectId, taskId },
      }, owner.accessToken, a)
      nodeId = view.nodes[0].nodeId
      roundId = view.nodes[0].round.roundId
      linkScope = { projectId, taskId, nodeId, linkId: 's3-link-primary' }

      const linked = await linkWitness.run(() => host.ok('team-collaboration-server', {
        action: 'task.session.link',
        scope: linkScope,
        roundId,
        sessionId: projectSessionId,
        operationId: 's3-link-op',
      }, member.accessToken, a))
      a.equal(linked.projectSessionId, projectSessionId)
      a.equal(linked.detached, false)

      const directPending = await host.call('session-management-server', {
        action: 'project-session.pending-task-link.register',
        projectId,
        adapterId: 'chrys',
        nativeSessionId: 's3-pending-native-001',
        taskId,
        nodeId,
      }, owner.accessToken)
      a.equal(directPending.status, 403)

      const autoPending = await host.ok('team-collaboration-server', {
        action: 'task.session.auto-link',
        scope: { projectId, taskId, nodeId },
        adapterId: 'chrys',
        nativeSessionId: 's3-pending-native-001',
        trigger: 'cli-write',
      }, owner.accessToken, a)
      a.equal(autoPending.outcome, 'pending')

      const pendingStreamId = 's3-pending-stream'
      await host.ok('data-platform-server', {
        scope: { kind: 'personal-session', sessionSpaceId: 's3-pending-space' },
        bindingId: 's3-pending-binding',
        scopeRevision: 1,
        action: 'shared-session.source.register',
        operationId: 's3-pending-register',
        streamId: pendingStreamId,
        title: 'Pending reconciled session',
        identity: {
          adapterId: 'chrys',
          instanceId: 'owner-device-1',
          nativeSessionId: 's3-pending-native-001',
          workspaceId: 's3-workspace-1',
        },
      }, owner.accessToken, a)
      const reconciledIndex = await host.ok('session-management-server', {
        action: 'shared-session.index.upsert',
        operationId: 's3-pending-upsert',
        streamId: pendingStreamId,
        adapterId: 'chrys',
        title: 'Pending reconciled session',
        text: sessionText([
          { turnId: 'p1', turnNumber: 1, role: 'user', content: 'Pending task link reconciliation user turn', createdAt: '2026-12-20T11:00:00.000Z' },
          { turnId: 'p2', turnNumber: 2, role: 'assistant', content: 'Pending task link reconciliation assistant turn', createdAt: '2026-12-20T11:01:00.000Z' },
        ]),
        projectAttribution: { projectId, attributionSource: 'repo-path' },
      }, owner.accessToken, a)
      a.equal(reconciledIndex.reconciledTasks, 1)

      const taskSessions = await host.ok('team-collaboration-server', {
        action: 'task.session.list',
        scope: { projectId, taskId, nodeId },
        after: '',
      }, member.accessToken, a)
      a.equal(taskSessions.sessions.length, 2)
      a.ok(taskSessions.sessions.some((s: any) => s.projectSessionId === projectSessionId && s.sessionOwnerId === owner.userId))
      a.ok(taskSessions.sessions.some((s: any) => s.projectSessionId === reconciledIndex.projectSessionId))
      a.equal((await host.call('team-collaboration-server', {
        action: 'task.session.list',
        scope: { projectId, taskId, nodeId },
        after: '',
      }, outsider.accessToken)).status, 403)

      const refsWhileLinked = await host.ok('session-management-server', {
        action: 'project-session.references.get',
        projectId,
        sessionId: projectSessionId,
      }, owner.accessToken, a)
      a.equal(refsWhileLinked.revocable, false)
      a.equal(refsWhileLinked.references.length, 1)
      a.equal(refsWhileLinked.references[0].kind, 'task-link')
      a.equal(refsWhileLinked.references[0].taskId, taskId)
      a.equal(refsWhileLinked.references[0].nodeId, nodeId)
      a.equal(refsWhileLinked.references[0].linkId, linkScope.linkId)

      const blockedByTask = await host.ok('session-management-server', {
        action: 'project-session.revoke',
        projectId,
        sessionId: projectSessionId,
      }, owner.accessToken, a)
      a.equal(blockedByTask.revoked, false)
      a.equal(blockedByTask.references.revocable, false)
      a.equal(blockedByTask.references.references.length, 1)

      const memberForkChild = {
        adapterId: 'chrys',
        instanceId: 'member-device-1',
        nativeSessionId: 's3-member-fork-001',
      }
      const derived = await host.ok('session-management-server', {
        ...projectScopeCtx,
        action: 'shared-session.derivation.record',
        operationId: 's3-member-derivation-1',
        requestId: 's3-member-fork-req-1',
        parentSnapshotId: snapshotRef.snapshotId,
        child: memberForkChild,
      }, member.accessToken, a)
      a.equal(derived.parent.snapshotId, snapshotRef.snapshotId)
      a.equal(derived.child.nativeSessionId, memberForkChild.nativeSessionId)
      a.equal(derived.origin, 'import')

      const childrenBeforeChildClaim = await host.ok('session-management-server', {
        action: 'project-session.children.get',
        projectId,
        sessionId: projectSessionId,
      }, owner.accessToken, a)
      a.equal(childrenBeforeChildClaim.children.length, 1)
      a.equal(childrenBeforeChildClaim.children[0].nativeSessionId, memberForkChild.nativeSessionId)
      a.equal(childrenBeforeChildClaim.children[0].parentSourceRevision, 1)
      a.equal(childrenBeforeChildClaim.children[0].origin, 'import')

      const snapshotChildren = await host.ok('session-management-server', {
        ...projectScopeCtx,
        action: 'shared-session.lineage.children.get',
        snapshotId: snapshotRef.snapshotId,
      }, member.accessToken, a)
      a.equal(snapshotChildren.snapshotId, snapshotRef.snapshotId)
      a.equal(snapshotChildren.children.length, 1)
      a.equal(snapshotChildren.children[0].nativeSessionId, memberForkChild.nativeSessionId)

      const originInProject = await host.ok('session-management-server', {
        ...projectScopeCtx,
        action: 'shared-session.lineage.origin.get',
        child: memberForkChild,
      }, member.accessToken, a)
      a.equal(originInProject.parent.snapshotId, snapshotRef.snapshotId)
      a.equal(originInProject.parent.streamId, streamId)
      a.equal(originInProject.parent.sessionId, projectSessionId)
      a.equal(originInProject.origin, 'import')

      const unknownOrigin = await host.ok('session-management-server', {
        ...projectScopeCtx,
        action: 'shared-session.lineage.origin.get',
        child: { adapterId: 'chrys', instanceId: 'member-device-1', nativeSessionId: 's3-unknown-native' },
      }, member.accessToken, a)
      a.equal(unknownOrigin.parent, null)
      a.equal((await host.call('session-management-server', {
        ...projectScopeCtx,
        action: 'shared-session.lineage.origin.get',
        child: memberForkChild,
      }, outsider.accessToken)).status, 403)

      const memberChildStreamId = 's3-member-fork-stream'
      const childPersonal = {
        scope: { kind: 'personal-session' as const, sessionSpaceId: 's3-member-space' },
        bindingId: 's3-member-child-binding',
        scopeRevision: 1,
      }
      await host.ok('data-platform-server', {
        ...childPersonal,
        action: 'shared-session.source.register',
        operationId: 's3-member-child-register',
        streamId: memberChildStreamId,
        title: 'Member forked session',
        identity: { ...memberForkChild, workspaceId: 's3-member-ws' },
      }, member.accessToken, a)
      const memberChildClaim = await host.ok('session-management-server', {
        action: 'project-session.claim',
        projectId,
        streamId: memberChildStreamId,
      }, member.accessToken, a)
      childProjectSessionId = memberChildClaim.sessionId

      await host.ok('data-platform-server', {
        ...childPersonal, action: 'shared-session.bind', operationId: 's3-child-bind', streamId: memberChildStreamId,
        expectedScopeRevision: 0, selection: 'entire-session',
      }, member.accessToken, a)
      const childTurns: Parameters<typeof sessionText>[0] = [
        { turnId: 'fork-q', turnNumber: 1, role: 'user', content: 'Which checks were inherited?', createdAt: '2026-12-20T11:02:00.000Z' },
        { turnId: 'fork-a', turnNumber: 2, role: 'assistant', content: 'All checks from the original session.', createdAt: '2026-12-20T11:03:00.000Z' },
      ]
      const childUpload = await uploadAndFinalizeSnapshot(
        host, member.accessToken, childPersonal, memberChildStreamId, memberForkChild.nativeSessionId,
        memberForkChild.instanceId, JSON.stringify({ messages: childTurns }), 1, a, projectId,
      )
      await host.ok('session-management-server', {
        action: 'project-session.snapshot.grant', streamId: memberChildStreamId,
        snapshotId: childUpload.snapshotRef.snapshotId, explicitProjectId: projectId,
      }, member.accessToken, a)
      const childScope = { projectId, taskId, nodeId, linkId: 's3-child-link' }
      await host.ok('team-collaboration-server', {
        action: 'task.session.link', scope: childScope, roundId, sessionId: childProjectSessionId, operationId: 's3-child-link-op',
      }, member.accessToken, a)
      const childSession = { projectId, sessionId: childProjectSessionId }
      const readFork = async () => {
        const detail = await host.ok('session-management-server', { action: 'project-session.get', ...childSession }, owner.accessToken, a)
        const list = await host.ok('team-collaboration-server', {
          action: 'task.session.list', scope: { projectId, taskId, nodeId }, after: '',
        }, owner.accessToken, a)
        const link = list.sessions.find((row: { projectSessionId: string }) => row.projectSessionId === childProjectSessionId)
        a.equal(link.canContinue, true)
        a.deepEqual(link.latestReady.snapshotRef, childUpload.snapshotRef)
        a.equal(link.latestReady.snapshotRef.sourceRevision, 1)
        a.equal(link.latestReady.snapshotRef.descriptor.native.turnCounter, 2)
        a.ok(link.latestReady.syncedAt)
        return { detail, link }
      }
      const beforeText = await readFork()
      a.notEqual(beforeText.detail.hasTextIndex, true)
      a.notEqual(beforeText.link.hasTextIndex, true)
      a.equal(beforeText.detail.textVersion, undefined)
      const readChildText = { action: 'project-session.text.read', ...childSession, view: 'qa' }
      a.equal((await host.call('session-management-server', readChildText, owner.accessToken)).status, 404)
      const published = await host.ok('session-management-server', {
        action: 'shared-session.index.upsert', operationId: 's3-child-index', streamId: memberChildStreamId,
        adapterId: 'chrys', text: sessionText(childTurns), projectAttribution: { projectId, attributionSource: 'explicit' },
      }, member.accessToken, a)
      a.equal(published.projectSessionId, childProjectSessionId)
      const afterText = await readFork()
      a.equal(afterText.detail.hasTextIndex, true)
      a.equal(afterText.detail.textVersion, published.version)
      a.ok(afterText.detail.textSyncedAt)
      a.equal(afterText.link.hasTextIndex, true)
      a.equal(afterText.link.latestReady.syncedAt, beforeText.link.latestReady.syncedAt)
      const childText = await host.ok('session-management-server', readChildText, owner.accessToken, a)
      a.deepEqual(childText.turns.map((turn: { content: string }) => turn.content), childTurns.map(turn => turn.content))
      a.equal((await host.call('session-management-server', readChildText, outsider.accessToken)).status, 403)
      await host.ok('team-collaboration-server', {
        action: 'task.session.unlink', scope: childScope, operationId: 's3-child-unlink-op',
      }, member.accessToken, a)

      const childrenAfterChildClaim = await host.ok('session-management-server', {
        action: 'project-session.children.get',
        projectId,
        sessionId: projectSessionId,
      }, member.accessToken, a)
      a.equal(childrenAfterChildClaim.children.length, 1)
      a.equal(childrenAfterChildClaim.children[0].sessionId, childProjectSessionId)

      const refsWithTaskAndDerived = await host.ok('session-management-server', {
        action: 'project-session.references.get',
        projectId,
        sessionId: projectSessionId,
      }, owner.accessToken, a)
      a.equal(refsWithTaskAndDerived.revocable, false)
      a.deepEqual(
        refsWithTaskAndDerived.references.map((r: any) => r.kind).sort(),
        ['derived', 'task-link'],
      )
    })

    await revokeWitness.checkpoint('revoked', async (a: Assertions) => {
      const unlinked = await host.ok('team-collaboration-server', {
        action: 'task.session.unlink',
        scope: linkScope,
        operationId: 's3-unlink-op',
      }, member.accessToken, a)
      a.equal(unlinked.detached, true)

      const blockedByDerived = await host.ok('session-management-server', {
        action: 'project-session.revoke',
        projectId,
        sessionId: projectSessionId,
      }, owner.accessToken, a)
      a.equal(blockedByDerived.revoked, false)
      a.equal(blockedByDerived.references.references.length, 1)
      a.equal(blockedByDerived.references.references[0].kind, 'derived')

      const childRevoked = await host.ok('session-management-server', {
        action: 'project-session.revoke',
        projectId,
        sessionId: childProjectSessionId,
      }, member.accessToken, a)
      a.equal(childRevoked.revoked, true)

      const refsCleared = await host.ok('session-management-server', {
        action: 'project-session.references.get',
        projectId,
        sessionId: projectSessionId,
      }, owner.accessToken, a)
      a.equal(refsCleared.revocable, true)
      a.deepEqual(refsCleared.references, [])

      const revoked = await revokeWitness.run(() => host.ok('session-management-server', {
        action: 'project-session.revoke',
        projectId,
        sessionId: projectSessionId,
      }, owner.accessToken, a))
      a.equal(revoked.revoked, true)
      a.equal(typeof revoked.revokedAt, 'string')

      a.equal((await host.call('session-management-server', { action: 'project-session.get', projectId, sessionId: projectSessionId }, member.accessToken)).status, 404)
      a.equal((await host.call('session-management-server', { action: 'project-session.text.read', projectId, sessionId: projectSessionId, view: 'qa' }, member.accessToken)).status, 404)
      a.equal((await host.call('session-management-server', { action: 'project-session.versions.list', projectId, sessionId: projectSessionId }, member.accessToken)).status, 404)
      a.equal((await host.call('session-management-server', {
        scope: { kind: 'project-session', projectId },
        bindingId: projectSessionId,
        scopeRevision: 1,
        action: 'shared-session.transfer.authorize',
        snapshotId: snapshotRef.snapshotId,
      }, member.accessToken)).status, 404)

      const queryAfterRevoke = await host.ok('session-management-server', { action: 'project-session.query', projectId }, member.accessToken, a)
      a.equal(queryAfterRevoke.sessions.some((s: any) => s.sessionId === projectSessionId), false)

      const personalGet = await host.ok('session-management-server', {
        action: 'personal-session.get',
        sessionId: nativeSessionId,
      }, owner.accessToken, a)
      a.equal(personalGet.streamId, streamId)
      a.equal(personalGet.ownerId, owner.userId)
      a.equal(personalGet.turnCount, 2)
      a.deepEqual(personalGet.latestReadySnapshotRef, snapshotRef)

      const personalText = await host.ok('session-management-server', {
        action: 'personal-session.text.read',
        sessionId: personalBindingId,
        view: 'qa',
      }, owner.accessToken, a)
      a.equal(personalText.turns.length, 2)
      a.equal(personalText.turns.some((t: any) => t.turnId === 't-2'), true)

      a.equal((await host.call('session-management-server', { action: 'personal-session.get', sessionId: nativeSessionId }, member.accessToken)).status, 404)
      a.equal((await host.call('session-management-server', { action: 'personal-session.text.read', sessionId: nativeSessionId, view: 'qa' }, member.accessToken)).status, 404)
    })
  })
})

flowTest('S6 Trimmed A: data-platform-server and team-collaboration-server operate cleanly without data-access-server', { category: 'business', timeout: 120000 }, async flow => {
  const records: TelemetryRecord[] = []
  const witness = bindObservedOperation(flow, () => records, {
    name: 'collab.task.task.session.link',
    componentId: 'team-collaboration-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'team-collaboration-server' },
      { name: 'service.business.call', componentId: 'team-collaboration-server' },
    ],
    checkpoints: {
      linked: { event: 'operation.completed', attributes: { name: 'collab.task.task.session.link' } },
    },
  })

  await withIsolatedHost('trim-a', [
    'account-access-server',
    'team-groups-server',
    'project-management-server',
    'collaboration-workflow-server',
    'data-platform-server',
    'session-management-server',
    'team-collaboration-server',
  ], {
    objectStorageComponents: ['account-access-server', 'team-collaboration-server', 'data-platform-server'],
    recordTelemetry: record => records.push(record),
  }, async host => {
    await witness.checkpoint('linked', async (a: Assertions) => {
      const health = await fetch(`${host.url}/health`)
      a.equal(health.status, 200)
      await health.body?.cancel()
      const missingDataAccess = await fetch(`${host.url}/components/data-access-server/snapshot`, {
        headers: { authorization: `Bearer ${host.managementToken}` },
      })
      a.equal(missingDataAccess.status, 503)
      const missingBody = await missingDataAccess.json() as { code?: string }
      a.equal(missingBody.code, 'snapshot-unavailable')

      const owner = await host.register('trim-a-owner', a)
      const member = await host.register('trim-a-member', a)
      await configureGroupAdministrators(host.url, host.managementToken, [owner.userId])
      const team = await host.ok('team-groups-server', { action: 'create', name: 'Trimmed A Team' }, owner.accessToken, a)
      await host.ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken, a)

      const projectId = randomUUID()
      await host.ok('project-management-server', {
        action: 'project.create',
        projectId,
        teamId: team.id,
        operationId: 'trim-a-project',
        definition: {
          name: 'Trimmed A Project',
          description: '',
          businessOwnerId: owner.userId,
          visibility: 'team',
          repository: {
            repositoryId: 'primary',
            remoteUrl: 'https://github.com/Example-Org/Sample-Project.git',
            identity: 'github.com/Example-Org/Sample-Project',
          },
          resources: [],
        },
      }, owner.accessToken, a)

      const streamId = 'trim-a-stream'
      await host.ok('data-platform-server', {
        scope: { kind: 'personal-session', sessionSpaceId: 'trim-a-space' },
        bindingId: 'trim-a-binding',
        scopeRevision: 1,
        action: 'shared-session.source.register',
        operationId: 'trim-a-register',
        streamId,
        title: 'Trimmed A session',
        identity: { adapterId: 'chrys', instanceId: 'dev-a', nativeSessionId: 'trim-a-native', workspaceId: 'ws-a' },
      }, owner.accessToken, a)
      const indexed = await host.ok('session-management-server', {
        action: 'shared-session.index.upsert',
        operationId: 'trim-a-upsert',
        streamId,
        adapterId: 'chrys',
        title: 'Trimmed A session',
        text: sessionText([
          { turnId: 'ta-1', turnNumber: 1, role: 'user', content: 'Verify trimmed A project session flow', createdAt: '2026-12-20T12:00:00.000Z' },
          { turnId: 'ta-2', turnNumber: 2, role: 'assistant', content: 'Trimmed A session index ready for linking', createdAt: '2026-12-20T12:01:00.000Z' },
        ]),
        projectAttribution: { projectId, attributionSource: 'repo-path' },
      }, owner.accessToken, a)
      const sessionId = String(indexed.projectSessionId)

      const queried = await host.ok('session-management-server', { action: 'project-session.query', projectId }, member.accessToken, a)
      a.equal(queried.sessions.length, 1)
      a.equal(queried.sessions[0].sessionId, sessionId)

      const taskId = randomUUID()
      await host.ok('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId },
        operationId: 'trim-a-task-create',
        input: { title: 'Trimmed A Task', goal: 'Link session without data-access-server', completionCriteria: 'Linked cleanly', ownerId: owner.userId },
      }, owner.accessToken, a)
      const view = await host.ok('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.view.get',
        scope: { projectId, taskId },
      }, owner.accessToken, a)
      const nodeId = view.nodes[0].nodeId
      const roundId = view.nodes[0].round.roundId

      const linkScope = { projectId, taskId, nodeId, linkId: 'trim-a-link-1' }
      const linked = await witness.run(() => host.ok('team-collaboration-server', {
        action: 'task.session.link',
        scope: linkScope,
        roundId,
        sessionId,
        operationId: 'trim-a-link-op',
      }, member.accessToken, a))
      a.equal(linked.projectSessionId, sessionId)

      const listed = await host.ok('team-collaboration-server', {
        action: 'task.session.list',
        scope: { projectId, taskId, nodeId },
        after: '',
      }, member.accessToken, a)
      a.equal(listed.sessions.length, 1)
      a.equal(listed.sessions[0].projectSessionId, sessionId)

      const refs = await host.ok('session-management-server', {
        action: 'project-session.references.get',
        projectId,
        sessionId,
      }, owner.accessToken, a)
      a.equal(refs.revocable, false)
      a.equal(refs.references.length, 1)
    })
  })
})

flowTest('S6 Trimmed B: data-platform-server and data-access-server serve capture ingest, scan, queries, and blueprint-less degradation without team-collaboration or blueprint', { category: 'business', timeout: 120000 }, async flow => {
  const records: TelemetryRecord[] = []
  const witness = bindObservedOperation(flow, () => records, {
    name: 'service.http.request',
    componentId: 'teams-business-host',
    terminal: 'ok',
    checkpoints: {
      served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
    },
  })

  const envKeys = [
    'ICODE_DATA_ACCESS_DP_SERVER_URL',
    'ICODE_DATA_ACCESS_DP_CALL_TOKEN',
    'ICODE_BUSINESS_CALL_TOKEN',
    'ICODE_BUSINESS_PORT',
    'ICODE_DATA_ACCESS_SYNC_INTERVAL_MS',
    'ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS',
    'ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS',
  ]
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))

  try {
    for (const key of envKeys) delete process.env[key]
    await withIsolatedHost('trim-b', [
      'account-access-server',
      'team-groups-server',
      'project-management-server',
      'data-platform-server',
      'session-management-server',
      'data-access-server',
    ], {
      objectStorageComponents: ['account-access-server', 'data-platform-server'],
      recordTelemetry: record => records.push(record),
      beforeApply: (hostUrl, componentId, callToken) => {
        if (componentId === 'data-access-server') {
          process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = `${hostUrl}/components/data-platform-server/call`
          process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = callToken
          process.env.ICODE_BUSINESS_CALL_TOKEN = callToken
          process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '50'
          process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
          process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
        }
      },
    }, async host => {
      await witness.checkpoint('served', async (a: Assertions) => {
        const owner = await host.register('trim-b-owner', a)
        await configureGroupAdministrators(host.url, host.managementToken, [owner.userId])
        const team = await host.ok('team-groups-server', { action: 'create', name: 'Trimmed B Team' }, owner.accessToken, a)
        const projectId = randomUUID()
        await host.ok('project-management-server', {
          action: 'project.create',
          projectId,
          teamId: team.id,
          operationId: 'trim-b-project',
          definition: {
            name: 'Trimmed B Project',
            description: '',
            businessOwnerId: owner.userId,
            visibility: 'team',
            repository: {
              repositoryId: 'primary',
              remoteUrl: 'https://github.com/Example-Org/Sample-Project.git',
              identity: 'github.com/Example-Org/Sample-Project',
            },
            resources: [],
          },
        }, owner.accessToken, a)

        const content = {
          state: {
            messages: [
              { role: 'user', contents: [{ type: 'text', text: 'Trimmed B capture ingest prompt' }] },
              { role: 'assistant', contents: [{ type: 'text', text: 'Trimmed B capture ingest response' }] },
            ],
          },
        }
        const payloadBytes = Buffer.from(JSON.stringify(content), 'utf8')
        const digest = createHash('sha256').update(payloadBytes).digest('hex')
        const begun = await host.ok('data-platform-server', {
          action: 'object.begin',
          objects: [{ sha256: digest, sizeBytes: payloadBytes.length, channel: 'session' }],
        }, owner.accessToken, a)
        const item = begun.items[0]
        a.equal(item.status, 'ticket')
        const uploaded = await fetch(item.ticket.url, {
          method: item.ticket.method,
          headers: item.ticket.headers,
          body: payloadBytes,
        })
        a.equal(item.ticket.successStatuses.includes(uploaded.status), true)
        await uploaded.body?.cancel()

        const verified = await host.ok('data-platform-server', {
          action: 'object.verify',
          items: [{ sha256: digest, uploadId: item.uploadId }],
        }, owner.accessToken, a)
        a.equal(verified.items[0].status, 'verified')

        await host.ok('data-platform-server', {
          action: 'session.put',
          schema: 'session/1.0',
          sessionId: 'trim-b-capture-001',
          generation: 0,
          sequence: 1,
          contentHash: digest,
          snapshot: { sha256: digest, size: payloadBytes.length },
          turns: [],
          meta: { schemaVersion: 1, createdAt: '2026-12-20T09:00:00Z', repositoryIdentities: [] },
        }, owner.accessToken, a)

        a.equal((await host.call('data-platform-server', { action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 50 }, owner.accessToken)).status, 403)
        const scanned = await host.peerCall('data-platform-server', { action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 50 })
        a.equal(scanned.status, 200)
        a.ok(scanned.body.changes.some((row: any) => row.external_session_id === 'trim-b-capture-001'))

        const projected = await waitFor(
          async () => {
            const res = await host.call('data-access-server', { action: 'items.query', product: 'agent-session' }, owner.accessToken)
            return res.status === 200 && Array.isArray(res.body.items) ? res.body : null
          },
          body => Boolean(body && body.items.length === 1),
          'data-access projection synced from data-platform-server',
        )
        a.equal(projected.items[0].user_id, owner.userId)
        a.equal(projected.items[0].session_id, 'sess_dp_trim-b-capture-001')

        const productList = await witness.run(() => host.ok('data-access-server', { action: 'products.list' }, owner.accessToken, a))
        a.equal(productList.products.length, 1)
        a.equal(productList.products[0].id, 'agent-session')
        a.deepEqual(productList.products[0].stats, { records: 1, objects: 1 })

        const objectRead = await host.ok('data-access-server', {
          action: 'objects.get',
          object_id: projected.items[0].object.ref,
        }, owner.accessToken, a)
        a.equal(objectRead.sha256, digest)
        a.equal(objectRead.bytes, payloadBytes.length)
        a.deepEqual(objectRead.content, content)

        const snapshotRes = await fetch(`${host.url}/components/data-access-server/snapshot`, {
          headers: { authorization: `Bearer ${host.managementToken}` },
        })
        a.equal(snapshotRes.status, 200)
        const snapshotBody = await snapshotRes.json() as { sync?: { last_error?: string }; projection?: { records?: number } }
        a.equal(snapshotBody.sync?.last_error, undefined)
        a.equal(snapshotBody.projection?.records, 1)

        const streamId = 'trim-b-project-stream'
        await host.ok('data-platform-server', {
          scope: { kind: 'personal-session', sessionSpaceId: 'trim-b-space' },
          bindingId: 'trim-b-binding',
          scopeRevision: 1,
          action: 'shared-session.source.register',
          operationId: 'trim-b-register',
          streamId,
          title: 'Blueprint-less project session',
          identity: { adapterId: 'chrys', instanceId: 'dev-b', nativeSessionId: 'trim-b-proj-native', workspaceId: 'ws-b' },
        }, owner.accessToken, a)
        const indexed = await host.ok('session-management-server', {
          action: 'shared-session.index.upsert',
          operationId: 'trim-b-upsert',
          streamId,
          adapterId: 'chrys',
          title: 'Blueprint-less project session',
          text: sessionText([
            { turnId: 'tb-1', turnNumber: 1, role: 'user', content: 'Test blueprint-less domain stats degradation', createdAt: '2026-12-20T13:00:00.000Z' },
            { turnId: 'tb-2', turnNumber: 2, role: 'assistant', content: 'Verified clean behavior without blueprint plugin', createdAt: '2026-12-20T13:01:00.000Z' },
          ]),
          projectAttribution: { projectId, attributionSource: 'project-fallback' },
        }, owner.accessToken, a)
        const projectSessionId = String(indexed.projectSessionId)

        const stats = await host.ok('session-management-server', {
          action: 'project-session.domain.stats',
          projectId,
        }, owner.accessToken, a)
        a.equal(stats.contractVersion, 1)
        a.equal(stats.projectId, projectId)
        a.equal(typeof stats.totalByDomain, 'object')
        a.equal(typeof stats.recent7dByDomain, 'object')

        const setNonNullWithoutBlueprint = await host.call('session-management-server', {
          action: 'project-session.domain.set',
          operationId: 'trim-b-domain-set-non-null',
          projectId,
          sessionId: projectSessionId,
          domainKey: 'area-data-platform',
        }, owner.accessToken)
        a.equal(setNonNullWithoutBlueprint.status, 404)
        a.match(String(setNonNullWithoutBlueprint.body.error ?? setNonNullWithoutBlueprint.body.message ?? ''), /blueprint/i)

        const clearWithoutBlueprint = await host.ok('session-management-server', {
          action: 'project-session.domain.set',
          operationId: 'trim-b-domain-set-null',
          projectId,
          sessionId: projectSessionId,
          domainKey: null,
        }, owner.accessToken, a)
        a.equal(clearWithoutBlueprint.domainKey, null)
        a.equal(clearWithoutBlueprint.attributionSource, 'project-fallback')
      })
    })
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

flowTest('S6 Trimmed C: team-collaboration-server starts without data-platform-server, lists empty sessions, and returns 503 on session-link and fork calls', { category: 'business', timeout: 120000 }, async flow => {
  const records: TelemetryRecord[] = []
  const witness = bindObservedOperation(flow, () => records, {
    name: 'collab.task.task.create',
    componentId: 'team-collaboration-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'team-collaboration-server' },
      { name: 'service.business.call', componentId: 'team-collaboration-server' },
    ],
    checkpoints: {
      created: { event: 'operation.completed', attributes: { name: 'collab.task.task.create' } },
    },
  })

  await withIsolatedHost('trim-c', [
    'account-access-server',
    'team-groups-server',
    'project-management-server',
    'collaboration-workflow-server',
    'team-collaboration-server',
  ], {
    objectStorageComponents: ['account-access-server', 'team-collaboration-server'],
    recordTelemetry: record => records.push(record),
  }, async host => {
    await witness.checkpoint('created', async (a: Assertions) => {
      const health = await fetch(`${host.url}/health`)
      a.equal(health.status, 200)
      await health.body?.cancel()

      const owner = await host.register('trim-c-owner', a)
      await configureGroupAdministrators(host.url, host.managementToken, [owner.userId])
      const team = await host.ok('team-groups-server', { action: 'create', name: 'Trimmed C Team' }, owner.accessToken, a)
      const projectId = randomUUID()
      await host.ok('project-management-server', {
        action: 'project.create',
        projectId,
        teamId: team.id,
        operationId: 'trim-c-project',
        definition: {
          name: 'Trimmed C Project',
          description: '',
          businessOwnerId: owner.userId,
          visibility: 'team',
          repository: {
            repositoryId: 'primary',
            remoteUrl: 'https://github.com/Example-Org/Sample-Project.git',
            identity: 'github.com/Example-Org/Sample-Project',
          },
          resources: [],
        },
      }, owner.accessToken, a)

      const taskId = randomUUID()
      const created = await witness.run(() => host.ok('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId },
        operationId: 'trim-c-task-create',
        input: {
          title: 'Trimmed C standalone task',
          goal: 'Operate cleanly without data-platform-server',
          completionCriteria: 'Returns empty session list and 503 for session mutations',
          ownerId: owner.userId,
        },
      }, owner.accessToken, a))
      a.equal(created.state, 'committed')

      const view = await host.ok('team-collaboration-server', {
        contractVersion: 1,
        action: 'task.view.get',
        scope: { projectId, taskId },
      }, owner.accessToken, a)
      const nodeId = view.nodes[0].nodeId
      const roundId = view.nodes[0].round.roundId

      const emptyTaskList = await host.ok('team-collaboration-server', {
        action: 'task.session.list',
        scope: { projectId, taskId },
        after: '',
      }, owner.accessToken, a)
      a.deepEqual(emptyTaskList, { sessions: [], hasMore: false, nextCursor: null })

      const emptyNodeList = await host.ok('team-collaboration-server', {
        action: 'task.session.list',
        scope: { projectId, taskId, nodeId },
        after: '',
      }, owner.accessToken, a)
      a.deepEqual(emptyNodeList, { sessions: [], hasMore: false, nextCursor: null })

      const workContext = await host.ok('team-collaboration-server', {
        action: 'project.work.context',
        projectId,
        selection: { stage: 'content', inputs: [], sourceIds: [] },
      }, owner.accessToken, a)
      a.match(String(workContext.context.details), /Trimmed C standalone task/)

      const linkRes = await host.call('team-collaboration-server', {
        action: 'task.session.link',
        scope: { projectId, taskId, nodeId, linkId: 'trim-c-link-1' },
        roundId,
        sessionId: 'session-00000000000000000000000000000000',
        operationId: 'trim-c-link-op',
      }, owner.accessToken)
      a.equal(linkRes.status, 503)

      const unlinkRes = await host.call('team-collaboration-server', {
        action: 'task.session.unlink',
        scope: { projectId, taskId, nodeId, linkId: 'trim-c-link-1' },
        operationId: 'trim-c-unlink-op',
      }, owner.accessToken)
      a.equal(unlinkRes.status, 503)

      const getRes = await host.call('team-collaboration-server', {
        action: 'task.session.get',
        scope: { projectId, taskId, nodeId, linkId: 'trim-c-link-1' },
      }, owner.accessToken)
      a.equal(getRes.status, 503)

      const autoLinkRes = await host.call('team-collaboration-server', {
        action: 'task.session.auto-link',
        scope: { projectId, taskId, nodeId },
        adapterId: 'chrys',
        nativeSessionId: 'trim-c-native-1',
        trigger: 'cli-write',
      }, owner.accessToken)
      a.equal(autoLinkRes.status, 503)

      const batchLinkRes = await host.call('team-collaboration-server', {
        action: 'task.session.batch-link',
        projectId,
        links: [{ taskId, nodeId, sessionId: 'session-00000000000000000000000000000000' }],
      }, owner.accessToken)
      a.equal(batchLinkRes.status, 503)

      const forkBindRes = await host.call('team-collaboration-server', {
        action: 'task.session.fork.bind',
        projectId,
        requestId: 'trim-c-fork-1',
        request: {
          projectId,
          requestId: 'trim-c-fork-1',
          sessionId: 'session-00000000000000000000000000000000',
          targetScope: { projectId, taskId, nodeId, linkId: 'trim-c-fork-link' },
          mode: 'qa',
        },
      }, owner.accessToken)
      a.equal(forkBindRes.status, 503)

      const forkGetRes = await host.call('team-collaboration-server', {
        action: 'task.session.fork.binding.get',
        projectId,
        requestId: 'trim-c-fork-1',
      }, owner.accessToken)
      a.equal(forkGetRes.status, 503)
    })
  })
})

flowTest('S6 Trimmed D: code-attribution-server starts without data-platform-server or objectStorage binding and serves commit evidence', { category: 'business', timeout: 120000 }, async flow => {
  const records: TelemetryRecord[] = []
  const witness = bindObservedOperation(flow, () => records, {
    name: 'code-attribution.server.adoption.put',
    componentId: 'code-attribution-server',
    terminal: 'ok',
    parentOperations: [
      { name: 'service.http.request', componentId: 'teams-business-host' },
      { name: 'business.request', componentId: 'code-attribution-server' },
      { name: 'service.business.call', componentId: 'code-attribution-server' },
    ],
    checkpoints: {
      stored: { event: 'operation.completed', attributes: { name: 'code-attribution.server.adoption.put' } },
    },
  })

  await withIsolatedHost('trim-d', [
    'account-access-server',
    'code-attribution-server',
  ], {
    objectStorageComponents: ['account-access-server'],
    recordTelemetry: record => records.push(record),
  }, async host => {
    await witness.checkpoint('stored', async (a: Assertions) => {
      const owner = await host.register('trim-d-owner', a)
      const status = await host.ok('code-attribution-server', { action: 'status' }, owner.accessToken, a)
      a.equal(status.outcome, 'ok')
      a.equal(status.componentId, 'code-attribution-server')
      a.equal(status.bodyTransport, 'database')
      a.equal(status.l1, 'ready')

      const repoIdentity = createHash('sha256').update('trim-d-repo').digest('hex')
      const commitSha = 'a'.repeat(40)
      const treeSha = 'b'.repeat(40)
      const repoPut = await host.ok('code-attribution-server', {
        action: 'repository.put',
        schema: 'repository/1.0',
        repositoryIdentity: repoIdentity,
        remote: { host: 'codehub.example.test', path: 'Org/Repo', urlKind: 'https' },
        remoteDigest: createHash('sha256').update('codehub.example.test/Org/Repo').digest('hex'),
        observedAt: '2026-10-19T08:00:00Z',
      }, owner.accessToken, a)
      a.equal(repoPut.outcome, 'stored')

      const adoptionPut = await witness.run(() => host.ok('code-attribution-server', {
        action: 'adoption.put',
        schema: 'adoption-evidence/1.0',
        repositoryIdentity: repoIdentity,
        commit: { sha: commitSha, treeSha },
        observedAt: '2026-10-19T08:05:00Z',
        digest: createHash('sha256').update(`trim-d:${commitSha}`).digest('hex'),
        items: [{
          path: 'src/trim-d.ts',
          sessionId: 'trim-d-session-1',
          turnId: 'turn-1',
          operation: 'create',
          match: 'file_exact',
          evidenceQuality: 'exact',
          adoptedLines: 6,
          diffAddedLines: 6,
          adoptedRanges: [[1, 6]],
          contentHash: createHash('sha256').update('trim-d-content').digest('hex'),
          stagedBlobSha: 'c'.repeat(40),
        }],
        totals: { matchedFiles: 1, adoptedLines: 6, unmatchedStagedFiles: 0 },
      }, owner.accessToken, a))
      a.equal(adoptionPut.outcome, 'stored')
      a.equal(adoptionPut.adoptedLines, 6)

      const adoptions = await host.ok('code-attribution-server', {
        action: 'adoptions.list',
        repositoryIdentity: repoIdentity,
        commitSha,
      }, owner.accessToken, a)
      a.equal(adoptions.items.length, 1)
      a.equal(adoptions.items[0].path, 'src/trim-d.ts')
    })
  })
})

interface ManifestDependencyEntry {
  componentId: string
  optional?: boolean
  host?: string
  actions?: string[]
}

interface PluginManifestFile {
  id: string
  client?: {
    id: string
    dependencies?: ManifestDependencyEntry[]
    peerActions?: string[]
    dispatchActions?: string[]
  }
  service?: {
    componentId: string
    dependencies?: ManifestDependencyEntry[]
    peerActions?: string[]
    objectStorage?: unknown
    database?: { schema?: string }
  }
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await listFilesRecursive(full))
    else files.push(full)
  }
  return files
}

function findCyclesFrom(graph: ReadonlyMap<string, readonly string[]>, roots: readonly string[]): string[][] {
  const cycles: string[][] = []
  const state = new Map<string, 1 | 2>()
  const stack: string[] = []
  const visit = (node: string) => {
    state.set(node, 1)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next)
      if (nextState === 1) {
        const start = stack.indexOf(next)
        cycles.push([...stack.slice(start), next])
      } else if (!nextState) {
        visit(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }
  for (const root of roots) {
    if (!state.get(root)) visit(root)
  }
  return cycles
}

caseTest('S6 audit: manifest dependency boundaries, acyclicity, and foundation caller-gate inventory for data-platform', {
  category: 'harness',
  reason: 'Audits authored manifest.json cross-business dependency boundaries and records the exact inventory of foundation hard-coded data-platform caller gates prior to plugin decomposition.',
}, async () => {
  const repoRoot = resolve(import.meta.dirname, '../../../..')
  const manifests = new Map<string, PluginManifestFile>()
  for (const layer of ['domain', 'foundation'] as const) {
    const layerDir = resolve(repoRoot, 'business', layer)
    const entries = await readdir(layerDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const manifestPath = join(layerDir, entry.name, 'manifest.json')
      try {
        const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as PluginManifestFile
        manifests.set(entry.name, parsed)
      } catch {
        continue
      }
    }
  }

  const dp = manifests.get('data-platform')
  const sm = manifests.get('session-management')
  const ca = manifests.get('code-attribution')
  const da = manifests.get('data-access')
  const tc = manifests.get('team-collaboration')
  checkpoint.ok(dp, 'data-platform manifest.json must exist')
  checkpoint.ok(sm, 'session-management manifest.json must exist')
  checkpoint.ok(ca, 'code-attribution manifest.json must exist')
  checkpoint.ok(da, 'data-access manifest.json must exist')
  checkpoint.ok(tc, 'team-collaboration manifest.json must exist')

  const tcClientDp = (tc!.client?.dependencies ?? []).filter(dep => dep.componentId.startsWith('data-platform'))
  checkpoint.equal(tcClientDp.length, 1)
  checkpoint.equal(tcClientDp[0]!.componentId, 'data-platform')
  checkpoint.equal(tcClientDp[0]!.optional, true)
  checkpoint.deepEqual(tcClientDp[0]!.actions, ['shared-session.capture', 'shared-session.drain', 'shared-session.queue.status'])

  const tcClientSm = (tc!.client?.dependencies ?? []).filter(dep => dep.componentId.startsWith('session-management'))
  checkpoint.equal(tcClientSm.length, 1)
  checkpoint.equal(tcClientSm[0]!.componentId, 'session-management')
  checkpoint.equal(tcClientSm[0]!.optional, true)

  const tcServiceDp = (tc!.service?.dependencies ?? []).filter(dep => dep.componentId.startsWith('data-platform'))
  checkpoint.equal(tcServiceDp.length, 0)
  const tcServiceSm = (tc!.service?.dependencies ?? []).filter(dep => dep.componentId.startsWith('session-management'))
  checkpoint.equal(tcServiceSm.length, 1)
  checkpoint.equal(tcServiceSm[0]!.componentId, 'session-management-server')
  checkpoint.equal(tcServiceSm[0]!.optional, true)

  const dpAllDeps = [...(dp!.client?.dependencies ?? []), ...(dp!.service?.dependencies ?? [])]
  checkpoint.equal(
    dpAllDeps.some(dep => dep.componentId.startsWith('team-collaboration') || dep.componentId.startsWith('data-access') || dep.componentId.startsWith('code-attribution')),
    false,
    'data-platform must have zero manifest dependencies on code-attribution, team-collaboration, or data-access',
  )
  checkpoint.equal((dp!.service?.dependencies ?? []).some(dep => dep.componentId.startsWith('session-management')), false)
  const dpClientSm = (dp!.client?.dependencies ?? []).find(dep => dep.componentId === 'session-management-server')
  checkpoint.equal(dpClientSm?.optional, true)
  checkpoint.equal((dp!.client?.peerActions ?? []).includes('collection.context.get'), true)
  checkpoint.equal((dp!.service?.peerActions ?? []).includes('sessions.metadata.lookup'), true)
  checkpoint.equal((dp!.client?.dispatchActions ?? []).includes('data-platform.git-commit'), false)

  const smServiceDp = (sm!.service?.dependencies ?? []).find(dep => dep.componentId === 'data-platform-server')
  checkpoint.deepEqual([...(smServiceDp?.actions ?? [])].sort(), [
    'archive.snapshot.get',
    'archive.source.get',
    'archive.text-version.resolve',
    'archive.text.publish',
    'archive.text.read',
    'archive.transfer.grant',
  ])
  const smClientDp = (sm!.client?.dependencies ?? []).find(dep => dep.componentId === 'data-platform')
  checkpoint.equal(smClientDp?.optional, true)
  checkpoint.equal(sm!.service?.database?.schema, 'session_management')

  const caAllDeps = [...(ca!.client?.dependencies ?? []), ...(ca!.service?.dependencies ?? [])]
  checkpoint.equal(
    caAllDeps.some(dep => dep.componentId.startsWith('team-collaboration') || dep.componentId.startsWith('data-access')),
    false,
    'code-attribution must have zero manifest dependencies on team-collaboration or data-access',
  )
  const caClientDp = (ca!.client?.dependencies ?? []).find(dep => dep.componentId === 'data-platform')
  checkpoint.equal(caClientDp?.optional, true)
  checkpoint.deepEqual(caClientDp?.actions, ['collection.context.get'])
  const caServiceDp = (ca!.service?.dependencies ?? []).find(dep => dep.componentId === 'data-platform-server')
  checkpoint.equal(caServiceDp?.optional, true)
  checkpoint.deepEqual(caServiceDp?.actions, ['sessions.metadata.lookup'])
  checkpoint.equal(ca!.service?.objectStorage, undefined)
  checkpoint.equal(ca!.service?.database?.schema, 'code_attribution')
  checkpoint.equal((ca!.client?.dispatchActions ?? []).includes('code-attribution.git-commit'), true)

  const dpBlueprintDeps = dpAllDeps.filter(dep => dep.componentId.startsWith('project-blueprint'))
  checkpoint.ok(dpBlueprintDeps.length > 0)
  checkpoint.equal(dpBlueprintDeps.every(dep => dep.optional === true), true)
  const smBlueprintDeps = [...(sm!.client?.dependencies ?? []), ...(sm!.service?.dependencies ?? [])].filter(dep => dep.componentId.startsWith('project-blueprint'))
  checkpoint.ok(smBlueprintDeps.length > 0)
  checkpoint.equal(smBlueprintDeps.every(dep => dep.optional === true), true)

  const daAllDeps = [...(da!.client?.dependencies ?? []), ...(da!.service?.dependencies ?? [])]
  checkpoint.equal(
    daAllDeps.some(dep => dep.componentId.startsWith('team-collaboration') || dep.componentId.startsWith('data-platform') || dep.componentId.startsWith('code-attribution') || dep.componentId.startsWith('session-management')),
    false,
    'data-access must have zero manifest dependencies on team-collaboration, data-platform, session-management, or code-attribution',
  )

  const graph = new Map<string, string[]>()
  for (const manifest of manifests.values()) {
    if (manifest.client?.id) {
      graph.set(manifest.client.id, (manifest.client.dependencies ?? []).map(dep => dep.componentId))
    }
    if (manifest.service?.componentId) {
      graph.set(manifest.service.componentId, (manifest.service.dependencies ?? []).map(dep => dep.componentId))
    }
  }
  const cycles = findCyclesFrom(graph, [
    'data-platform',
    'data-platform-server',
    'session-management',
    'session-management-server',
    'code-attribution',
    'code-attribution-server',
    'data-access',
    'data-access-server',
    'team-collaboration',
    'team-collaboration-server',
  ])
  checkpoint.deepEqual(cycles, [], 'manifest dependency graph across data-platform, session-management, code-attribution, data-access, and team-collaboration must be acyclic')

  const foundationHits = new Map<string, string[]>()
  for (const foundationPlugin of ['agent-management', 'agent-execution'] as const) {
    const srcRoot = resolve(repoRoot, 'business/foundation', foundationPlugin, 'src')
    const files = (await listFilesRecursive(srcRoot)).filter(file => /\.[cm]?tsx?$/.test(file)).sort()
    for (const file of files) {
      const content = await readFile(file, 'utf8')
      const matches = content
        .split('\n')
        .map(line => line.trim())
        .filter(line => /['"`](?:data-platform|session-management)(?:-server)?['"`]|\b(?:data-platform|session-management)\b/.test(line))
      if (matches.length > 0) {
        foundationHits.set(relative(repoRoot, file).replaceAll('\\', '/'), matches)
      }
    }
  }

  checkpoint.deepEqual([...foundationHits.keys()].sort(), [
    'business/foundation/agent-execution/src/client/context-coordinator.ts',
    'business/foundation/agent-execution/src/client/context-package.ts',
    'business/foundation/agent-execution/src/client/index.ts',
    'business/foundation/agent-execution/src/client/preparation-prompt.ts',
    'business/foundation/agent-execution/src/client/session-import-baseline.ts',
    'business/foundation/agent-execution/src/client/session-import.ts',
    'business/foundation/agent-management/src/client/index.ts',
  ])

  const agentMgmtIndex = foundationHits.get('business/foundation/agent-management/src/client/index.ts') ?? []
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("['data-platform', 'session-management']") && line.includes('Session snapshot codec')), true)
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("caller?.componentId !== 'data-platform'") && line.includes('Session capture')), true)
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("['data-platform', 'session-management']") && line.includes('Session export')), true)
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("caller?.componentId !== 'session-management'") && line.includes('Native baseline')), true)
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("['team-collaboration', 'session-management']") && line.includes('Native import')), true)
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("['team-collaboration', 'session-management']") && line.includes('Returning to a terminal')), true)
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("caller.componentId === 'session-management' && request.action !== 'work.native.list'")), true)
  checkpoint.equal(agentMgmtIndex.some(line => line.includes("caller.componentId === 'session-management'")), true)

  const agentExecIndex = foundationHits.get('business/foundation/agent-execution/src/client/index.ts') ?? []
  checkpoint.equal(agentExecIndex.some(line => line.includes("request.businessComponentId !== 'session-management'")), true)
  const agentExecBaseline = foundationHits.get('business/foundation/agent-execution/src/client/session-import-baseline.ts') ?? []
  checkpoint.equal(agentExecBaseline.some(line => line.includes("businessComponentId !== 'session-management'")), true)
  const agentExecImport = foundationHits.get('business/foundation/agent-execution/src/client/session-import.ts') ?? []
  checkpoint.equal(agentExecImport.some(line => line.includes("['team-collaboration', 'session-management']")), true)
  const agentExecCoordinator = foundationHits.get('business/foundation/agent-execution/src/client/context-coordinator.ts') ?? []
  checkpoint.equal(agentExecCoordinator.some(line => line.includes("businessComponentId === 'session-management' ? 'data-platform-server' : 'team-collaboration-server'")), true)

  const accountAccessIndex = await readFile(resolve(repoRoot, 'business/foundation/account-access/src/client/index.ts'), 'utf8')
  checkpoint.equal(accountAccessIndex.includes("'data-platform'"), true)
  checkpoint.equal(accountAccessIndex.includes("'session-management'"), true)
  const teamGroupsService = await readFile(resolve(repoRoot, 'business/foundation/team-groups/src/service/index.ts'), 'utf8')
  checkpoint.equal(teamGroupsService.includes("caller?.componentId !== 'data-access-server'"), true)
})
