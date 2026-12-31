// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sessionText } from '../../support/data-platform/shared-session-fixture.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { Pool } from 'pg'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { contentUploadReferenceHeader } from '../../../../framework/shared/plugin-contracts/content-stream.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packSessionManagementServer } from '../../../domain/session-management/src/service/pack.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { SessionObjectRef, SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import { ContextPackages } from '../../../foundation/agent-execution/src/client/context-package.js'
import { ChrysNativeSessions } from '../../../domain/agent-adapter-icode/src/client/native-sessions.js'
import { taskKernelCliCommand } from '../../../domain/team-collaboration/src/client/task-kernel-cli.js'
import { taskSessionAction } from '../../../domain/team-collaboration/src/client/task-session.js'
import { executeTaskExtensionCli } from '../../../domain/team-collaboration/src/client/task-extension-cli.js'
import type { ContextPackageManifest, ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'

flowTest('project sessions preserve fixed snapshots while task context, materials and trial inputs remain independently authorized', { category: 'business', timeout: 120000 }, async flow => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'task-session-host-')), databaseName = `sessions_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 }), records: TelemetryRecord[] = []
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined, created = false
  let realNative: ChrysNativeSessions | undefined
  const witness = bindObservedOperation(flow, () => records, { name: 'collab.task.task.session.link', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: [{ name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'business.request', componentId: 'team-collaboration-server' }, { name: 'service.business.call', componentId: 'team-collaboration-server' }], checkpoints: { published: { event: 'operation.completed', attributes: { name: 'collab.task.task.session.link' } } } })
  try {
    await witness.checkpoint('published', async (a: Assertions) => {
      await admin.query(`CREATE DATABASE "${databaseName}"`); created = true
      const pgUrl = new URL(testPgOptions().url); pgUrl.pathname = `/${databaseName}`
      const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
      app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: { url: pgUrl.href, maxConnections: 8 }, recordTelemetry: record => records.push(record),
        objectStorage: { schemaVersion: 1, stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'task-session-test/' } }, bindings: {
          'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
          'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
          'data-platform-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 256 * 1024 * 1024, maxAccessTtlSeconds: 300 },
        } },
      })
      const call = async (componentId: string, input: unknown, token?: string) => {
        const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
        const response = await fetch(`${app!.url}/business/${componentId}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
        return { status: response.status, body: await response.json() as any }
      }
      const ok = async (component: string, input: unknown, token?: string) => { const r = await call(component, input, token); a.equal(r.status, 200, JSON.stringify(r.body)); return r.body }
      for (const [componentId, pack] of [
        ['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService], ['project-management-server', packProjectManagementService],
        ['data-platform-server', packDataPlatformServer], ['session-management-server', packSessionManagementServer], ['collaboration-workflow-server', packCollaborationWorkflowService], ['team-collaboration-server', packTeamCollaborationService],
      ] as const) {
        const version = componentId === 'account-access-server' ? '4.0.15' : componentId === 'team-groups-server' ? '2.0.4' : '1.2.0'
        const file = join(root, `${componentId}.json`); await pack(version, file)
        const bytes = await readFile(file), artifact = JSON.parse(bytes.toString())
        const release = { componentId, version, dependencies: artifact.dependencies, hostApi: artifact.hostApi, publisher: 'test', type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
        const response: Response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        a.equal(response.status, 200, `${componentId}: ${await response.text()}`)
      }
      const register = (username: string) => ok('account-access-server', { action: 'register', username, password: `${username}-password` })
      const owner = await register('session-owner'), member = await register('session-member'), viewer = await register('session-viewer')
      await configureGroupAdministrators(app.url, 'management', [owner.userId])
      const team = await ok('team-groups-server', { action: 'create', name: 'Shared sessions' }, owner.accessToken)
      await ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)
      const projectId = randomUUID(), taskId = randomUUID()
      await ok('project-management-server', { action: 'project.create', projectId, teamId: team.id, operationId: 'project', definition: { name: 'Sharing', description: '', businessOwnerId: owner.userId, visibility: 'public', repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/Example-Org/Sample-Project.git', identity: 'github.com/Example-Org/Sample-Project' }, resources: [] } }, owner.accessToken)
      const task = (input: unknown, token = owner.accessToken) => ok('team-collaboration-server', input, token)
      await task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId }, operationId: 'create', input: { title: 'Share exact context', goal: 'Use fixed versions', completionCriteria: 'Access checked', ownerId: owner.userId } })
      const view = await task({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId } })
      const nodeId = view.nodes[0].nodeId, scope = { projectId, taskId, nodeId, linkId: randomUUID() }
      const projectSessionContext = { scope: { kind: 'personal-session' as const, sessionSpaceId: 'project-independent-space' }, bindingId: 'project-independent-session', scopeRevision: 1 }
      await ok('data-platform-server', { ...projectSessionContext, action: 'shared-session.source.register', operationId: 'project-session-source', streamId: 'project-independent-stream', identity: { adapterId: 'agent-adapter-icode', instanceId: 'project-device', nativeSessionId: 'project-native', workspaceId: 'project-workspace' } }, owner.accessToken)
      await ok('data-platform-server', { ...projectSessionContext, action: 'shared-session.bind', operationId: 'project-session-bind', streamId: 'project-independent-stream', selection: 'entire-session', expectedScopeRevision: 0 }, owner.accessToken)
      const projectContribution = String((await ok('session-management-server', { action: 'project-session.claim', projectId, streamId: 'project-independent-stream' }, owner.accessToken)).sessionId)
      const projectSessionBefore = await ok('session-management-server', { action: 'project-session.get', projectId, sessionId: projectContribution }, member.accessToken)
      a.equal((await call('session-management-server', { action: 'project-session.get', projectId, sessionId: projectContribution }, viewer.accessToken)).status, 403)
      const associationTasks: any[] = []
      for (const suffix of ['a', 'b']) {
        const associatedTaskId = randomUUID()
        await task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: associatedTaskId }, operationId: `association-task-${suffix}`, input: { title: `Association ${suffix}`, goal: 'Independent task association', completionCriteria: 'No session mutation', ownerId: owner.userId } })
        associationTasks.push(await task({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: associatedTaskId } }))
      }
      const associationScope = (index: number, linkId: string) => ({ projectId, taskId: associationTasks[index].task.taskId, nodeId: associationTasks[index].nodes[0].nodeId, linkId })
      const linkRequest = { action: 'task.session.link', scope: associationScope(0, 'project-association-a'), roundId: associationTasks[0].nodes[0].round.roundId, sessionId: projectContribution, operationId: 'project-link-a' }
      const cliLink = async () => { const result = await executeTaskExtensionCli({ action: 'task-extension.cli.task.session.link', values: { input: JSON.stringify(linkRequest), 'operation-id': linkRequest.operationId } }, command => task(command, member.accessToken)); a.equal(result.status, 'ok'); return (result as { value: unknown }).value as any }
      const concurrentLinks = await Promise.all([cliLink(), cliLink()])
      a.deepEqual(concurrentLinks[0], concurrentLinks[1]); a.equal(concurrentLinks[0].projectSessionId, projectContribution)
      await task({ ...linkRequest, scope: associationScope(1, 'project-association-b'), roundId: associationTasks[1].nodes[0].round.roundId, operationId: 'project-link-b' }, member.accessToken)
      for (let index = 0; index < associationTasks.length; index++) {
        const linked = await task({ action: 'task.session.list', scope: { projectId, taskId: associationTasks[index].task.taskId, nodeId: associationTasks[index].nodes[0].nodeId }, after: '' }, member.accessToken)
        a.equal(linked.sessions.length, 1); a.equal(linked.sessions[0].projectSessionId, projectContribution)
        a.equal(linked.sessions[0].sessionOwnerId, owner.userId, 'session author is independent of the member who associated it')
        a.deepEqual(linked.sessions[0].nativeIdentity, projectSessionBefore.identity)
        a.equal(Object.hasOwn(linked.sessions[0], 'ownerId'), false, 'associations do not have business owners')
        const afterAssociation = await task({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: associationTasks[index].task.taskId } })
        a.deepEqual(afterAssociation.task, associationTasks[index].task); a.deepEqual(afterAssociation.nodes, associationTasks[index].nodes)
      }
      a.equal((await call('team-collaboration-server', { ...linkRequest, operationId: 'public-project-link' }, viewer.accessToken)).status, 403)
      a.equal((await call('team-collaboration-server', { ...linkRequest, sessionId: 'missing-session' }, member.accessToken)).status, 404)
      const collision = await Promise.all(associationTasks.map((entry, index) => call('team-collaboration-server', { ...linkRequest, scope: associationScope(index, 'project-association-collision'), roundId: entry.nodes[0].round.roundId, operationId: `project-link-collision-${index}` }, member.accessToken)))
      a.deepEqual(collision.map(item => item.status).sort(), [200, 409])
      const unlink = { action: 'task.session.unlink', scope: linkRequest.scope, operationId: 'project-unlink-a' }
      const unlinked = await task(unlink, member.accessToken); a.equal(unlinked.detached, true); a.deepEqual(await task(unlink, member.accessToken), unlinked)
      const { taskRefs, ...unmodifiedSession } = await ok('session-management-server', { action: 'project-session.get', projectId, sessionId: projectContribution }, member.accessToken)
      a.deepEqual(unmodifiedSession, projectSessionBefore)
      a.deepEqual(taskRefs.map((ref: { linkId: string }) => ref.linkId).sort(), ['project-association-b', 'project-association-collision'])
      const remainingAssociation = await task({ action: 'task.session.get', scope: associationScope(1, 'project-association-b') }, member.accessToken)
      a.equal(remainingAssociation.projectSessionId, projectContribution)
      const referenceCount = async () => (await ok('session-management-server', { action: 'project-session.references.get', projectId, sessionId: projectContribution }, owner.accessToken) as { references: unknown[] }).references.length
      const referencesBefore = await referenceCount()
      a.equal((await call('team-collaboration-server', { action: 'task.session.link', scope: associationScope(1, 'project-association-rejected'), roundId: randomUUID(), sessionId: projectContribution, operationId: 'project-link-rejected' }, member.accessToken)).status, 404)
      a.equal(await referenceCount(), referencesBefore)
      const secondLink = { action: 'task.session.link', scope: associationScope(1, 'project-association-b2'), roundId: associationTasks[1].nodes[0].round.roundId, sessionId: projectContribution, operationId: 'project-link-b2' }
      await task(secondLink, member.accessToken)
      a.equal(await referenceCount(), referencesBefore + 1)
      await task({ action: 'task.session.unlink', scope: secondLink.scope, operationId: 'project-unlink-b2' }, member.accessToken)
      a.equal(await referenceCount(), referencesBefore)
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: projectContribution }, owner.accessToken) as { revoked: boolean }).revoked, false)
      a.deepEqual(await ok('session-management-server', { action: 'project-session.get', projectId, sessionId: projectContribution }, member.accessToken), { ...projectSessionBefore, taskRefs })
      const projectSelection = { stage: 'content', inputs: [], sourceIds: [] }
      const projectContext = await task({ action: 'project.work.context', projectId, selection: projectSelection })
      a.match(projectContext.context.details, /Project task panorama \(background only/)
      a.match(projectContext.context.details, /No task or node was selected/)
      a.match(projectContext.context.summary, /查看项目进展，讨论需求，查找或创建任务/)
      a.doesNotMatch(projectContext.context.summary, /当前任务|Share exact context|taskId|task.create|projectId|hasMore|sha256|ownerId/)
      a.equal(projectContext.context.summary.includes(projectId), false)
      a.match(projectContext.context.details, /task.create/); a.match(projectContext.context.details, /Share exact context/); a.match(projectContext.context.details, /hasMore/); a.ok(projectContext.context.reads.some((r: any) => r.values.kind === 'task.list'))
      const taskContext = await task({ action: 'project.work.context', projectId, selection: { ...projectSelection, objects: [{ kind: 'task', id: taskId, revision: view.task.revision }] } })
      a.match(taskContext.context.details, /Task scope/); a.match(taskContext.context.details, /Share exact context/)
      const workProgressNode = view.nodes[0]
      const workProgressScope = { projectId, taskId, nodeId: workProgressNode.nodeId }
      const workProgressBasis = { roundId: workProgressNode.round.roundId, requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision }
      await task({ contractVersion: 1, action: 'progress.append', scope: workProgressScope, operationId: 'work-context-progress', input: { entryId: 'work-context-progress', text: 'Discussed the next step', ...workProgressBasis } })
      await task({ contractVersion: 1, action: 'progress.append', scope: workProgressScope, operationId: 'work-context-long-progress', input: { entryId: 'work-context-long-progress', text: 'x'.repeat(1100), ...workProgressBasis } })
      const progressContext = await task({ action: 'project.work.context', projectId, selection: { ...projectSelection, objects: [{ kind: 'task', id: taskId, revision: view.task.revision }] } })
      a.match(progressContext.context.details, /Discussed the next step/)
      a.match(progressContext.context.details, /work-context-long-progress/)
      a.match(progressContext.context.details, /textAvailableVia/)
      a.doesNotMatch(progressContext.context.details, /x{1001}/)
      for (let i = 0; i < 5; i++) await task({ contractVersion: 1, action: 'progress.append', scope: workProgressScope, operationId: `newer-progress-${i}`, input: { entryId: `newer-progress-${i}`, text: `Newer progress ${i}`, ...workProgressBasis } })
      const latestContext = await task({ action: 'project.work.context', projectId, selection: { ...projectSelection, objects: [{ kind: 'task', id: taskId, revision: view.task.revision }] } })
      a.match(latestContext.context.details, /Newer progress 4/); a.match(latestContext.context.details, /earlierEntriesOmitted/)
      a.doesNotMatch(latestContext.context.details, /Discussed the next step/)
      for (let i = 5; i < 79; i++) await task({ contractVersion: 1, action: 'progress.append', scope: workProgressScope, operationId: `newer-progress-${i}`, input: { entryId: `newer-progress-${i}`, text: `Newer progress ${i}`, ...workProgressBasis } })
      const boundedContext = await task({ action: 'project.work.context', projectId, selection: { ...projectSelection, objects: [{ kind: 'task', id: taskId, revision: view.task.revision }] } })
      a.match(boundedContext.context.details, /latestAvailableVia/); a.match(boundedContext.context.details, /scanComplete":false/)
      a.doesNotMatch(boundedContext.context.details, /Newer progress 0/)
      a.equal((await call('team-collaboration-server', { action: 'project.work.context', projectId, selection: projectSelection }, viewer.accessToken)).status, 403)
      const defaultCreate = taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.create', 'operation-id': 'create-from-project', input: JSON.stringify({ scope: { projectId }, input: { title: 'From project discussion', goal: 'Actual requested task', completionCriteria: 'Verified' } }) } })
      if (!('taskId' in defaultCreate.scope)) throw new Error('default create did not assign a task identity')
      const createdFromProject = await task(defaultCreate)
      a.equal(createdFromProject.data.task.taskId, defaultCreate.scope.taskId)
      const createdView = await task({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: defaultCreate.scope.taskId } })
      a.equal(createdView.nodes.length, 3); a.ok(createdView.nodes.some((node: any) => node.title === '需求与方案分析')); a.equal(createdView.task.started, false)
      a.deepEqual(await task(defaultCreate), createdFromProject)
      const sharedContext = { scope: { kind: 'personal-session' as const, sessionSpaceId: 'task-associated-space' }, bindingId: 'task-associated-project-session', scopeRevision: 1 }
      const sync = (request: Record<string, unknown>, token = owner.accessToken) => ok('data-platform-server', { ...sharedContext, ...request }, token)
      await sync({ action: 'shared-session.source.register', operationId: 'source', streamId: 'source-stream', identity: { instanceId: 'device-one', nativeSessionId: 'native-one', workspaceId: 'binding-one', adapterId: 'chrys' } })
      await sync({ action: 'shared-session.bind', operationId: 'binding', streamId: 'source-stream', expectedScopeRevision: 0, selection: 'entire-session' })
      const claimedContribution = await ok('session-management-server', { action: 'project-session.claim', projectId, streamId: 'source-stream' }, owner.accessToken)
      const sharedContribution = { scope: { kind: 'project-session' as const, projectId }, bindingId: String(claimedContribution.sessionId), scopeRevision: 1 }
      const bytes = Buffer.from(JSON.stringify({ text: '完整会话与工具正文🙂\n'.repeat(15000) }))
      const scalar = bytes.indexOf(Buffer.from('🙂')), cuts = [0, 9, scalar + 2, bytes.length]
      const bodies = cuts.slice(0, -1).map((offset, index) => bytes.subarray(offset, cuts[index + 1]))
      const chunks: SessionObjectRef[] = bodies.map(body => ({ kind: 'chunk', sha256: createHash('sha256').update(body).digest('hex'), sizeBytes: body.length }))
      const chunk = chunks[0]
      const pageBytes = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: chunks })), page: SessionObjectRef = { kind: 'page', sha256: createHash('sha256').update(pageBytes).digest('hex'), sizeBytes: pageBytes.length }
      const prepared = await sync({ action: 'shared-session.snapshot.prepare', operationId: 'prepare', streamId: 'source-stream', sourceRevision: 1, root: page, descriptor: { mode: 'full-stream', format: 'icode-session-json/v1', checkpoint: 'checkpoint-one', branchId: 'branch-one', selection: 'entire-session', complete: true, native: { format: 'icode-session-json', schemaVersion: 1, sessionId: 'native-one', checkpoint: 'checkpoint-one', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, turnCounter: 3, completeness: 'saved-native-state', history: 'current-saved-branch' }, source: { cwd: '/source/project', deviceId: 'device-one' } } })
      for (const [object, body] of [...chunks.map((chunk, index) => [chunk, bodies[index]] as const), [page, pageBytes] as const]) {
        const access = await sync({ action: 'shared-session.object.prepare', direct: false, publicationId: prepared.publicationId, object }) as { state: string; ticket?: UploadAccess }
        a.equal(access.state, 'upload')
        a.equal(access.ticket, undefined)
        const response: Response = await fetch(`${app.url}/business/data-platform-server/content-upload`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${owner.accessToken}`,
            'content-type': 'application/octet-stream',
            'x-icode-content-reference': Buffer.from(JSON.stringify({ ...sharedContext, publicationId: prepared.publicationId, object }), 'utf8').toString('base64url'),
          },
          body: body as Uint8Array<ArrayBuffer>,
        })
        a.equal(response.status, 200, await response.clone().text()); await response.body?.cancel()
        await sync({ action: 'shared-session.object.verify', publicationId: prepared.publicationId, object })
      }
      const finalized = await sync({ action: 'shared-session.snapshot.finalize', operationId: 'finalize', publicationId: prepared.publicationId }) as { snapshotRef: SharedSnapshotRef }
      await ok('session-management-server', { action: 'project-session.snapshot.grant', streamId: 'source-stream', snapshotId: finalized.snapshotRef.snapshotId, explicitProjectId: projectId }, owner.accessToken)
      const download = async (token: string) => {
        const auth = await call('session-management-server', { ...sharedContribution, action: 'shared-session.transfer.authorize', snapshotId: finalized.snapshotRef.snapshotId }, token)
        if (auth.status !== 200) return auth
        return call('data-platform-server', { action: 'shared-session.content.resolve', reference: { grantId: auth.body.grantId, snapshotId: finalized.snapshotRef.snapshotId, path: [page.sha256, chunk.sha256] } }, token)
      }
      const association = { action: 'task.session.link', scope, roundId: view.nodes[0].round.roundId, sessionId: sharedContribution.bindingId, operationId: 'associate-project-session' }
      const linked = await witness.run(() => task(association)); a.deepEqual(await task(association), linked)
      const secondLinkScope = { projectId, taskId, linkId: 'second-link-for-replay-check' }
      await task({ action: 'task.session.link', scope: secondLinkScope, roundId: null, sessionId: sharedContribution.bindingId, operationId: 'associate-project-session-2' })
      a.deepEqual(await task(association), linked, 'replaying an earlier task.session.link after another link changed taskRefs must not 409')
      await task({ action: 'task.session.unlink', scope: secondLinkScope, operationId: 'unlink-project-session-2' })
      const unifiedSessions = await ok('session-management-server', { action: 'project-session.query', projectId, taskLinkState: 'linked', visibilityMode: 'all' }, member.accessToken)
      a.ok(unifiedSessions.sessions.some((item: any) => item.sessionId === sharedContribution.bindingId && item.taskRefs.some((ref: any) => ref.taskId === taskId)))
      a.equal((await call('session-management-server', { action: 'project-session.query', projectId }, viewer.accessToken)).status, 403)
      a.equal((await download(member.accessToken)).status, 200)
      const firstPage=await task({action:'task.session.list',scope:{projectId,taskId,nodeId},after:''},member.accessToken)
      const firstLink=firstPage.sessions.find((item:any)=>item.scope.linkId===scope.linkId)
      a.deepEqual(firstLink.latestReady.snapshotRef,finalized.snapshotRef);a.equal(Object.hasOwn(firstLink,'pending'),false);a.equal(typeof firstLink.latestReady.syncedAt,'string')
      const second=await sync({action:'shared-session.snapshot.prepare',operationId:'prepare-newer',streamId:'source-stream',sourceRevision:2,root:page,descriptor:finalized.snapshotRef.descriptor})
      const pendingPage=await task({action:'task.session.list',scope:{projectId,taskId,nodeId},after:''},member.accessToken)
      const pendingLink=pendingPage.sessions.find((item:any)=>item.scope.linkId===scope.linkId)
      a.deepEqual(pendingLink.latestReady.snapshotRef,finalized.snapshotRef);a.equal(pendingLink.latestReady.snapshotRef.sourceRevision,1,'pending publication cannot claim to be the latest ready content')
      const secondReady=await sync({action:'shared-session.snapshot.finalize',operationId:'finalize-newer',publicationId:second.publicationId})
      await ok('session-management-server', { action: 'project-session.snapshot.grant', streamId: 'source-stream', snapshotId: secondReady.snapshotRef.snapshotId, explicitProjectId: projectId }, owner.accessToken)
      const latest=await task({action:'task.session.list',scope:{projectId,taskId,nodeId},after:''},member.accessToken)
      const latestLink=latest.sessions.find((item:any)=>item.scope.linkId===scope.linkId)
      a.equal(latestLink.latestReady.snapshotRef.sourceRevision,2);a.equal(Object.hasOwn(latestLink,'pending'),false)
      a.deepEqual((await ok('session-management-server', { ...sharedContribution, action: 'shared-session.snapshot.get', snapshotId: finalized.snapshotRef.snapshotId }, member.accessToken)).snapshotRef,finalized.snapshotRef,'older fixed snapshots remain readable after a later ready publication')
      const publicDenied = await download(viewer.accessToken); a.equal(publicDenied.status, 403);
      a.equal((await call('team-collaboration-server',{action:'task.session.list',scope:{projectId,taskId,nodeId},after:''},viewer.accessToken)).status,403,'public browsing cannot read session metadata')
      a.equal((await call('data-platform-server', { ...sharedContribution, action: 'shared-session.snapshot.finalize', operationId: 'stolen', publicationId: prepared.publicationId }, member.accessToken)).status, 403)
      const nativeFixturePath = process.env.ICODE_TEST_ISOLATED_CHRYS_FIXTURE
      const nativeFixture = nativeFixturePath ? JSON.parse(await readFile(nativeFixturePath, 'utf8')) as { root: string; home: string; cwd: string; sid: string; python: string; environment: Record<string, string> } : undefined
      const isolatedRoot = resolve(process.cwd(), '.demo-data/strict-resume') + sep
      if (nativeFixture && (![nativeFixture.root, nativeFixture.home, nativeFixture.cwd].every(path => isAbsolute(path) && resolve(path).startsWith(isolatedRoot)) || nativeFixture.environment.HOME !== nativeFixture.home)) throw new Error('Real iCode fixture must use the isolated test directory')
      const nativeSessionId = nativeFixture?.sid ?? randomUUID()
      if (nativeFixture) realNative = new ChrysNativeSessions({ entry: nativeFixture.python, args: ['-I', '-m', 'chrys.app.cli.app'], version: '0.29.2', environment: { ...nativeFixture.environment, PATH: '/usr/bin:/bin' }, environmentMode: 'replace' })
      const planRequest = { action: 'task.continuation.prepare', scope: { ...scope, linkId: 'continued-session' }, requestId: 'continue-one', snapshotId: null, directory: { bindingId: 'recipient-directory', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: nativeFixture?.python ?? 'recipient-instance', environment: 'local' }, configuration: {role:'Recipient role',model:'recipient-model'} }
      const oversized = await call('team-collaboration-server', { ...planRequest, configuration: { model: 'a'.repeat(65536) } }, member.accessToken)
      a.equal(oversized.status, 413)
      a.equal(oversized.body.code, 'capacity-exceeded')
      const staleRequest = { ...planRequest, requestId: 'before-progress', scope: { ...scope, linkId: 'before-progress' } }
      await task(staleRequest, member.accessToken)
      const checkCurrent = { action: 'task.continuation.get', projectId, requestId: staleRequest.requestId, requireCurrent: true }
      a.equal((await call('team-collaboration-server', checkCurrent, member.accessToken)).status, 200)
      await task({contractVersion:1,action:'progress.append',scope:{projectId,taskId,nodeId},operationId:'after-history-loaded',input:{entryId:'after-history-loaded',roundId:view.nodes[0].round.roundId,text:'Progress committed after history loaded',requirementRevision:1,flowRevision:1}})
      const stale = await call('team-collaboration-server', checkCurrent, member.accessToken)
      a.equal(stale.status, 409)
      a.equal(stale.body.code, 'task-context-stale')
      const plan=await task(planRequest,member.accessToken)
      a.deepEqual(plan.plan.manifest.materials.map((item:any)=>item.id),['task-context-basis'])
      a.deepEqual((await task(planRequest,member.accessToken)).plan,plan.plan)
      a.equal((await call('team-collaboration-server', {...planRequest,directory:{bindingId:'changed',expectedRevision:1}},member.accessToken)).status,409)
      const directory = await realpath(nativeFixture?.cwd ?? root), authority = { subject: member.userId as string, serviceBinding: new URL(app!.url).href, deviceId: 'recipient' }
      const verifyRecipient = async (native: { sessionId: string; cwd: string }) => {
        if (native.sessionId !== nativeSessionId || native.cwd !== directory) throw new Error('Wrong native binding')
        if (realNative) { const listed = await realNative.call({ action: 'native.list', cwd: directory }) as { sessions: Array<{ id: string; cwd: string }> }; if (!listed.sessions.some(item => item.id === nativeSessionId && item.cwd === directory)) throw new Error('Real isolated iCode session is not persisted') }
      }
      let launches = 0
      const packages = new ContextPackages(join(root, 'recipient-context'), {
        async authorize() { await task({ action: 'task.continuation.get', projectId, requestId: 'continue-one' }, member.accessToken); return authority },
        async directory() { return directory },
        async content(reference, expected) {
          const response = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${member.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference }) })
          if (!response.ok || !response.body) throw new Error('Host context download failed')
          return { ...expected, body: (async function* () { const reader = response.body!.getReader(); try { for (;;) { const result = await reader.read(); if (result.done) break; yield result.value } } finally { reader.releaseLock() } })() }
        },
        async capabilities() { return { contextPackage: true, mechanism: 'business-cli' } },
        async load(input) { launches++; return { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'unknown' } },
        async get() { throw new Error('No native acknowledgement is simulated') },
        async verifyNative(_plan, native) { await verifyRecipient(native) }
      })
      const fixed = plan.plan as ContextPackagePlan
      const local = (action: 'context.prepare' | 'context.load') => packages.call('team-collaboration', action === 'context.prepare' ? { action, requestId: 'continue-one', expectedAuthority: authority, plan: fixed } : { action, requestId: 'continue-one', expectedAuthority: authority }, authority)
      let receipt = await local('context.prepare')
      while (receipt.preparation === 'preparing') receipt = await local('context.prepare')
      a.equal(receipt.preparation, 'prepared'); await local('context.load'); await local('context.load'); a.equal(launches, 1)
      const locator = { componentId: 'team-collaboration', requestId: 'continue-one', source: { sessionId: nativeSessionId, cwd: directory, owner: fixed.owner } }
      const bound = await packages.entry({ ...locator, operation: 'bind' }, authority) as { materials: ContextPackageManifest['materials'] }
      a.deepEqual(bound.materials.map(material => material.id), ['business-context', 'task-context-basis'])
      let copied = '', businessText = ''
      for (const material of bound.materials) {
        let acknowledgedToken: string | undefined
        for (;;) {
          const result = await packages.entry({ ...locator, operation: 'read', materialId: material.id, ...(acknowledgedToken ? { acknowledgedToken } : {}) }, authority) as { text: string; acknowledge?: string; complete: boolean }
          if (material.id === 'shared-native-session') copied += result.text
          if (material.id === 'business-context') businessText += result.text
          if (result.complete) break
          acknowledgedToken = result.acknowledge
        }
      }
      a.equal(copied, '', 'the native snapshot is reserved for the native import contract')
      const delivered = JSON.parse(businessText), guide = await readFile(new URL('../../../../.agents/skills/teams-collaboration/SKILL.md', import.meta.url), 'utf8')
      a.equal(delivered.projectId, projectId); a.equal(delivered.taskId, taskId); a.equal(delivered.nodeId, scope.nodeId)
      a.deepEqual(delivered.guidance, { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' })
      a.equal(delivered.opening.split('\n')[0], '任务：Share exact context', 'native opening previews identify the business task before internal Skill guidance')
      a.match(delivered.opening, /使用 teams-collaboration，按需读取 references\/task-collaboration\.md。/)
      a.match(guide, /\]\(references\/task-collaboration\.md\)/)
      a.doesNotMatch(guide, /business collaboration mission|inputs adopt|result validate/)
      const deliveredRead = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'node.context.get', input: JSON.stringify({ scope: { projectId: delivered.projectId, taskId: delivered.taskId, nodeId: delivered.nodeId } }) } })
      const currentContext = await task(deliveredRead, member.accessToken)
      a.equal(currentContext.node.round.roundId, delivered.roundId); a.equal(currentContext.task.requirementRevision, delivered.requirementRevision); a.equal(currentContext.task.flowRevision, delivered.flowRevision)
      a.equal('flow' in delivered, false); a.equal('templateNode' in delivered, false); a.ok(Buffer.byteLength(businessText) <= 32768)
      const confirmed = await packages.entry({ ...locator, operation: 'confirm' }, authority) as { context: string; loadingEvidence: string; association: { status: string } }
      a.equal(confirmed.context, 'loaded'); a.equal(confirmed.loadingEvidence, 'business-cli-read-confirmation'); a.equal(confirmed.association.status, 'not-linked')
      const taskWideScope = { projectId, taskId, linkId: 'task-wide-link' }
      const taskWideRequest = { ...planRequest, scope: taskWideScope, requestId: 'task-wide-context', snapshotId: null }
      const taskWide = await task(taskWideRequest, member.accessToken)
      a.equal(taskWide.plan.manifest.inlineContext.value.taskId, taskId)
      a.match(taskWide.plan.manifest.inlineContext.value.opening, /Share exact context/); a.equal(taskWide.plan.manifest.inlineContext.value.opening.includes(taskId), false); a.equal(taskWide.plan.manifest.inlineContext.value.opening.includes(projectId), false)
      a.equal(taskWide.plan.manifest.inlineContext.value.opening.split('\n')[0], '任务：Share exact context')
      a.ok(view.task.displayKey.length > 18)
      a.equal(taskWide.plan.manifest.inlineContext.value.opening.includes(view.task.displayKey), false)
      a.doesNotMatch(taskWide.plan.manifest.inlineContext.value.opening, /Newer progress 78|近期进展/)
      a.match(taskWide.plan.manifest.inlineContext.value.opening, /状态：任务待开始/)
      a.equal(Object.hasOwn(taskWide.plan.manifest.inlineContext.value, 'nodeId'), false)
      a.equal(Object.hasOwn(taskWide.plan.manifest.inlineContext.value, 'roundId'), false)
      const taskBasis = taskWide.plan.manifest.materials.find((item: any) => item.id === 'task-context-basis')
      a.equal(taskBasis.required, true)
      const taskBasisResponse = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${member.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: taskBasis.reference }) })
      a.equal(taskBasisResponse.status, 200)
      const taskBasisBody = await taskBasisResponse.json() as any
      a.equal(taskBasisBody.task.taskId, taskId); a.ok(taskBasisBody.nodes.length > 0)
      a.equal(taskBasisBody.progress.length, 5)
      a.equal(taskBasisBody.progressHasMore, true)
      a.equal(taskBasisBody.progress.some((item: any) => item.body.text === 'Discussed the next step'), false)
      const originalProgress = await task({ contractVersion: 1, action: 'content.get', scope: { projectId, taskId }, input: {kind:'progress',id:'work-context-progress',version:1} }, member.accessToken)
      a.equal(originalProgress.content.body.text, 'Discussed the next step')
      a.ok(taskBasisBody.progress.some((item: any) => item.body.text === 'Newer progress 78'))
      a.deepEqual((await task(taskWideRequest, member.accessToken)).plan, taskWide.plan)
      const taskLinks = await task({ action: 'task.session.list', scope: { projectId, taskId }, after: '' }, member.accessToken)
      a.equal(taskLinks.sessions.some((item: any) => item.scope.linkId === taskWideScope.linkId), false, 'preparing task context must not create a session association')
      const nodeLinks = await task({ action: 'task.session.list', scope: { projectId, taskId, nodeId }, after: '' }, member.accessToken)
      a.equal(nodeLinks.sessions.some((item: any) => item.scope.linkId === taskWideScope.linkId), false)
      a.equal((await call('team-collaboration-server', taskWideRequest, viewer.accessToken)).status, 403)
      const autoProbe = process.env.ICODE_TEST_AUTO_CONTEXT_PROBE
      if (autoProbe) {
        if (!isAbsolute(autoProbe) || !resolve(autoProbe).startsWith(isolatedRoot)) throw new Error('Automatic native probe must be an explicit isolated test artifact')
        const jobFile = join(root, 'auto-native-job.json')
        await writeFile(jobFile, JSON.stringify({ projectId, taskId, serviceUrl: app!.url, subject: member.userId, accessToken: member.accessToken, directory: planRequest.directory }), { mode: 0o600 })
        const executed = await promisify(execFile)(process.execPath, ['--import', 'tsx', autoProbe], { cwd: process.cwd(), env: { PATH: process.env.PATH, ICODE_AUTO_HOST_JOB: jobFile }, timeout: 90000, maxBuffer: 1024 * 1024 })
        await writeFile(join(root, 'auto-native-result.log'), executed.stdout, { mode: 0o600 })
        a.match(executed.stdout, /PASS actual Host Task plan/)
        const autoLinks = await task({ action: 'task.session.list', scope: { projectId, taskId }, after: '' }, member.accessToken)
        a.ok(autoLinks.sessions.some((item: any) => item.scope.linkId === 'auto-model-task-link' && item.sessionOwnerId === member.userId && !Object.hasOwn(item.scope, 'nodeId')))
      }
      const authorContext = await task({ ...planRequest, scope: associationScope(1, 'project-association-b'), requestId: 'author-context-after-member-link' })
      a.equal(authorContext.plan.manifest.inlineContext.value.linkId, 'project-association-b')
      const ghostScope = { projectId, taskId: associationTasks[0].task.taskId }
      const beforeFailedPreparation = await task({ contractVersion: 1, action: 'task.view.get', scope: ghostScope })
      a.equal((await call('team-collaboration-server', { ...planRequest, scope: { ...ghostScope, linkId: 'failed-preparation' }, requestId: 'failed-preparation', directory: null }, member.accessToken)).status, 400)
      const failedLinks = await task({ action: 'task.session.list', scope: ghostScope, after: '' }, member.accessToken)
      a.deepEqual(failedLinks.sessions, [], 'failed context preparation leaves no unremovable phantom session')
      const afterFailedPreparation = await task({ contractVersion: 1, action: 'task.view.get', scope: ghostScope })
      a.equal(afterFailedPreparation.readSequence, beforeFailedPreparation.readSequence, 'preparation does not emit session.attached or change business history')
      const initial = await task({ ...planRequest, scope: { ...scope, linkId: 'initial-one' }, requestId: 'initial-one', snapshotId: null })
      a.equal(initial.plan.manifest.continuedFrom, undefined); a.deepEqual(initial.plan.manifest.materials.map((item: any) => item.id), ['task-context-basis']); a.equal(initial.plan.manifest.inlineContext.value.projectId, projectId); a.deepEqual(initial.plan.manifest.inlineContext.value.guidance, delivered.guidance)
      const freshTaskId = randomUUID(), initialRequestId = 'initial-round-retry'
      await task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: freshTaskId }, operationId: 'initial-round-task', input: { title: 'Pinned initial context', goal: 'Original goal', completionCriteria: 'Original criteria' } })
      const freshInitial = await task({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: freshTaskId } })
      const freshScope = { projectId, taskId: freshTaskId, nodeId: freshInitial.nodes[0].nodeId }
      const localAuthority = { subject: owner.userId as string, serviceBinding: new URL(app!.url).href, deviceId: 'initial-device' }
      const localIdentity = { contractVersion: 1 as const, subject: owner.userId as string, serviceBindingId: 'sha256:' + createHash('sha256').update(localAuthority.serviceBinding).digest('hex') }
      let nativeStarts = 0, localPreparations = 0
      const initialPackages = new ContextPackages(join(root, 'initial-context'), {
        async authorize() { await task({ action: 'task.continuation.get', projectId, requestId: initialRequestId }); return localAuthority },
        async directory() { return directory },
        async content(reference, expected) {
          const response = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${owner.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference }) })
          if (!response.ok) throw new Error('Fixed initial context content is unavailable')
          const bytes = new Uint8Array(await response.arrayBuffer())
          return { ...expected, body: (async function* () { yield bytes })() }
        },
        async capabilities() { return { contextPackage: true, mechanism: 'business-cli' } },
        async load() { nativeStarts++; throw new Error('Preparation must not launch native work') },
        async get() { throw new Error('Preparation must not reconcile a native process') },
      })
      const initialClient = async (component: string, raw: unknown): Promise<unknown> => {
        const command = raw as any
        if (component === 'account-access') {
          if (command.action === 'request-identity') return localIdentity
          a.deepEqual(command.expectedIdentity, localIdentity)
          const result = await call('team-collaboration-server', command.input, owner.accessToken)
          if (result.status !== 200) throw Object.assign(new Error(JSON.stringify(result.body)), { status: result.status })
          return result.body
        }
        if (component !== 'agent-management' || command.action !== 'context.prepare') throw new Error('Unexpected initial context local action')
        localPreparations++
        return initialPackages.call('team-collaboration', command, localAuthority)
      }
      const initialCommand = { action: 'task.context.initial.prepare', scope: freshScope, requestId: initialRequestId, directory: planRequest.directory, owner: planRequest.owner, configuration: {} }
      const first = await taskSessionAction(initialCommand, initialClient, app!.url) as { manifestSha256: string; manifest: ContextPackageManifest }
      const freshBefore = await task({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: freshTaskId } })
      const cancelled = await task({ contractVersion: 1, action: 'task.cancel', scope: { projectId, taskId: freshTaskId }, expected: { taskRevision: freshBefore.task.revision }, operationId: 'initial-cancel', input: { reason: 'Close this cycle before revisiting' } })
      const reopenCommand = { contractVersion: 1, action: 'task.reopen', scope: { projectId, taskId: freshTaskId }, expected: { taskRevision: cancelled.data.task.revision }, operationId: 'initial-new-round', input: { reason: 'Explicitly begin a later cycle and round', nodeIds: [freshScope.nodeId] } }
      const reopened = await task(reopenCommand)
      const freshAfter = await task({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: freshTaskId } })
      const freshBeforeNode = freshBefore.nodes.find((node: any) => node.nodeId === freshScope.nodeId)
      const freshAfterNode = freshAfter.nodes.find((node: any) => node.nodeId === freshScope.nodeId)
      a.notEqual(freshAfterNode.round.roundId, freshBeforeNode.round.roundId)
      a.deepEqual(reopened.data.nodes, [freshAfterNode])
      a.equal(reopened.data.nodes[0].round.state, 'pending')
      a.deepEqual(await task(reopenCommand), reopened)
      const retried = await taskSessionAction(initialCommand, initialClient, app!.url) as { manifestSha256: string; manifest: ContextPackageManifest }
      a.equal(retried.manifestSha256, first.manifestSha256); a.deepEqual(retried.manifest, first.manifest)
      a.equal(retried.manifest.inlineContext.value.roundId, freshBeforeNode.round.roundId)
      for (const changed of [{ ...initialCommand, configuration: { model: 'changed' } }, { ...initialCommand, owner: { ...initialCommand.owner, instanceId: 'other-instance' } }, { ...initialCommand, directory: { ...initialCommand.directory, bindingId: 'other-directory' } }]) {
        await a.rejects(taskSessionAction(changed, initialClient, app!.url), (error: unknown) => (error as { status?: number }).status === 409)
      }
      a.equal(localPreparations, 2); a.equal(nativeStarts, 0)
      const freshLinks = await task({ action: 'task.session.list', scope: freshScope, after: '' })
      a.equal(freshLinks.sessions.length, 0, 'preparation and retry without a native start must not create an association')

      const windowScope = { projectId, taskId: randomUUID() }
      await task({ contractVersion: 1, action: 'task.create', scope: windowScope, operationId: 'node-window-create', input: { title: 'Selected node window', goal: 'Keep relevant work', completionCriteria: 'Other nodes cannot displace it' } })
      const windowBefore = await task({ contractVersion: 1, action: 'task.context.get', scope: windowScope })
      const selectedNode = windowBefore.nodes[0]
      await task({ contractVersion: 1, action: 'task.flow.apply', scope: windowScope, operationId: 'node-window-expand', expected: { taskRevision: windowBefore.task.revision }, input: { reason: 'Add subsequent work', expectedNodes: windowBefore.nodes.map((node: any) => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId })), nodes: [...windowBefore.flow.nodes, { nodeId: 'other-window-node', title: 'Other work', required: true, ownerId: owner.userId, impact: 'keep' }], edges: [...windowBefore.flow.edges, {id:'analysis-other',from:selectedNode.nodeId,to:'other-window-node',kind:'dependency'}] } })
      const windowCurrent = await task({ contractVersion: 1, action: 'task.context.get', scope: windowScope })
      for (let i = 0; i < 7; i++) {
        const selected = windowCurrent.nodes.find((item: any) => item.nodeId === (i === 0 ? selectedNode.nodeId : 'other-window-node'))
        await task({ contractVersion: 1, action: 'progress.append', scope: { ...windowScope, nodeId: selected.nodeId }, operationId: `node-window-progress-${i}`, input: { entryId: `node-window-progress-${i}`, text: i === 0 ? 'Relevant selected-node evidence' : `Other node evidence ${i}`, roundId: selected.round.roundId, requirementRevision: windowCurrent.task.requirementRevision, flowRevision: windowCurrent.task.flowRevision } })
      }
      const windowPlan = await task({ ...planRequest, scope: { ...windowScope, nodeId: selectedNode.nodeId, linkId: 'selected-node-window' }, requestId: 'selected-node-window', snapshotId: null })
      const windowMaterial = windowPlan.plan.manifest.materials.find((item: any) => item.id === 'task-context-basis')
      const windowResponse = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${owner.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: windowMaterial.reference }) })
      a.equal(windowResponse.status, 200)
      const windowBasis = await windowResponse.json() as any
      a.deepEqual(windowBasis.progress.map((item: any) => item.body.text), ['Relevant selected-node evidence'])
      a.doesNotMatch(windowPlan.plan.manifest.inlineContext.value.opening, /Relevant selected-node evidence|近期进展/)
      a.match(windowPlan.plan.manifest.inlineContext.value.opening, /状态：任务待开始，节点待开始/)
      a.equal(windowBasis.progressHasMore, false)

      const materialScope = { projectId, taskId }, materialInput = { materialId: 'large-evidence', version: 1 }
      const materialBody = Buffer.alloc(20 * 1024 * 1024, 37), materialSha = createHash('sha256').update(materialBody).digest('hex')
      const materialCommand = (action: string, input: object, operationId?: string) => ({ contractVersion: 1, action, scope: materialScope, input, ...(operationId ? { operationId } : {}) })
      const fileInput = { ...materialInput, name: 'large-evidence.bin', contentType: 'application/octet-stream', sizeBytes: materialBody.length, sha256: materialSha }
      const uploadReference = { kind: 'task-material', scope: materialScope, ...materialInput }
      const uploadFile = (reference: object, token: string, body: Buffer<ArrayBuffer>) => fetch(`${app!.url}/business/team-collaboration-server/content-upload`, { method: 'POST', headers: { authorization: `Bearer ${token}`, [contentUploadReferenceHeader]: Buffer.from(JSON.stringify(reference)).toString('base64url'), 'content-type': 'application/octet-stream' }, body })
      const preparedFile = await task(materialCommand('task.material.prepare', fileInput, 'file-prepare'), member.accessToken)
      a.equal(preparedFile.material.state, 'upload-pending')
      a.equal('upload' in preparedFile, false, 'task.material.prepare must not expose raw OBS upload access')
      const deniedUpload = await uploadFile(uploadReference, viewer.accessToken, materialBody); a.equal(deniedUpload.status, 403); await deniedUpload.body?.cancel()
      const uploadedFile = await uploadFile(uploadReference, member.accessToken, materialBody); a.equal(uploadedFile.status, 200, await uploadedFile.text())
      const beforePublished = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${viewer.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: uploadReference }) })
      a.equal(beforePublished.status, 404); await beforePublished.body?.cancel()
      a.equal((await task(materialCommand('task.material.complete', materialInput, 'file-complete'), member.accessToken)).material.state, 'ready')
      const publishedFile = await task(materialCommand('task.material.publish', materialInput, 'file-publish'), member.accessToken)
      a.equal(publishedFile.material.state, 'published')
      a.deepEqual(await task(materialCommand('task.material.publish', materialInput, 'file-publish'), member.accessToken), publishedFile)
      const binaryRequest = 'binary-context', binaryPlan: ContextPackagePlan = { ...fixed, manifest: { ...fixed.manifest, packageId: binaryRequest, materials: [{ id: 'attachment', version: '1', sha256: materialSha, bytes: materialBody.length, mediaType: 'application/octet-stream', required: true, reference: uploadReference }] } }
      delete binaryPlan.manifest.continuedFrom
      const binaryPackages = new ContextPackages(join(root, 'binary-context'), {
        async authorize() { await task({ action: 'task.continuation.get', projectId, requestId: 'continue-one' }, member.accessToken); return authority },
        async directory() { return directory },
        async content(reference, expected) {
          const response = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${member.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference }) })
          if (!response.ok || !response.body) throw new Error('Host context download failed')
          return { ...expected, body: (async function* () { const reader = response.body!.getReader(); try { for (;;) { const result = await reader.read(); if (result.done) break; yield result.value } } finally { reader.releaseLock() } })() }
        },
        async capabilities() { return { contextPackage: true, mechanism: 'business-cli' } },
        async load(input) { return { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'started', native: { sessionId: nativeSessionId, cwd: directory } } },
        async get() { throw new Error('No native acknowledgement is simulated') },
        async verifyNative(_plan, native) { await verifyRecipient(native) }
      })
      let binaryReceipt = await binaryPackages.call('team-collaboration', { action: 'context.prepare', requestId: binaryRequest, expectedAuthority: authority, plan: binaryPlan }, authority)
      while (binaryReceipt.preparation === 'preparing') binaryReceipt = await binaryPackages.call('team-collaboration', { action: 'context.prepare', requestId: binaryRequest, expectedAuthority: authority, plan: binaryPlan }, authority)
      a.equal(binaryReceipt.preparation, 'prepared'); binaryReceipt = await binaryPackages.call('team-collaboration', { action: 'context.load', requestId: binaryRequest, expectedAuthority: authority }, authority)
      a.equal(binaryReceipt.context, 'awaiting-read'); a.equal(binaryReceipt.association.status, 'not-linked')
      const binaryLocator = { componentId: 'team-collaboration', requestId: binaryRequest, source: { sessionId: nativeSessionId, cwd: directory, owner: fixed.owner } }
      await binaryPackages.entry({ ...binaryLocator, operation: 'bind' }, authority)
      const inlinePage = await binaryPackages.entry({ ...binaryLocator, operation: 'read', materialId: 'business-context' }, authority) as { acknowledge: string }
      await binaryPackages.entry({ ...binaryLocator, operation: 'read', materialId: 'business-context', acknowledgedToken: inlinePage.acknowledge }, authority)
      const attachment = await binaryPackages.entry({ ...binaryLocator, operation: 'read', materialId: 'attachment' }, authority) as { localFile: string; acknowledge: string; sha256: string }
      a.equal(attachment.sha256, materialSha); a.deepEqual(await readFile(attachment.localFile), materialBody)
      await a.rejects(binaryPackages.entry({ ...binaryLocator, operation: 'confirm' }, authority), /acknowledge every page/)
      await binaryPackages.entry({ ...binaryLocator, operation: 'read', materialId: 'attachment', acknowledgedToken: attachment.acknowledge }, authority)
      const binaryConfirmed = await binaryPackages.entry({ ...binaryLocator, operation: 'confirm' }, authority) as { context: string; loadingEvidence: string; association: { status: string } }
      a.equal(binaryConfirmed.context, 'loaded'); a.equal(binaryConfirmed.loadingEvidence, 'business-cli-read-confirmation'); a.equal(binaryConfirmed.association.status, 'not-linked')
      const publicFile = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${viewer.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: uploadReference }) })
      a.equal(publicFile.status, 200); a.equal(publicFile.headers.get('x-icode-content-sha256'), materialSha)
      const publicDigest = createHash('sha256'), publicReader = publicFile.body!.getReader(); let publicBytes = 0
      for (;;) { const part = await publicReader.read(); if (part.done) break; publicBytes += part.value.length; publicDigest.update(part.value) }
      publicReader.releaseLock(); a.equal(publicBytes, materialBody.length); a.equal(publicDigest.digest('hex'), materialSha)
      const pendingInput = { ...fileInput, materialId: 'revoked-evidence', sizeBytes: 4, sha256: createHash('sha256').update('test').digest('hex') }
      const pendingReference = { ...uploadReference, materialId: 'revoked-evidence' }
      await task(materialCommand('task.material.prepare', pendingInput, 'revoked-prepare'), member.accessToken)
      const pendingUpload = await uploadFile(pendingReference, member.accessToken, Buffer.from('test')); a.equal(pendingUpload.status, 200); await pendingUpload.body?.cancel()

      const relatedTaskId = randomUUID(), relatedScope = { projectId, taskId: relatedTaskId }
      await task({ contractVersion: 1, action: 'task.create', scope: relatedScope, operationId: 'related-task-create', input: { title: 'Independent related task', goal: 'No cascade', completionCriteria: 'Read access' } })
      const relation = (action: string, relatedTaskId: string, operationId: string) => ({ contractVersion: 1, action, scope: materialScope, input: { relatedTaskId }, operationId })
      const added = await task(relation('task.relation.add', relatedTaskId, 'relation-add'), member.accessToken)
      a.equal(added.effect, 'added'); a.equal(added.changeSequences.length, 2)
      a.deepEqual(await task(relation('task.relation.add', relatedTaskId, 'relation-add'), member.accessToken), added)
      const publicRelations = await task({ contractVersion: 1, action: 'task.relation.list', scope: materialScope, input: { limit: 10 } }, viewer.accessToken)
      a.equal(publicRelations.relations[0].relatedTaskId, relatedTaskId); a.equal(publicRelations.relations[0].title, 'Independent related task')
      a.equal((await task({ contractVersion: 1, action: 'task.view.get', scope: relatedScope }, viewer.accessToken)).task.status, 'not-started')
      a.equal((await call('team-collaboration-server', relation('task.relation.remove', relatedTaskId, 'visitor-remove'), viewer.accessToken)).status, 403)
      const definition = { schemaVersion: 1, id: 'private-trial-template', title: 'Trial template', taskTypes: ['feature'], standards: [{ id: 'work', version: '1.0.0', nodeType: 'task-analysis', purpose: '任务分析', roles: { responsible: [], participants: [], confirmers: [] }, inputs: {}, outputs: {}, configuration: {}, guidance: ['Check'], completion: ['Review'], confirmation: ['Confirm'], display: { icon: 'work', fields: [] } }], nodes: [{ id: 'only', title: '任务分析', standard: { id: 'work', version: '1.0.0' }, configuration: {}, join: 'all', inputs: {} }], edges: [] }
      const source = 'export default defineWorkflow(' + JSON.stringify(definition) + ');'
      const validation = await ok('collaboration-workflow-server', { action: 'definition.validate', source }, owner.accessToken); a.equal(validation.valid, true, JSON.stringify(validation))
      const template = { id: definition.id, version: '1.0.0' }
      a.equal((await call('collaboration-workflow-server', { action: 'template.publish', teamId: team.id, projectId, template, expectedRevision: 0, operationId: 'trial-template', source, manifest: validation.manifest }, owner.accessToken)).status, 400)
      const historicalTemplate = { contractVersion: 1 as const, projectId, teamId: team.id, template, revision: 1, source, manifest: validation.manifest, publishedBy: owner.userId, publishedAt: '2026-11-07T00:00:00.000Z' }
      const historicalDatabase = new Pool({ connectionString: pgUrl.href, max: 1 })
      try {
        await historicalDatabase.query(`WITH existing_head AS (
          INSERT INTO collaboration_workflow.project_templates(project_id,id,revision) VALUES($1,$2,1) RETURNING id
        ) INSERT INTO collaboration_workflow.project_template_versions(project_id,id,version,record)
          SELECT $1,id,$3,$4::jsonb FROM existing_head`, [projectId, template.id, template.version, JSON.stringify(historicalTemplate)])
      } finally { await historicalDatabase.end() }
      const trialId = randomUUID(), trialScope = { projectId, taskId: trialId }
      await task({ contractVersion: 1, action: 'task.create', scope: trialScope, operationId: 'trial-create', input: { title: 'Private trial target', goal: 'Trial', completionCriteria: 'Review', purpose: 'template-trial', typeKey: 'feature', trialBasis: { participantIds: [owner.userId], materials: [], directory: null }, templateRef: { ...template, manifestSha256: validation.manifest.manifestSha256, nodeMapping: [{ templateNodeId: 'only', nodeId: 'trial-node' }] }, flow: { nodes: [{ nodeId: 'trial-node', title: '任务分析', required: true, ownerId: owner.userId }], edges: [] } } })
      const trialDirectory = { bindingId: 'binding', expectedRevision: 3, selectionRevision: 7 }
      const fixedTrialId = randomUUID(), fixedTrialScope = { projectId, taskId: fixedTrialId }
      const trialFileBytes = Buffer.from('Fixed trial file bytes'), trialFileRef = { kind: 'task-material', scope: fixedTrialScope, materialId: 'trial-file', version: 1 }, trialFile = { reference: trialFileRef, name: 'trial.txt', contentType: 'text/plain', sizeBytes: trialFileBytes.length, sha256: createHash('sha256').update(trialFileBytes).digest('hex') }
      const trialBasis = { participantIds: [owner.userId], materials: Array.from({ length: 20 }, (_, index) => `${index}${'x'.repeat(1900)}`), files: [trialFile], directory: trialDirectory }
      await task({ contractVersion: 1, action: 'task.create', scope: fixedTrialScope, operationId: 'fixed-trial-create', input: { title: 'Fixed trial', goal: 'Trial', completionCriteria: 'Review', purpose: 'template-trial', typeKey: 'feature', trialBasis, templateRef: { ...template, manifestSha256: validation.manifest.manifestSha256, nodeMapping: [{ templateNodeId: 'only', nodeId: 'trial-node' }] }, flow: { nodes: [{ nodeId: 'trial-node', title: '任务分析', required: true, ownerId: owner.userId }], edges: [] } } })
      const fixedTrialView = await task({ contractVersion: 1, action: 'node.context.get', scope: { ...fixedTrialScope, nodeId: 'trial-node' } })
      a.deepEqual(fixedTrialView.trialBasis, trialBasis)
      const fixedLink = { ...fixedTrialScope, nodeId: 'trial-node', linkId: randomUUID() }
      const nativeSelection = { adapterId: 'chrys', instanceId: 'fixture', environment: 'local' }, fixedDirectory = { bindingId: 'binding', expectedRevision: 3 }
      const prepareTrial = { action: 'task.continuation.prepare', scope: fixedLink, requestId: 'fixed-trial-context', snapshotId: null, directory: fixedDirectory, owner: nativeSelection, configuration: { role: 'Prep', model: 'model' } }
      a.equal((await call('team-collaboration-server', prepareTrial, owner.accessToken)).status, 404)
      const trialMaterialCommand = (action: string, input: object) => ({ contractVersion: 1, action, scope: fixedTrialScope, operationId: `fixed-${action}`, input })
      await task(trialMaterialCommand('task.material.prepare', { materialId: 'trial-file', version: 1, name: trialFile.name, contentType: trialFile.contentType, sizeBytes: trialFile.sizeBytes, sha256: trialFile.sha256 }))
      const trialUpload = await uploadFile(trialFileRef, owner.accessToken, trialFileBytes); a.equal(trialUpload.status, 200); await trialUpload.body?.cancel()
      await task(trialMaterialCommand('task.material.complete', { materialId: 'trial-file', version: 1 }))
      await task(trialMaterialCommand('task.material.publish', { materialId: 'trial-file', version: 1 }))
      const fixedPlan = await task(prepareTrial), inline = fixedPlan.plan.manifest.inlineContext.value
      a.deepEqual(inline.trialBasis, { directory: trialDirectory }); a.ok(Buffer.byteLength(JSON.stringify(inline)) < 32768)
      const basisMaterial = fixedPlan.plan.manifest.materials.find((entry: any) => entry.id === 'trial-basis'), fileMaterial = fixedPlan.plan.manifest.materials.find((entry: any) => entry.id === 'trial-file-0')
      a.equal(basisMaterial.required, true); a.equal(basisMaterial.sha256, inline.trialBasisSha256); a.ok(basisMaterial.bytes > 32768); a.deepEqual(fileMaterial.reference, trialFileRef)
      const basisDownload = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${owner.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: basisMaterial.reference }) })
      a.equal(basisDownload.status, 200); a.deepEqual(await basisDownload.json(), trialBasis)
      const deniedBasis = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${viewer.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: basisMaterial.reference }) }); a.equal(deniedBasis.status, 403); await deniedBasis.body?.cancel()
      a.deepEqual((await task({ action: 'task.continuation.get', projectId, requestId: 'fixed-trial-context' })).plan.manifest.inlineContext.value.trialBasis, { directory: trialDirectory })
      const trialAuthority = { subject: owner.userId as string, serviceBinding: app!.url, deviceId: 'trial-recipient' }
      const makeTrialPackages = (requestId: string) => new ContextPackages(join(root, requestId), {
        async authorize() { await task({ action: 'task.continuation.get', projectId, requestId }); return trialAuthority },
        async directory() { return directory },
        async content(reference, expected) {
          const response = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${owner.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference }) })
          if (!response.ok || !response.body) throw new Error(`Host trial content download failed (${response.status}) ${JSON.stringify(reference)}: ${await response.text()}`)
          return { ...expected, body: (async function* () { const reader = response.body!.getReader(); try { for (;;) { const result = await reader.read(); if (result.done) break; yield result.value } } finally { reader.releaseLock() } })() }
        },
        async capabilities() { return { contextPackage: true, mechanism: 'business-cli' } },
        async load(input) { return { requestId: input.requestId, manifestSha256: input.manifestSha256, context: 'unknown', start: 'unknown' } },
        async get() { throw new Error('No native acknowledgement is simulated') },
        async verifyNative(_plan, native) { if (native.sessionId !== 'trial-recipient' || native.cwd !== directory) throw new Error('Wrong trial binding') }
      })
      const trialPackages = makeTrialPackages('fixed-trial-context')
      let trialReceipt = await trialPackages.call('team-collaboration', { action: 'context.prepare', requestId: 'fixed-trial-context', expectedAuthority: trialAuthority, plan: fixedPlan.plan }, trialAuthority)
      while (trialReceipt.preparation === 'preparing') trialReceipt = await trialPackages.call('team-collaboration', { action: 'context.prepare', requestId: 'fixed-trial-context', expectedAuthority: trialAuthority, plan: fixedPlan.plan }, trialAuthority)
      a.equal(trialReceipt.preparation, 'prepared')
      await trialPackages.call('team-collaboration', { action: 'context.load', requestId: 'fixed-trial-context', expectedAuthority: trialAuthority }, trialAuthority)
      const trialLocator = { componentId: 'team-collaboration', requestId: 'fixed-trial-context', source: { sessionId: 'trial-recipient', cwd: directory, owner: fixedPlan.plan.owner } }
      const boundTrial = await trialPackages.entry({ ...trialLocator, operation: 'bind' }, trialAuthority) as { materials: ContextPackageManifest['materials'] }
      await a.rejects(trialPackages.entry({ ...trialLocator, operation: 'confirm' }, trialAuthority), /acknowledge every page/)
      let deliveredBasis = '', basisPages = 0
      for (const material of boundTrial.materials) {
        let acknowledgedToken: string | undefined
        for (;;) {
          const page = await trialPackages.entry({ ...trialLocator, operation: 'read', materialId: material.id, ...(acknowledgedToken ? { acknowledgedToken } : {}) }, trialAuthority) as { text: string; acknowledge?: string; complete: boolean }
          if (material.id === 'trial-basis' && page.text) { deliveredBasis += page.text; basisPages++ }
          if (page.complete) break
          acknowledgedToken = page.acknowledge
        }
      }
      a.ok(basisPages > 1); a.deepEqual(JSON.parse(deliveredBasis), trialBasis)
      a.equal((await trialPackages.entry({ ...trialLocator, operation: 'confirm' }, trialAuthority) as { context: string }).context, 'loaded')

      const chineseScope = { projectId, taskId: randomUUID() }
      const chineseTexts = Array.from({ length: 20 }, (_, index) => index === 0 ? `  ${'材'.repeat(1996)}  ` : `${String(index).padStart(2, '0')}${'材'.repeat(1998)}`)
      const chineseBytes = chineseTexts.map(text => Buffer.from(text))
      const chineseFiles = chineseBytes.map((body, index) => ({ reference: { kind: 'task-material', scope: chineseScope, materialId: `chinese-${index}`, version: 1 }, name: `中文-${index}.txt`, contentType: 'text/plain', sizeBytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }))
      const chineseBinary = Buffer.alloc(40000, 193), chineseBinaryFile = { reference: { kind: 'task-material', scope: chineseScope, materialId: 'binary', version: 1 }, name: '依据.bin', contentType: 'application/octet-stream', sizeBytes: chineseBinary.length, sha256: createHash('sha256').update(chineseBinary).digest('hex') }
      const chineseBasis = { participantIds: [owner.userId], materials: [], materialFiles: chineseFiles, files: [chineseBinaryFile], directory: trialDirectory }
      const chineseCreate = { contractVersion: 1, action: 'task.create', scope: chineseScope, operationId: 'chinese-trial-create', input: { title: '中文最大材料', goal: '完整固定输入', completionCriteria: '逐项读取确认', purpose: 'template-trial', typeKey: 'feature', trialBasis: chineseBasis, templateRef: { ...template, manifestSha256: validation.manifest.manifestSha256, nodeMapping: [{ templateNodeId: 'only', nodeId: 'trial-node' }] }, flow: { nodes: [{ nodeId: 'trial-node', title: '任务分析', required: true, ownerId: owner.userId }], edges: [] } } }
      a.ok(chineseBytes.reduce((sum, bytes) => sum + bytes.length, 0) > 60 * 1024); a.ok(Buffer.byteLength(JSON.stringify(chineseCreate)) < 60 * 1024)
      await task(chineseCreate)
      const chineseView = await task({ contractVersion: 1, action: 'node.context.get', scope: { ...chineseScope, nodeId: 'trial-node' } })
      const chineseLink = { ...chineseScope, nodeId: 'trial-node', linkId: randomUUID() }
      const chineseRequest = { ...prepareTrial, scope: chineseLink, requestId: 'chinese-trial-context' }
      a.equal((await call('team-collaboration-server', chineseRequest, owner.accessToken)).status, 404)
      for (const [index, fixed] of [...chineseFiles, chineseBinaryFile].entries()) {
        const { reference, ...metadata } = fixed, version = { materialId: reference.materialId, version: reference.version }
        const command = (action: string) => ({ contractVersion: 1, action, scope: chineseScope, operationId: `${reference.materialId}-${action}`, input: { ...version, ...(action === 'task.material.prepare' ? metadata : {}) } })
        await task(command('task.material.prepare'))
        const uploaded = await uploadFile(reference, owner.accessToken, index < chineseBytes.length ? chineseBytes[index] : chineseBinary); a.equal(uploaded.status, 200); await uploaded.body?.cancel()
        await task(command('task.material.complete'))
        if (index === 0) { const beforePublished = await call('team-collaboration-server', chineseRequest, owner.accessToken); a.equal(beforePublished.status, 409); a.match(JSON.stringify(beforePublished.body), /未发布|固定依据/) }
        await task(command('task.material.publish'))
      }
      const chineseDownload = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${owner.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: chineseFiles[0].reference }) })
      a.equal(chineseDownload.status, 200); a.equal(chineseDownload.headers.get('content-disposition'), "attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87-0.txt"); a.deepEqual(Buffer.from(await chineseDownload.arrayBuffer()), chineseBytes[0])
      const chinesePlan = (await task(chineseRequest)).plan
      const textManifest = chinesePlan.manifest.materials.filter((entry: any) => entry.id.startsWith('trial-text-'))
      a.equal(textManifest.length, 20)
      for (const [index, entry] of textManifest.entries()) { a.equal(entry.required, true); a.equal(entry.sha256, chineseFiles[index].sha256); a.equal(entry.version, '1'); a.deepEqual(entry.reference, chineseFiles[index].reference) }
      const deniedChinese = await fetch(`${app!.url}/business/team-collaboration-server/content`, { method: 'POST', headers: { authorization: `Bearer ${viewer.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: chineseFiles[0].reference }) }); a.equal(deniedChinese.status, 404); await deniedChinese.body?.cancel()
      const chinesePackages = makeTrialPackages('chinese-trial-context')
      let chineseReceipt = await chinesePackages.call('team-collaboration', { action: 'context.prepare', requestId: 'chinese-trial-context', expectedAuthority: trialAuthority, plan: chinesePlan }, trialAuthority)
      while (chineseReceipt.preparation === 'preparing') chineseReceipt = await chinesePackages.call('team-collaboration', { action: 'context.prepare', requestId: 'chinese-trial-context', expectedAuthority: trialAuthority, plan: chinesePlan }, trialAuthority)
      a.equal(chineseReceipt.preparation, 'prepared', chineseReceipt.diagnostic)
      await chinesePackages.call('team-collaboration', { action: 'context.load', requestId: 'chinese-trial-context', expectedAuthority: trialAuthority }, trialAuthority)
      const chineseLocator = { ...trialLocator, requestId: 'chinese-trial-context', source: { ...trialLocator.source, owner: chinesePlan.owner } }
      const chineseBound = await chinesePackages.entry({ ...chineseLocator, operation: 'bind' }, trialAuthority) as { materials: ContextPackageManifest['materials'] }
      const deliveredTexts = new Map<string, string>()
      for (const material of chineseBound.materials) {
        await a.rejects(chinesePackages.entry({ ...chineseLocator, operation: 'confirm' }, trialAuthority), /acknowledge every page/)
        let acknowledgedToken: string | undefined, delivered = ''
        for (;;) {
          const page = await chinesePackages.entry({ ...chineseLocator, operation: 'read', materialId: material.id, ...(acknowledgedToken ? { acknowledgedToken } : {}) }, trialAuthority) as { text?: string; localFile?: string; sha256?: string; acknowledge?: string; complete: boolean }
          if (page.complete) break
          await a.rejects(chinesePackages.entry({ ...chineseLocator, operation: 'confirm' }, trialAuthority), /acknowledge every page/)
          if (material.id === 'trial-file-0') { a.equal(page.sha256, chineseBinaryFile.sha256); a.deepEqual(await readFile(page.localFile!), chineseBinary) }
          else delivered += page.text
          acknowledgedToken = page.acknowledge
        }
        deliveredTexts.set(material.id, delivered)
      }
      a.deepEqual(JSON.parse(deliveredTexts.get('trial-basis')!), chineseBasis)
      for (const [index, expected] of chineseTexts.entries()) a.equal(deliveredTexts.get(`trial-text-${index}`), expected)
      const chineseConfirmed = await chinesePackages.entry({ ...chineseLocator, operation: 'confirm' }, trialAuthority) as { context: string; loadingEvidence: string }
      a.equal(chineseConfirmed.context, 'loaded'); a.equal(chineseConfirmed.loadingEvidence, 'business-cli-read-confirmation')
      a.deepEqual((await task({ contractVersion: 1, action: 'task.template.get', scope: fixedTrialScope })).template.trialBasis, trialBasis)

      a.equal((await call('team-collaboration-server', { ...prepareTrial, requestId: 'different-trial-directory', directory: { ...fixedDirectory, bindingId: 'other' } }, owner.accessToken)).status, 409)
      const unboundView = await task({ contractVersion: 1, action: 'node.context.get', scope: { ...trialScope, nodeId: 'trial-node' } })
      const unboundLink = { ...trialScope, nodeId: 'trial-node', linkId: randomUUID() }
      a.equal((await call('team-collaboration-server', { ...prepareTrial, scope: unboundLink, requestId: 'unbound-trial-context' }, owner.accessToken)).status, 409)
      const publicBeforeRelation = await task({ contractVersion: 1, action: 'task.view.get', scope: materialScope }, viewer.accessToken)
      await task(relation('task.relation.add', trialId, 'trial-relation'), member.accessToken)
      const privateRelations = await call('team-collaboration-server', { contractVersion: 1, action: 'task.relation.list', scope: materialScope, input: { limit: 10 } }, viewer.accessToken)
      a.equal(privateRelations.status, 404); a.equal(JSON.stringify(privateRelations.body).includes(trialId), false); a.equal(JSON.stringify(privateRelations.body).includes('Private trial target'), false)
      const publicChanges = await task({ contractVersion: 1, action: 'task.changes.list', scope: materialScope, input: { limit: 100, cursor: publicBeforeRelation.snapshotCursor } }, viewer.accessToken)
      a.equal(JSON.stringify(publicChanges).includes(trialId), false); a.equal(JSON.stringify(publicChanges).includes('Private trial target'), false)
      a.ok(publicChanges.changes.some((change: any) => change.kind === 'task.relation.add' && change.reference.relationChanged === true))
      a.equal((await task(relation('task.relation.remove', trialId, 'remove-trial-relation'), member.accessToken)).effect, 'removed')
      const concurrentBefore=await task({contractVersion:1,action:'task.view.get',scope:{projectId,taskId}}),concurrentNode=concurrentBefore.nodes[0],concurrentWrites:Array<{command:any;token:string}>=[],measurements:unknown[]=[]
      for(const [batch,reads,writes] of [['twenty-reads',20,0],['twenty-writes',0,20],['mixed-forty',20,20]] as const){
        const requests=Array.from({length:reads+writes},(_,index)=>{
          const actor=index%2===0?owner:member,write=index>=reads,entryId=`http-${batch}-${index}`
          const command=write?{contractVersion:1,action:'progress.append',scope:{projectId,taskId,nodeId:concurrentNode.nodeId},operationId:entryId,input:{entryId,roundId:concurrentNode.round.roundId,text:entryId,requirementRevision:concurrentBefore.task.requirementRevision,flowRevision:concurrentBefore.task.flowRevision}}:{contractVersion:1,action:'task.summary.get',scope:{projectId,taskId}}
          if(write)concurrentWrites.push({command,token:actor.accessToken})
          return{command,token:actor.accessToken}
        })
        const started=performance.now(),responses=await Promise.all(requests.map(async request=>{const at=performance.now(),response=await call('team-collaboration-server',request.command,request.token);return{...response,elapsedMs:performance.now()-at}}))
        for(const response of responses){a.equal(response.status,200,`${batch}: ${JSON.stringify(response.body)}`);a.ok(response.elapsedMs<25000,'each request finishes within the public caller budget')}
        measurements.push({batch,reads,writes,passed:responses.length,elapsedMs:performance.now()-started,maxRequestMs:Math.max(...responses.map(response=>response.elapsedMs))})
      }
      for(const {command,token} of concurrentWrites){
        const original=await task({contractVersion:1,action:'operation.get',scope:{projectId},input:{operationId:command.operationId}},token)
        a.deepEqual(await task(command,token),original)
        const content=await task({contractVersion:1,action:'content.get',scope:{projectId,taskId},input:{kind:'progress',id:command.input.entryId,version:1}},token)
        a.equal(content.content.body.text,command.input.entryId)
      }
      const concurrentAfter=await task({contractVersion:1,action:'task.view.get',scope:{projectId,taskId}})
      a.equal(concurrentAfter.task.revision,concurrentBefore.task.revision);a.equal(concurrentAfter.task.status,concurrentBefore.task.status);a.deepEqual(concurrentAfter.nodes,concurrentBefore.nodes)
      if(process.env.ICODE_TASK_CONCURRENCY_ARTIFACT_DIR)await writeFile(join(process.env.ICODE_TASK_CONCURRENCY_ARTIFACT_DIR,'http-concurrency.json'),JSON.stringify({runtime:process.version,pluginDatabaseCeiling:16,authenticationCapacity:8,taskRequestCapacity:6,measurements},null,2))
      await task({ action: 'task.session.unlink', scope, operationId: 'unlink-project-session' })
      a.equal((await download(member.accessToken)).status,200,'unlinking a task leaves project history readable')

      const p14TaskId = randomUUID()
      await task({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: p14TaskId },
        operationId: 'p14-task-create',
        input: { title: 'P1 #4 auto/batch link lifecycle', goal: 'Verify unlink & revoke', completionCriteria: 'Unlinked and revoked', ownerId: owner.userId },
      }, owner.accessToken)

      const autoImmStream = 'p14-auto-imm-stream'
      await ok('data-platform-server', {
        scope: { kind: 'personal-session', sessionSpaceId: `space-${autoImmStream}` },
        bindingId: `personal-${autoImmStream}`,
        scopeRevision: 1,
        action: 'shared-session.source.register',
        operationId: 'p14-reg-auto-imm',
        streamId: autoImmStream,
        title: 'P1 #4 Immediate Auto-Link Session',
        identity: { adapterId: 'agy', instanceId: 'host-dev', nativeSessionId: 'p14-native-auto-imm', workspaceId: 'ws-p14-1' },
      }, owner.accessToken)
      const autoImmIdx = await ok('session-management-server', {
        action: 'shared-session.index.upsert',
        streamId: autoImmStream,
        adapterId: 'agy',
        tool: 'agy',
        title: 'P1 #4 Immediate Auto-Link Session',
        text: sessionText([
          { turnId: 't1', turnNumber: 1, role: 'user', content: 'Immediate auto-link prompt', createdAt: '2026-12-18T10:00:00.000Z' },
          { turnId: 't2', turnNumber: 2, role: 'assistant', content: 'Immediate auto-link response', createdAt: '2026-12-18T10:01:00.000Z' },
        ]),
        projectAttribution: { projectId },
      }, owner.accessToken) as { projectSessionId: string }

      const autoImmLink = await task({
        action: 'task.session.auto-link',
        scope: { projectId, taskId: p14TaskId },
        adapterId: 'agy',
        nativeSessionId: 'p14-native-auto-imm',
        trigger: 'progress.append',
      }, owner.accessToken) as { outcome: string; linkId: string; sessionId: string }
      a.equal(autoImmLink.outcome, 'linked')
      a.equal(autoImmLink.sessionId, autoImmIdx.projectSessionId)

      const listAfterAutoImm = await task({ action: 'task.session.list', scope: { projectId, taskId: p14TaskId }, after: '' }, owner.accessToken) as { sessions: Array<{ scope: { linkId: string }; projectSessionId: string }> }
      a.ok(listAfterAutoImm.sessions.some(s => s.scope.linkId === autoImmLink.linkId && s.projectSessionId === autoImmIdx.projectSessionId), 'immediate auto-link must appear in task.session.list')
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: autoImmIdx.projectSessionId }, owner.accessToken) as { revoked: boolean }).revoked, false)

      await task({ action: 'task.session.unlink', scope: { projectId, taskId: p14TaskId, linkId: autoImmLink.linkId }, operationId: 'p14-unlink-auto-imm' }, owner.accessToken)
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: autoImmIdx.projectSessionId }, owner.accessToken) as { revoked: boolean }).revoked, true, 'session must be revocable after unlinking immediate auto-link')

      const batchStream = 'p14-batch-stream'
      await ok('data-platform-server', {
        scope: { kind: 'personal-session', sessionSpaceId: `space-${batchStream}` },
        bindingId: `personal-${batchStream}`,
        scopeRevision: 1,
        action: 'shared-session.source.register',
        operationId: 'p14-reg-batch',
        streamId: batchStream,
        title: 'P1 #4 Batch-Link Session',
        identity: { adapterId: 'codex', instanceId: 'host-dev', nativeSessionId: 'p14-native-batch', workspaceId: 'ws-p14-2' },
      }, owner.accessToken)
      const batchIdx = await ok('session-management-server', {
        action: 'shared-session.index.upsert',
        streamId: batchStream,
        adapterId: 'codex',
        tool: 'codex',
        title: 'P1 #4 Batch-Link Session',
        text: sessionText([
          { turnId: 't1', turnNumber: 1, role: 'user', content: 'Batch-link prompt', createdAt: '2026-12-18T10:10:00.000Z' },
          { turnId: 't2', turnNumber: 2, role: 'assistant', content: 'Batch-link response', createdAt: '2026-12-18T10:11:00.000Z' },
        ]),
        projectAttribution: { projectId },
      }, owner.accessToken) as { projectSessionId: string }

      const batchRes = await task({
        action: 'task.session.batch-link',
        projectId,
        links: [{ taskId: p14TaskId, sessionId: batchIdx.projectSessionId }],
      }, owner.accessToken) as { linked: number; items: Array<{ status: string; linkId: string; sessionId: string }> }
      a.equal(batchRes.linked, 1)
      const batchLinkId = batchRes.items[0]!.linkId
      const listAfterBatch = await task({ action: 'task.session.list', scope: { projectId, taskId: p14TaskId }, after: '' }, owner.accessToken) as { sessions: Array<{ scope: { linkId: string }; projectSessionId: string }> }
      a.ok(listAfterBatch.sessions.some(s => s.scope.linkId === batchLinkId && s.projectSessionId === batchIdx.projectSessionId), 'batch-link must appear in task.session.list')
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: batchIdx.projectSessionId }, owner.accessToken) as { revoked: boolean }).revoked, false)

      await task({ action: 'task.session.unlink', scope: { projectId, taskId: p14TaskId, linkId: batchLinkId }, operationId: 'p14-unlink-batch' }, owner.accessToken)
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: batchIdx.projectSessionId }, owner.accessToken) as { revoked: boolean }).revoked, true, 'session must be revocable after unlinking batch-link')

      const p14PendingLink = await task({
        action: 'task.session.auto-link',
        scope: { projectId, taskId: p14TaskId },
        adapterId: 'agy',
        nativeSessionId: 'p14-native-pending',
        trigger: 'task.create',
      }, owner.accessToken) as { outcome: string; linkId: string }
      a.equal(p14PendingLink.outcome, 'pending')

      const pendingStream = 'p14-pending-stream'
      await ok('data-platform-server', {
        scope: { kind: 'personal-session', sessionSpaceId: `space-${pendingStream}` },
        bindingId: `personal-${pendingStream}`,
        scopeRevision: 1,
        action: 'shared-session.source.register',
        operationId: 'p14-reg-pending',
        streamId: pendingStream,
        title: 'P1 #4 Pending-Then-Reconciled Session',
        identity: { adapterId: 'agy', instanceId: 'host-dev', nativeSessionId: 'p14-native-pending', workspaceId: 'ws-p14-3' },
      }, owner.accessToken)
      const pendingIdx = await ok('session-management-server', {
        action: 'shared-session.index.upsert',
        streamId: pendingStream,
        adapterId: 'agy',
        tool: 'agy',
        title: 'P1 #4 Pending-Then-Reconciled Session',
        text: sessionText([
          { turnId: 't1', turnNumber: 1, role: 'user', content: 'Pending link prompt', createdAt: '2026-12-18T10:20:00.000Z' },
          { turnId: 't2', turnNumber: 2, role: 'assistant', content: 'Pending link response', createdAt: '2026-12-18T10:21:00.000Z' },
        ]),
        projectAttribution: { projectId },
      }, owner.accessToken) as { projectSessionId: string }

      const listAfterReconcile = await task({ action: 'task.session.list', scope: { projectId, taskId: p14TaskId }, after: '' }, owner.accessToken) as { sessions: Array<{ scope: { linkId: string }; projectSessionId: string }> }
      a.ok(listAfterReconcile.sessions.some(s => s.scope.linkId === p14PendingLink.linkId && s.projectSessionId === pendingIdx.projectSessionId), 'reconciled pending auto-link must materialize in task.session.list')
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: pendingIdx.projectSessionId }, owner.accessToken) as { revoked: boolean }).revoked, false)

      await task({ action: 'task.session.unlink', scope: { projectId, taskId: p14TaskId, linkId: p14PendingLink.linkId }, operationId: 'p14-unlink-pending' }, owner.accessToken)
      const listAfterPendingUnlink = await task({ action: 'task.session.list', scope: { projectId, taskId: p14TaskId }, after: '' }, owner.accessToken) as { sessions: unknown[] }
      a.equal(listAfterPendingUnlink.sessions.length, 0, 'detached pending link must never resurrect on subsequent list')
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: pendingIdx.projectSessionId }, owner.accessToken) as { revoked: boolean }).revoked, true, 'session must be revocable after unlinking reconciled pending link')

      const dedupStream = 'p14-dedup-stream'
      await ok('data-platform-server', {
        scope: { kind: 'personal-session', sessionSpaceId: `space-${dedupStream}` },
        bindingId: `personal-${dedupStream}`,
        scopeRevision: 1,
        action: 'shared-session.source.register',
        operationId: 'p14-reg-dedup',
        streamId: dedupStream,
        title: 'P1 #4 Dedup & TextIndex Session',
        identity: { adapterId: 'agy', instanceId: 'host-dev', nativeSessionId: 'p14-native-dedup', workspaceId: 'ws-p14-4' },
      }, owner.accessToken)
      const dedupIdx = await ok('session-management-server', {
        action: 'shared-session.index.upsert',
        streamId: dedupStream,
        adapterId: 'agy',
        tool: 'agy',
        title: 'P1 #4 Dedup & TextIndex Session',
        text: sessionText([
          { turnId: 't1', turnNumber: 1, role: 'user', content: 'Dedup link prompt', createdAt: '2026-12-18T10:30:00.000Z' },
          { turnId: 't2', turnNumber: 2, role: 'assistant', content: 'Dedup link response', createdAt: '2026-12-18T10:31:00.000Z' },
        ]),
        projectAttribution: { projectId },
      }, owner.accessToken) as { projectSessionId: string }

      const psList = await ok('session-management-server', { action: 'project-session.list', projectId, limit: 50 }, owner.accessToken) as { sessions: Array<{ sessionId: string; hasTextIndex?: boolean }> }
      const listedDedup = psList.sessions.find(s => s.sessionId === dedupIdx.projectSessionId)
      a.equal(listedDedup?.hasTextIndex, true, 'project-session.list must populate hasTextIndex for text-only sessions')

      const firstAuto = await task({
        action: 'task.session.auto-link',
        scope: { projectId, taskId: p14TaskId },
        adapterId: 'agy',
        nativeSessionId: 'p14-native-dedup',
        trigger: 'progress.append',
      }, owner.accessToken) as { linkId: string }
      await task({ action: 'task.session.unlink', scope: { projectId, taskId: p14TaskId, linkId: firstAuto.linkId }, operationId: 'p14-unlink-dedup-1' }, owner.accessToken)
      const secondAuto = await task({
        action: 'task.session.auto-link',
        scope: { projectId, taskId: p14TaskId },
        adapterId: 'agy',
        nativeSessionId: 'p14-native-dedup',
        trigger: 'progress.append',
      }, owner.accessToken) as { linkId: string }
      const thirdAuto = await task({
        action: 'task.session.auto-link',
        scope: { projectId, taskId: p14TaskId },
        adapterId: 'agy',
        nativeSessionId: 'p14-native-dedup',
        trigger: 'progress.append',
      }, owner.accessToken) as { linkId: string }
      a.equal(thirdAuto.linkId, secondAuto.linkId, 'repeated auto-link after unlink must reuse the active linkId instead of creating duplicate links')
      const listAfterDedup = await task({ action: 'task.session.list', scope: { projectId, taskId: p14TaskId }, after: '' }, owner.accessToken) as { sessions: Array<{ scope: { linkId: string }; hasTextIndex?: boolean; canContinue?: boolean }> }
      a.equal(listAfterDedup.sessions.length, 1)
      a.equal(listAfterDedup.sessions[0]!.hasTextIndex, true, 'task.session.list must expose hasTextIndex for linked text-only sessions')
      a.equal(listAfterDedup.sessions[0]!.canContinue, true, 'task.session.list must expose canContinue=true for linked text-only sessions')
      await task({ action: 'task.session.unlink', scope: { projectId, taskId: p14TaskId, linkId: secondAuto.linkId }, operationId: 'p14-unlink-dedup-2' }, owner.accessToken)

      const batchOpId = 'p14-batch-idempotent-op'
      const batchCall1 = await task({
        action: 'task.session.batch-link',
        projectId,
        operationId: batchOpId,
        links: [{ taskId: p14TaskId, sessionId: dedupIdx.projectSessionId }],
      }, owner.accessToken) as { linked: number; items: Array<{ linkId: string }> }
      const batchCall2 = await task({
        action: 'task.session.batch-link',
        projectId,
        operationId: batchOpId,
        links: [{ taskId: p14TaskId, sessionId: dedupIdx.projectSessionId }],
      }, owner.accessToken) as { linked: number; items: Array<{ linkId: string }> }
      a.deepEqual(batchCall2, batchCall1, 'replaying batch-link with identical operationId must return cached receipt')
      a.equal((await call('team-collaboration-server', {
        action: 'task.session.batch-link',
        projectId,
        operationId: batchOpId,
        links: [{ taskId: p14TaskId, adapterId: 'agy', nativeSessionId: 'different-native-id' }],
      }, owner.accessToken)).status, 409, 'reusing batch-link operationId with different payload must fail 409')
      await task({ action: 'task.session.unlink', scope: { projectId, taskId: p14TaskId, linkId: batchCall1.items[0]!.linkId }, operationId: 'p14-unlink-batch-idemp' }, owner.accessToken)
      a.equal((await ok('session-management-server', { action: 'project-session.revoke', projectId, sessionId: dedupIdx.projectSessionId }, owner.accessToken) as { revoked: boolean }).revoked, true)
      await ok('team-groups-server', { action: 'remove-member', groupId: team.id, userId: member.userId }, owner.accessToken)
      a.equal((await call('team-collaboration-server',{action:'task.session.list',scope:{projectId,taskId,nodeId},after:''},member.accessToken)).status,403)
      a.equal((await call('team-collaboration-server', { action: 'project.work.context', projectId, selection: projectSelection }, member.accessToken)).status, 403)
      a.equal((await call('team-collaboration-server', { action: 'project.work.context', projectId, selection: { ...projectSelection, objects: [{ kind: 'task', id: taskId, revision: view.task.revision }] } }, member.accessToken)).status, 403)
      a.equal((await call('team-collaboration-server', { contractVersion: 1, action: 'node.context.get', scope: { projectId, taskId, nodeId } }, member.accessToken)).status, 403)
      const revokedUpload = await uploadFile(pendingReference, member.accessToken, Buffer.from('test')); a.equal(revokedUpload.status, 403); await revokedUpload.body?.cancel()
      a.equal((await call('team-collaboration-server', materialCommand('task.material.complete', { materialId: 'revoked-evidence', version: 1 }, 'revoked-complete'), member.accessToken)).status, 403)
      a.equal((await call('team-collaboration-server', materialCommand('task.material.publish', { materialId: 'revoked-evidence', version: 1 }, 'revoked-publish'), member.accessToken)).status, 403)
      const revoked = await download(member.accessToken); a.equal(revoked.status, 403);
      a.equal((await call('team-collaboration-server', { action: 'task.continuation.get', projectId, requestId: 'continue-one' }, member.accessToken)).status, 403)
      a.equal((await call('data-platform-server', { ...sharedContext, action: 'shared-session.binding.get' }, owner.accessToken)).status, 200, 'project owner reads storage without a task peer')
      a.equal((await call('data-platform-server', { action: 'status' }, owner.accessToken)).status, 200, 'analytics and task sharing use the host database together')
    })
  } finally {
    await realNative?.dispose()
    await app?.close()
    if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`)
    await admin.end(); await rm(root, { recursive: true, force: true })
  }
})
