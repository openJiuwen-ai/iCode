// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators, testPgOptions, trackPoolShutdown } from '../../../../engineering/testing/service-pg.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { ServerBundleHost } from '../../../../framework/service/business-host/src/host/host.js'
import { PluginDatabaseGateway, defaultPluginDatabaseLimits } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import type { StorageProvider } from '../../../../framework/service/business-host/src/object-storage/contracts.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { ContentRequests, streamStoredContent, uploadStoredContent } from '../../../../framework/shared/http/content-stream.js'
import { contentUploadReferenceHeader } from '../../../../framework/shared/plugin-contracts/content-stream.js'
import { packAccountAccess } from '../../../foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { uploadTaskMaterial } from '../../../domain/team-collaboration/src/client/task-materials.js'
import { executeDeliveryCli } from '../../../domain/team-collaboration/src/client/delivery-cli.js'
import type { DeliveryTask, OperationReceipt, UploadedArtifact } from '../../../domain/team-collaboration/contracts/contract.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'

flowTest('retired project task write routes reject writes without creating legacy lifecycle records', { category: 'business', timeout: 120000 }, async flow => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'delivery-project-host-'))
  const databaseName = `delivery_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const records: TelemetryRecord[] = []
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  const witness = bindObservedOperation(flow, () => records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { shared: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  let created = false
  try {
    await witness.checkpoint('shared', async (a: Assertions) => {
      await admin.query(`CREATE DATABASE "${databaseName}"`); created = true
      const pgUrl = new URL(testPgOptions().url); pgUrl.pathname = `/${databaseName}`
      const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
      app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: { url: pgUrl.href, maxConnections: 2 },
        githubApp: { tokenEncryptionKey: 'delivery-host-test-only' }, recordTelemetry: record => records.push(record),
        objectStorage: { schemaVersion: 1, stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'delivery-host-test/' } }, bindings: {
          'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
          'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
        } },
      })
      const call = async <T>(componentId: string, input: unknown, token?: string): Promise<{ status: number; body: T }> => {
        const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
        const response: Response = await fetch(`${app!.url}/business/${componentId}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
        return { status: response.status, body: await response.json() as T }
      }
      const ok = async <T>(component: string, input: unknown, token?: string): Promise<T> => {
        const response = await call<T>(component, input, token); a.equal(response.status, 200, JSON.stringify(response.body)); return response.body
      }
      const packs = [
        ['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService], ['project-management-server', packProjectManagementService],
        ['team-collaboration-server', packTeamCollaborationService],
      ] as const
      for (const [componentId, pack] of packs) {
        const version = componentId === 'account-access-server' ? '4.0.15' : componentId === 'team-groups-server' ? '2.0.4' : '1.2.0'
        const file = join(root, `${componentId}.json`); await pack(version, file)
        const bytes = await readFile(file), artifact = JSON.parse(bytes.toString()) as { dependencies?: unknown; hostApi: string }
        const release = { componentId, version, dependencies: artifact.dependencies, hostApi: artifact.hostApi, publisher: 'test', type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
        const response: Response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        a.equal(response.status, 200, await response.text())
      }
      const register = (name: string) => ok<{ userId: string; accessToken: string }>('account-access-server', { action: 'register', username: name, password: `${name}-password` })
      const owner = await register('delivery-owner'), alice = await register('delivery-alice'), bob = await register('delivery-bob'), outsider = await register('delivery-outsider')
      await configureGroupAdministrators(app.url, 'management', [owner.userId])
      const team = await ok<{ id: string }>('team-groups-server', { action: 'create', name: 'Shared delivery' }, owner.accessToken)
      for (const member of [alice, bob]) {
        await ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)
      }
      const projectId = randomUUID()
      await ok('project-management-server', { action: 'project.create', projectId, teamId: team.id, operationId: 'project-create', definition: { name: 'Delivery project', description: '', businessOwnerId: owner.userId, visibility: 'team', repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/Example-Org/Sample-Project.git', identity: 'github.com/Example-Org/Sample-Project' }, resources: [] } }, owner.accessToken)
      const retired = [
        { action: 'mission.create', projectId, missionId: randomUUID(), operationId: 'mission-create' },
        { action: 'mission.discussion.adopt', projectId, operationId: 'mission-adopt' },
        { action: 'mission.progress.add', projectId, operationId: 'mission-progress' },
        { action: 'delivery.task.form', projectId, operationId: 'delivery-form' },
        { action: 'delivery.task.create', projectId, operationId: 'delivery-create' },
        { action: 'delivery.legacy.import', projectId, operationId: 'delivery-import' },
        { action: 'result.submit', projectId, operationId: 'result-submit' },
        { action: 'result.confirm', projectId, operationId: 'result-confirm' },
      ]
      for (const input of retired) {
        const response = await call<{ error: string }>('team-collaboration-server', input, owner.accessToken)
        a.equal(response.status, 400); a.match(response.body.error, /replaced by the unified task contract/)
      }
      const project = await witness.run(() => ok<{ project: { projectId: string } }>('project-management-server', { action: 'project.get', projectId }, owner.accessToken))
      a.equal(project.project.projectId, projectId)
      a.equal((await call('team-collaboration-server', { action: 'mission.list', projectId, limit: 10 }, owner.accessToken)).status, 400)
      const check = new Pool({ connectionString: pgUrl.href, max: 1 })
      try {
        const legacy = await check.query<{ count: string }>('SELECT count(*)::text AS count FROM team_collaboration.tasks WHERE project_id=$1', [projectId])
        const missions = await check.query<{ count: string }>('SELECT count(*)::text AS count FROM team_collaboration.missions WHERE project_id=$1', [projectId])
        a.equal(legacy.rows[0].count, '0'); a.equal(missions.rows[0].count, '0')
      } finally { await check.end() }
    })
  } finally {
    await app?.close()
    if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`)
    await admin.end(); await rm(root, { recursive: true, force: true })
  }
})

flowTest('team-collaboration CLI task material upload and delivery artifact upload/download relay through Business Host contentStream', { category: 'business', timeout: 120000 }, async flow => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'collab-content-stream-host-'))
  const databaseName = `collab_stream_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const records: TelemetryRecord[] = []
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let created = false
  const clientCarrier = observedTestContext('collab-content-stream-client')
  const witness = bindObservedOperation(flow, () => records, {
    name: 'service.http.request',
    componentId: 'teams-business-host',
    terminal: 'ok',
    checkpoints: { uploaded: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  try {
    await witness.checkpoint('uploaded', async (a: Assertions) => {
      await admin.query(`CREATE DATABASE "${databaseName}"`); created = true
      const pgUrl = new URL(testPgOptions().url); pgUrl.pathname = `/${databaseName}`
      const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
      app = await createBusinessHost({
        dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server',
        pg: { url: pgUrl.href, maxConnections: 4 }, recordTelemetry: record => records.push(record),
        objectStorage: {
          schemaVersion: 1,
          stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'collab-stream-test/' } },
          bindings: {
            'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
            'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
          },
        },
      })
      const call = async <T>(componentId: string, input: unknown, token?: string): Promise<{ status: number; body: T }> => {
        const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
        const response = await fetch(`${app!.url}/business/${componentId}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
        return { status: response.status, body: await response.json() as T }
      }
      const ok = async <T>(component: string, input: unknown, token?: string): Promise<T> => {
        const response = await call<T>(component, input, token); a.equal(response.status, 200, JSON.stringify(response.body)); return response.body
      }
      const packs = [
        ['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService],
        ['project-management-server', packProjectManagementService], ['collaboration-workflow-server', packCollaborationWorkflowService],
        ['team-collaboration-server', packTeamCollaborationService],
      ] as const
      for (const [componentId, pack] of packs) {
        const version = componentId === 'account-access-server' ? '4.0.15' : componentId === 'team-groups-server' ? '2.0.4' : '1.2.0'
        const file = join(root, `${componentId}.json`); await pack(version, file)
        const bytes = await readFile(file), artifact = JSON.parse(bytes.toString()) as { dependencies?: unknown; hostApi: string }
        const release = { componentId, version, dependencies: artifact.dependencies, hostApi: artifact.hostApi, publisher: 'test', type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
        const response: Response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        a.equal(response.status, 200, await response.text())
      }
      const register = (name: string) => ok<{ userId: string; accessToken: string; refreshToken: string; accessExpiresAt?: number }>('account-access-server', { action: 'register', username: name, password: `${name}-password` })
      const owner = await register('stream-owner'), alice = await register('stream-alice'), outsider = await register('stream-outsider')
      await configureGroupAdministrators(app.url, 'management', [owner.userId])
      const team = await ok<{ id: string }>('team-groups-server', { action: 'create', name: 'Stream team' }, owner.accessToken)
      await ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: alice.userId }, owner.accessToken)
      const projectId = randomUUID()
      await ok('project-management-server', { action: 'project.create', projectId, teamId: team.id, operationId: 'stream-project-create', definition: { name: 'Stream project', description: '', businessOwnerId: owner.userId, visibility: 'team', repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/Example-Org/Sample-Project.git', identity: 'github.com/Example-Org/Sample-Project' }, resources: [] } }, owner.accessToken)

      const accountDir = join(root, 'account-client'); await mkdir(accountDir)
      await writeFile(join(accountDir, 'session.json'), JSON.stringify({ businessUrl: app.url, username: 'stream-alice', session: { userId: alice.userId, accessToken: alice.accessToken, refreshToken: alice.refreshToken, ...(alice.accessExpiresAt ? { accessExpiresAt: alice.accessExpiresAt } : {}) } }))
      const packedAccount = await packAccountAccess('1.0.0', join(root, 'account-client.json'))
      const accountModule = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(packedAccount.files['business.js']!).toString('base64')}`)
      await clientCarrier.context.plugin(accountModule.default, { dataDir: accountDir, businessUrl: app.url })
      const accountClient = clientCarrier.context.get('account-access') as { call(input: unknown, peer?: unknown, caller?: unknown, ctx?: unknown): Promise<unknown> }
      const callPlugin: CallClientPlugin = (componentId, input) => {
        if (componentId !== 'account-access') throw new Error(`unexpected plugin ${componentId}`)
        return accountClient.call(input, undefined, { componentId: 'team-collaboration' })
      }

      const taskId = randomUUID(), scope = { projectId, taskId }
      await ok('team-collaboration-server', { contractVersion: 1, action: 'task.create', scope, operationId: 'stream-task-create', input: { title: 'Stream task', goal: 'Upload via contentStream', completionCriteria: 'Verified' } }, owner.accessToken)
      const materialBytes = Buffer.alloc(1536 * 1024, 0x4b), materialFile = join(root, 'cli-material.bin')
      await writeFile(materialFile, materialBytes)
      const forwardMaterial = async (command: unknown) => {
        const result = await callPlugin('account-access', { action: 'invoke', componentId: 'team-collaboration-server', input: command, timeoutMs: 25_000 })
        if ((command as { action?: string }).action === 'task.material.prepare') a.equal('upload' in (result as Record<string, unknown>), false, 'prepare must not return raw OBS upload access')
        return result
      }
      const uploadInput = { scope, materialId: 'cli-evidence', version: 1, operationId: 'cli-upload-1', path: materialFile, contentType: 'application/octet-stream' }
      const uploaded = await uploadTaskMaterial(clientCarrier.context, uploadInput, forwardMaterial, callPlugin)
      a.equal(uploaded.transfer, 'uploaded')
      a.equal(uploaded.material.state, 'upload-pending')
      const replayed = await uploadTaskMaterial(clientCarrier.context, uploadInput, forwardMaterial, callPlugin)
      a.equal(replayed.transfer, 'already-present', 'create-only 409 from Business Host maps to already-present')
      const completed = await ok<{ material: { state: string } }>('team-collaboration-server', { contractVersion: 1, action: 'task.material.complete', scope, operationId: 'cli-complete-1', input: { materialId: 'cli-evidence', version: 1 } }, alice.accessToken)
      a.equal(completed.material.state, 'ready')
      const published = await witness.run(() => ok<{ material: { state: string } }>('team-collaboration-server', { contractVersion: 1, action: 'task.material.publish', scope, operationId: 'cli-publish-1', input: { materialId: 'cli-evidence', version: 1 } }, alice.accessToken))
      a.ok(records.some(record => record.name === 'service.content.upload.plan'), 'Business Host must emit service.content.upload.plan during CLI content.transfer.upload')
      a.ok(records.some(record => record.name === 'service.content.uploaded'), 'Business Host must emit service.content.uploaded during CLI contentStream upload')
      a.equal(published.material.state, 'published')

      const deliveryTaskId = randomUUID(), artifactId = 'delivery-artifact-1'
      const artifactBytes = Buffer.from('delivery artifact streamed through host'), artifactDigest = createHash('sha256').update(artifactBytes).digest('hex')
      const artifactFile = join(root, 'delivery-proof.txt'); await writeFile(artifactFile, artifactBytes)
      const createdAt = new Date().toISOString()
      const pendingArtifact: UploadedArtifact = { kind: 'upload', artifactId, nodeId: 'code', actorId: alice.userId, name: 'delivery-proof.txt', contentType: 'text/plain', sizeBytes: artifactBytes.length, digest: artifactDigest, digestSource: 'uploader', uploadCondition: 'create-only', state: 'upload-pending', createdAt }
      const publication = { provider: 'collaboration-workflow', kind: 'template', id: 'dev', version: '1', digest: 'a'.repeat(64) }
      const deliveryTask: DeliveryTask = {
        contractVersion: 1, projectId, taskId: deliveryTaskId, revision: 1,
        agreement: { revision: 1, title: 'Historical delivery', taskType: 'engineering', goal: 'Goal', scope: 'Scope', acceptanceCriteria: ['Done'], ownerId: owner.userId, participantIds: [alice.userId], confirmerIds: [owner.userId] },
        agreementHistory: [],
        workflow: { revision: 1, publication, digest: publication.digest, nodes: [{ nodeId: 'code', title: 'Code', purpose: 'Deliver', specification: { ...publication, kind: 'standard', id: 'code' }, requiredInputIds: [], requiredOutputFields: [], instructions: [] }], edges: [] },
        workflowHistory: [], inputs: [], inputRevision: 1, inputHistory: [], assignments: [],
        nodes: [{ nodeId: 'code', participantIds: [alice.userId], confirmerIds: [owner.userId], assignmentMode: 'task-default', revision: 1, status: 'in-progress', round: 1 }],
        adoptions: [], contributions: [], changes: [], artifacts: [pendingArtifact], results: [], sessions: [], createdAt, updatedAt: createdAt,
      }
      const db = new Pool({ connectionString: pgUrl.href, max: 1 })
      try {
        await db.query('INSERT INTO team_collaboration.tasks (id, workspace_id, project_id, title, status, biz_owner_user_id, delivery) VALUES ($1, NULL, $2, $3, $4, $5, $6)', [deliveryTaskId, projectId, 'Historical delivery', 'running', owner.userId, JSON.stringify(deliveryTask)])
        const deliveryRef = { kind: 'delivery-artifact', projectId, taskId: deliveryTaskId, nodeId: 'code', artifactId }
        const deniedUpload = await fetch(`${app.url}/business/team-collaboration-server/content-upload`, {
          method: 'POST',
          headers: { authorization: `Bearer ${owner.accessToken}`, 'x-icode-content-reference': Buffer.from(JSON.stringify(deliveryRef)).toString('base64url'), 'content-type': 'application/octet-stream' },
          body: artifactBytes,
        })
        a.equal(deniedUpload.status, 403); await deniedUpload.body?.cancel()
        let completedArtifact: UploadedArtifact | undefined
        const forwardDelivery = async (command: { action: string; operationId?: string; projectId: string; taskId?: string; nodeId?: string; artifactId?: string }) => {
          const receipt = (value: unknown): OperationReceipt => ({ contractVersion: 1, operationId: command.operationId!, projectId: command.projectId, taskId: deliveryTaskId, action: command.action, state: 'succeeded', result: value, createdAt })
          if (command.action === 'artifact.upload') return { receipt: receipt({ artifact: pendingArtifact }), artifact: pendingArtifact }
          if (command.action === 'artifact.complete') {
            completedArtifact = { ...pendingArtifact, state: 'uploaded', changeTag: artifactDigest }
            await db.query('UPDATE team_collaboration.tasks SET delivery = $2 WHERE id = $1', [deliveryTaskId, JSON.stringify({ ...deliveryTask, artifacts: [completedArtifact] })])
            return receipt({ artifact: completedArtifact })
          }
          if (command.action === 'artifact.get') return { artifact: completedArtifact!, contentReference: deliveryRef }
          throw new Error(`unexpected delivery action ${command.action}`)
        }
        const cliUpload = await executeDeliveryCli(clientCarrier.context, { action: 'artifact.upload', values: { project: projectId, task: deliveryTaskId, node: 'code', 'operation-id': 'delivery-op-1', file: artifactFile, 'content-type': 'text/plain' } }, forwardDelivery as never, callPlugin)
        a.equal(cliUpload.status, 'ok', JSON.stringify(cliUpload))
        const cliGet = await executeDeliveryCli(clientCarrier.context, { action: 'artifact.get', values: { project: projectId, task: deliveryTaskId, node: 'code', artifact: artifactId } }, forwardDelivery as never, callPlugin)
        a.equal(cliGet.status, 'ok', JSON.stringify(cliGet))
        const downloaded = (cliGet as { status: 'ok'; value: { download: { downloadId: string; path: string; sizeBytes: number; sha256: string } } }).value.download
        a.equal(downloaded.sizeBytes, artifactBytes.length); a.equal(downloaded.sha256, artifactDigest)
        a.deepEqual(await readFile(downloaded.path), artifactBytes)
        await callPlugin('account-access', { action: 'content.release', expectedIdentity: await callPlugin('account-access', { action: 'request-identity' }), downloadId: downloaded.downloadId })
        const deniedDownload = await fetch(`${app.url}/business/team-collaboration-server/content`, {
          method: 'POST', headers: { authorization: `Bearer ${outsider.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: deliveryRef }),
        })
        a.equal(deniedDownload.status, 403); await deniedDownload.body?.cancel()
      } finally { await db.end() }
    })
  } finally {
    await clientCarrier.context.fiber.dispose()
    await app?.close()
    if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`)
    await admin.end(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('Business Host fails fast when team-collaboration-server storage lacks matchChangeTagDownload and relays contentStream on createOnlyUpload: false storage', {
  category: 'harness',
  reason: 'Verifies real packed team-collaboration-server fails fast at Host apply() when provider capabilities omit matchChangeTagDownload, and succeeds end-to-end when matchChangeTagDownload is proved even with createOnlyUpload: false.',
  timeout: 120000,
}, async () => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'collab-capability-host-'))
  const databaseName = `collab_cap_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  let created = false
  const objects = new Map<string, { bytes: Buffer; tag: string; contentType: string }>()
  const storageServer = createServer(async (request, response) => {
    const key = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname.slice(1))
    if (request.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      if (request.headers['if-none-match'] === '*' && objects.has(key)) { response.writeHead(412); response.end(); return }
      const bytes = Buffer.concat(chunks)
      const tag = createHash('sha256').update(bytes).digest('hex')
      objects.set(key, { bytes, tag, contentType: String(request.headers['content-type'] ?? 'application/octet-stream') })
      response.writeHead(200); response.end()
      return
    }
    if (request.method === 'GET') {
      const value = objects.get(key)
      if (!value) { response.writeHead(404); response.end(); return }
      const expected = request.headers['if-match']
      if (expected !== value.tag) { response.writeHead(412); response.end(); return }
      response.writeHead(200, { 'content-length': String(value.bytes.length), 'content-type': value.contentType })
      response.end(value.bytes)
      return
    }
    response.writeHead(405); response.end()
  })
  await new Promise<void>(resolve => storageServer.listen(0, '127.0.0.1', resolve))
  const storageOrigin = `http://127.0.0.1:${(storageServer.address() as { port: number }).port}`
  const makeProvider = (createOnlyUpload: boolean, matchChangeTagDownload: boolean): StorageProvider => ({
    capabilities: { createOnlyUpload, matchChangeTagDownload },
    async ready() {},
    async createUploadAccess(input) {
      if (input.condition?.kind === 'create-only' && !createOnlyUpload) throw Object.assign(new Error('create-only not supported'), { code: 'UNSUPPORTED' })
      const headers: Record<string, string> = { 'content-type': input.contentType, ...(input.condition?.kind === 'create-only' ? { 'if-none-match': '*' } : {}) }
      return { key: input.key, url: `${storageOrigin}/${encodeURIComponent(input.key)}`, method: 'PUT', headers, body: { kind: 'raw' }, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], ...(input.condition ? { condition: input.condition } : {}) }
    },
    async createDownloadAccess(input) {
      if (input.condition?.kind === 'match-change-tag' && !matchChangeTagDownload) throw Object.assign(new Error('conditional download not supported'), { code: 'UNSUPPORTED' })
      const headers: Record<string, string> = input.condition ? { 'if-match': input.condition.changeTag } : {}
      return { key: input.key, url: `${storageOrigin}/${encodeURIComponent(input.key)}`, method: 'GET', headers, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], ...(input.condition ? { condition: input.condition } : {}) }
    },
    async stat(key) {
      const value = objects.get(key)
      return value ? { found: true, sizeBytes: value.bytes.length, changeTag: value.tag, contentType: value.contentType } : { found: false }
    },
    async delete() { throw new Error('delete is not granted') },
    close() {},
  })
  const observed = observedTestContext('collab-capability-gate')
  let hostPool: Pool | undefined
  let closeHostPool: (() => Promise<void>) | undefined
  let databases: PluginDatabaseGateway | undefined
  let gateway: PluginObjectStorageGateway | undefined
  let host: ServerBundleHost | undefined
  let contentRequests: ContentRequests | undefined
  let contentServer: ReturnType<typeof createServer> | undefined
  let failClosedGateway: PluginObjectStorageGateway | undefined
  let failClosedHost: ServerBundleHost | undefined
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true
    const pgUrl = new URL(testPgOptions().url); pgUrl.pathname = `/${databaseName}`
    hostPool = new Pool({ connectionString: pgUrl.href, max: 4 })
    closeHostPool = trackPoolShutdown(hostPool)
    databases = new PluginDatabaseGateway(hostPool, defaultPluginDatabaseLimits, pgUrl.href, () => {})
    const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
    const storageConfig = {
      schemaVersion: 1 as const,
      stores: { obs: { provider: 'huawei-obs' as const, endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'team-files/', credentials: { type: 'ecs-agency' as const, metadataApi: 'openstack' as const } } },
      bindings: {
        'account-access-server': { store: 'obs', permissions: ['upload' as const, 'download' as const, 'stat' as const, 'delete' as const], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
        'team-collaboration-server': { store: 'obs', permissions: ['upload' as const, 'download' as const, 'stat' as const], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
      },
    }
    const applyPacked = async (target: ServerBundleHost, componentId: string, pack: (version: string, file: string) => Promise<unknown>, version: string) => {
      const file = join(root, `${componentId}.json`); await pack(version, file)
      const bytes = await readFile(file), artifact = JSON.parse(bytes.toString()) as { dependencies?: Parameters<ServerBundleHost['apply']>[0]['dependencies']; hostApi: string }
      const release = { componentId, version, dependencies: artifact.dependencies, hostApi: artifact.hostApi, publisher: 'test', type: 'feature' as const, artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
      await target.apply(release, bytes)
    }

    for (const [label, createOnly, matchDownload] of [
      ['missing-match-download', true, false],
      ['missing-both', false, false],
    ] as const) {
      failClosedGateway = new PluginObjectStorageGateway(storageConfig, () => {}, () => makeProvider(createOnly, matchDownload))
      failClosedHost = new ServerBundleHost(observed.context, createServerInstallationServices(join(root, `service-${label}`)), createPluginIsolationObservation, keys.publicKey, undefined, undefined, 15_000, databases, failClosedGateway)
      await applyPacked(failClosedHost, 'account-access-server', packAccountService, '4.0.15')
      await applyPacked(failClosedHost, 'team-groups-server', packTeamGroupsService, '2.0.4')
      await applyPacked(failClosedHost, 'project-management-server', packProjectManagementService, '1.2.0')
      await applyPacked(failClosedHost, 'collaboration-workflow-server', packCollaborationWorkflowService, '1.2.0')
      await checkpoint.rejects(
        applyPacked(failClosedHost, 'team-collaboration-server', packTeamCollaborationService, '1.2.0'),
        error => (error as { code?: string }).code === 'UNSUPPORTED' && /team-collaboration-server/.test(String(error)) && /matchChangeTagDownload/.test(String(error)),
      )
      await failClosedHost.close(); failClosedHost = undefined
      await failClosedGateway.close(); failClosedGateway = undefined
    }

    gateway = new PluginObjectStorageGateway(storageConfig, () => {}, () => makeProvider(false, true))
    host = new ServerBundleHost(observed.context, createServerInstallationServices(join(root, 'service')), createPluginIsolationObservation, keys.publicKey, undefined, undefined, 15_000, databases, gateway)
    await applyPacked(host, 'account-access-server', packAccountService, '4.0.15')
    await applyPacked(host, 'team-groups-server', packTeamGroupsService, '2.0.4')
    await applyPacked(host, 'project-management-server', packProjectManagementService, '1.2.0')
    await applyPacked(host, 'collaboration-workflow-server', packCollaborationWorkflowService, '1.2.0')
    await applyPacked(host, 'team-collaboration-server', packTeamCollaborationService, '1.2.0')
    const owner = await host.callBusiness('account-access-server', 'account-access-server', { action: 'register', username: 'cap-owner', password: 'cap-owner-password' }) as { userId: string; accessToken: string }
    const alice = await host.callBusiness('account-access-server', 'account-access-server', { action: 'register', username: 'cap-alice', password: 'cap-alice-password' }) as { userId: string; accessToken: string }
    await host.configure('team-groups-server', { administratorUserIds: JSON.stringify([owner.userId]) })
    const team = await host.callBusiness('account-access-server', 'team-groups-server', { action: 'create', name: 'Capable OBS team' }, owner.accessToken) as { id: string }
    await host.callBusiness('account-access-server', 'team-groups-server', { action: 'add-member', groupId: team.id, userId: alice.userId }, owner.accessToken)
    const projectId = randomUUID()
    await host.callBusiness('account-access-server', 'project-management-server', { action: 'project.create', projectId, teamId: team.id, operationId: 'cap-project', definition: { name: 'Capable OBS project', description: '', businessOwnerId: owner.userId, visibility: 'team', repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/Example-Org/Sample-Project.git', identity: 'github.com/Example-Org/Sample-Project' }, resources: [] } }, owner.accessToken)

    contentRequests = new ContentRequests()
    contentServer = createServer((request, response) => {
      const token = request.headers.authorization?.replace(/^Bearer /, '') ?? ''
      const isUpload = request.url === '/content-upload'
      void contentRequests!.run(request, response, async (reference, signal) => {
        if (isUpload) {
          await host!.contentUpload('account-access-server', 'team-collaboration-server', reference, token, signal, (descriptor, access, cancel) => uploadStoredContent(descriptor, access, request, cancel))
          response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ uploaded: true }))
        } else {
          await host!.content('account-access-server', 'team-collaboration-server', reference, token, signal, (descriptor, access, cancel) => streamStoredContent(descriptor, access, response, cancel))
        }
      }, isUpload)
    })
    await new Promise<void>(resolve => contentServer!.listen(0, '127.0.0.1', resolve))
    const contentOrigin = `http://127.0.0.1:${(contentServer.address() as { port: number }).port}`

    const taskId = randomUUID(), scope = { projectId, taskId }
    await host.callBusiness('account-access-server', 'team-collaboration-server', { contractVersion: 1, action: 'task.create', scope, operationId: 'cap-task-create', input: { title: 'Capable OBS task', goal: 'Upload with conditional capabilities', completionCriteria: 'Verified' } }, owner.accessToken)
    const materialBytes = Buffer.from('capable-obs-material-body'), materialSha = createHash('sha256').update(materialBytes).digest('hex')
    await host.callBusiness('account-access-server', 'team-collaboration-server', { contractVersion: 1, action: 'task.material.prepare', scope, operationId: 'cap-mat-prepare', input: { materialId: 'mat-1', version: 1, name: 'mat.txt', contentType: 'text/plain', sizeBytes: materialBytes.length, sha256: materialSha } }, alice.accessToken)
    const materialRef = { kind: 'task-material', scope, materialId: 'mat-1', version: 1 }
    const matUpload = await fetch(`${contentOrigin}/content-upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.accessToken}`, [contentUploadReferenceHeader]: Buffer.from(JSON.stringify(materialRef)).toString('base64url'), 'content-length': String(materialBytes.length), 'content-type': 'application/octet-stream' },
      body: materialBytes,
    })
    checkpoint.equal(matUpload.status, 200, await matUpload.clone().text())
    await host.callBusiness('account-access-server', 'team-collaboration-server', { contractVersion: 1, action: 'task.material.complete', scope, operationId: 'cap-mat-complete', input: { materialId: 'mat-1', version: 1 } }, alice.accessToken)
    await host.callBusiness('account-access-server', 'team-collaboration-server', { contractVersion: 1, action: 'task.material.publish', scope, operationId: 'cap-mat-publish', input: { materialId: 'mat-1', version: 1 } }, alice.accessToken)
    const matDownload = await fetch(`${contentOrigin}/content`, { method: 'POST', headers: { authorization: `Bearer ${owner.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: materialRef }) })
    checkpoint.equal(matDownload.status, 200)
    checkpoint.deepEqual(Buffer.from(await matDownload.arrayBuffer()), materialBytes)
  } finally {
    contentRequests?.close()
    if (contentServer) { contentServer.closeAllConnections(); await new Promise<void>(resolve => contentServer!.close(() => resolve())) }
    await failClosedHost?.close(); await failClosedGateway?.close()
    await host?.close(); await gateway?.close()
    await databases?.close(); await closeHostPool?.()
    await observed.context.fiber.dispose()
    storageServer.closeAllConnections(); await new Promise<void>(resolve => storageServer.close(() => resolve()))
    if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`)
    await admin.end(); await rm(root, { recursive: true, force: true })
  }
})
