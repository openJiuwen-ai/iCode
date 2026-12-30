// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { packDataAccess, packDataAccessServer } from '../../../domain/data-access/pack.js'
import { packAccountAccess, packAccountService } from '../../../foundation/account-access/pack.js'
import type { BusinessSession } from '../../../../business/foundation/account-access/src/contract.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { configureGroupAdministrators, resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { dataAccessTestKeys, fixtureEvents, fixtureObjectBytes, seedEvents, signedDataAccessRelease, waitForProjection, provisionDataAccessTestSchema, dropDataAccessTestSchema } from '../../support/data-access/harness.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { Pool } from 'pg'
import { createHash } from 'node:crypto'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import type { SessionObjectRef, SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import type { UploadAccess } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }

flowTest('data-access product list flows from the UI gateway through Core to the Service plugin', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-flow-'))
    await resetPluginStores()
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    const schema = await provisionDataAccessTestSchema(join(root, 'service'), false)
    const business = await createBusinessHost({
      dataDir: join(root, 'service'), publicKey: dataAccessTestKeys.publicKey, token: 'management', callToken: 'trusted-service', authorizerComponentId: 'account-access-server', pg: testPgOptions(),
    })
    let core: Awaited<ReturnType<typeof startCore>> | undefined
    try {
      const applyToService = async (componentId: string, version: string, bytes: Buffer, dependencies?: ComponentDependency[]) => {
        const release = signedDataAccessRelease(componentId, version, bytes, dependencies)
        const applied = await fetch(`${business.url}/components/apply`, {
          method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
          body: JSON.stringify({ release, artifact: bytes.toString('base64') }),
        })
        checkpoint.equal(applied.status, 200, await applied.text())
      }
      const accountServerVersion = declaredVersions.components['account-access-server']
      const groupsServerVersion = declaredVersions.components['team-groups-server']
      const dataServerVersion = declaredVersions.components['data-access-server']
      const accountService = join(root, 'account-server.json')
      await packAccountService(accountServerVersion, accountService)
      await applyToService('account-access-server', accountServerVersion, await readFile(accountService))
      const groupsService = join(root, 'groups-server.json')
      await packTeamGroupsService(groupsServerVersion, groupsService)
      await applyToService('team-groups-server', groupsServerVersion, await readFile(groupsService), JSON.parse(await readFile(groupsService, 'utf8')).dependencies)
      const dataService = join(root, 'data-server.json')
      await packDataAccessServer(dataServerVersion, dataService)
      await applyToService('data-access-server', dataServerVersion, await readFile(dataService), [{ componentId: 'team-groups-server', range: '>=1.3.0-0 <3.0.0-0', initializationActions: [] }, { componentId: 'account-access-server', range: '>=1.0.0-0 <5.0.0-0' }])

      await installClientPlatformFixture(join(root, 'core'), {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
      core = await startCore({ credential: 'local', dataDir: join(root, 'core'), businessUrl: business.url, recordTelemetry: record => records.push(record) })
      const coreHeaders = { authorization: 'Bearer local', 'content-type': 'application/json' }
      const installClient = async (artifact: BundleArtifact) => {
        artifact.manifest.sourceKind ??= 'teams'
        const directory = join(root, `bundle-${artifact.manifest.id}`)
        await mkdir(directory)
        await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
        await Promise.all(Object.entries(artifact.files).map(([name, contents]) => writeFile(join(directory, name), contents)))
        const installed = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/apply`, {
          method: 'POST', headers: coreHeaders, body: JSON.stringify({ manifest: artifact.manifest, artifactPath: directory }),
        })
        checkpoint.equal(installed.status, 200, await installed.text())
      }
      await installClient(await packAccountAccess(declaredVersions.components['account-access'], join(root, 'account-client.json')))
      await installClient(await packDataAccess(declaredVersions.components['data-access'], join(root, 'data-client.json')))

      const callGateway = async (bundle: string, input: unknown) => {
        const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${bundle}/call`, {
          method: 'POST', headers: coreHeaders, body: JSON.stringify(input),
        })
        return { status: response.status, body: await response.json() }
      }

      const unauthenticated = await callGateway('data-access', { action: 'products.list' })
      checkpoint.equal(unauthenticated.status, 400)
      checkpoint.match(String(unauthenticated.body.error), /登录已过期或未登录，请重新登录后重试/, 'login failures must tell users to re-login')

      const registered = await callGateway('account-access', { action: 'register', username: 'owner', password: 'owner-password' })
      checkpoint.equal(registered.status, 200)

      const loggedIn = await fetch(`${business.url}/business/account-access-server/call`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: { action: 'login', username: 'owner', password: 'owner-password' } }),
      })
      const session = await loggedIn.json() as BusinessSession & { error?: string }
      if (loggedIn.status !== 200 || !session.accessToken) throw new Error(`login must return the session token: ${JSON.stringify(session)}`)

      const seededSeqs = await seedEvents(schema, fixtureEvents.map(event =>
        event.type === 'record.upsert' ? { ...event, user_id: session.userId } : event))
      checkpoint.ok(seededSeqs.every(seq => Number.isInteger(seq)), 'seeded events must be assigned a seq by the store')
      await waitForProjection(async () => {
        const counted = await callGateway('data-access', { action: 'items.query', product: 'agent-session' })
        const items = (counted.body as { result?: { items?: unknown[] } }).result?.items
        return Array.isArray(items) ? items.length : 0
      }, fixtureEvents.length, 'flow fixture events must reach the projection')

      const served = await observed.run(() => {
        const headers = { ...coreHeaders }
        traceHeaders(headers)
        return fetch(`http://127.0.0.1:${core!.port}/api/bundles/data-access/call`, {
          method: 'POST', headers, body: JSON.stringify({ action: 'products.list' }),
        })
      })
      checkpoint.equal(served.status, 200)
      checkpoint.deepEqual(await served.json(), {
        result: {
          products: [{
            id: 'agent-session', version: 1, display_name: 'Agent 会话数据',
            description: '每次 Agent 会话的清单、标准化索引、原始对象引用',
            filters: ['started_at', 'team_id', 'user_id', 'session_id', 'repository_identity'],
            schema_ref: 'docs/specs/data-opening.md',
            data_form: 'session-tree', data_origin: 'data-platform',
            stats: { records: 5, objects: 5 },
          }],
        },
      })

      const unknown = await callGateway('data-access', { action: 'pull-tasks.create' })
      checkpoint.equal(unknown.status, 400)
      checkpoint.match(String(unknown.body.error), /unsupported data-access action/)
    } finally {
      delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
      await core?.close()
      await business.close()
      await rm(root, { recursive: true, force: true })
      await dropDataAccessTestSchema(schema)
    }
  })
})

flowTest('data-access consumes the real data-platform ticket contract without a local objects root', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-real-platform-'))
    const envKeys = ['ICODE_DATA_PLATFORM_TRUSTED_SUBJECT',
      'ICODE_DATA_ACCESS_DP_SERVER_URL', 'ICODE_DATA_ACCESS_DP_CALL_TOKEN',
      'ICODE_BUSINESS_PORT', 'ICODE_BUSINESS_CALL_TOKEN', 'ICODE_DATA_ACCESS_SYNC_INTERVAL_MS', 'ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS', 'ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS']
    const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
    let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    let core: Awaited<ReturnType<typeof startCore>> | undefined
    let sql: Pool | undefined
    let failure: unknown
    try {
      await resetPluginStores()
      for (const key of envKeys) delete process.env[key]
      const platformUrl = new URL(testPgOptions().url)
      platformUrl.searchParams.set('options', '-c search_path=data_platform_shared')
      sql = new Pool({ connectionString: platformUrl.toString(), max: 1 })
      process.env.ICODE_BUSINESS_CALL_TOKEN = 'trusted-ticket-service'
      process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '50'
      process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
      process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
      business = await createBusinessHost({ dataDir: join(root, 'service'), publicKey: dataAccessTestKeys.publicKey,
        token: 'management-ticket', callToken: 'trusted-ticket-service', authorizerComponentId: 'account-access-server', pg: testPgOptions(),
        recordTelemetry: record => records.push(record),
        objectStorage: { schemaVersion: 1, stores: { files: { provider: 'fs', root: join(root, 'object-storage'), basePrefix: 'main/plugins/' } },
          bindings: {
            'account-access-server': { store: 'files', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2_097_152, maxAccessTtlSeconds: 60 },
            'data-platform-server': { store: 'files', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 1_048_576, maxAccessTtlSeconds: 60 },
          } },
      })
      process.env.ICODE_BUSINESS_PORT = new URL(business.url).port
      const apply = async (id: string, pack: (version: string, file: string) => Promise<unknown>, version: string) => {
        const file = join(root, id + '.json'); await pack(version, file)
        const bytes = await readFile(file), artifact = JSON.parse(bytes.toString())
        const response = await fetch(business!.url + '/components/apply', { method: 'POST', headers: { authorization: 'Bearer management-ticket', 'content-type': 'application/json' },
          body: JSON.stringify({ release: signedDataAccessRelease(id, version, bytes, artifact.dependencies), artifact: bytes.toString('base64') }) })
        checkpoint.equal(response.status, 200, await response.text())
      }
      await apply('account-access-server', packAccountService, declaredVersions.components['account-access-server'])
      await apply('team-groups-server', packTeamGroupsService, declaredVersions.components['team-groups-server'])
      await apply('project-management-server', packProjectManagementService, declaredVersions.components['project-management-server'])
      await apply('data-platform-server', packDataPlatformServer, declaredVersions.components['data-platform-server'])
      await apply('data-access-server', packDataAccessServer, declaredVersions.components['data-access-server'])
      await installClientPlatformFixture(join(root, 'core'), {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
      core = await startCore({ credential: 'local-ticket', dataDir: join(root, 'core'), businessUrl: business.url, recordTelemetry: record => records.push(record) })
      const headers = { authorization: 'Bearer local-ticket', 'content-type': 'application/json' }
      for (const artifact of [await packAccountAccess(declaredVersions.components['account-access'], join(root, 'account-client.json')), await packDataAccess(declaredVersions.components['data-access'], join(root, 'access-client.json'))]) {
        artifact.manifest.sourceKind = 'teams'
        const directory = join(root, artifact.manifest.id); await mkdir(directory)
        await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
        for (const [name, contents] of Object.entries(artifact.files)) await writeFile(join(directory, name), contents)
        const response: Response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, { method: 'POST', headers, body: JSON.stringify({ manifest: artifact.manifest, artifactPath: directory }) })
        checkpoint.equal(response.status, 200, await response.text())
      }
      const callCore = async (component: string, input: unknown) => {
        const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${component}/call`, { method: 'POST', headers, body: JSON.stringify(input) })
        const body = await response.json()
        checkpoint.equal(response.status, 200, JSON.stringify(body))
        return body
      }
      await callCore('account-access', { action: 'register', username: 'ticket-owner', password: 'ticket-owner-password' })
      await callCore('account-access', { action: 'login', username: 'ticket-owner', password: 'ticket-owner-password' })
      const login = await fetch(business.url + '/business/account-access-server/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'login', username: 'ticket-owner', password: 'ticket-owner-password' } }) })
      checkpoint.equal(login.status, 200)
      const session = await login.json() as BusinessSession
      const callBusiness = async (component: string, input: unknown, expected = 200) => {
        const response = await fetch(`${business!.url}/business/${component}/call`, { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ input }) })
        const body = await response.json()
        checkpoint.equal(response.status, expected, JSON.stringify(body))
        return body
      }
      const callPlatform = (input: unknown, expected = 200) => callBusiness('data-platform-server', input, expected)
      await callPlatform({ action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 200 }, 403)
      await callPlatform({ action: 'objects.locate', sha256: 'a'.repeat(64) }, 403)
      const content = { state: { messages: [{ role: 'user', contents: [{ type: 'text', text: 'real platform ticket preview' }] }] } }
      const bytes = Buffer.from(JSON.stringify(content)), digest = createHash('sha256').update(bytes).digest('hex')
      const begun = await callPlatform({ action: 'object.begin', objects: [{ sha256: digest, sizeBytes: bytes.length, channel: 'session' }] })
      const item = begun.items[0]
      checkpoint.equal(item.status, 'ticket'); checkpoint.equal(item.ticket.method, 'PUT')
      const upload = await fetch(item.ticket.url, { method: 'PUT', headers: item.ticket.headers, body: bytes })
      checkpoint.ok(item.ticket.successStatuses.includes(upload.status)); await upload.body?.cancel()
      const verified = await callPlatform({ action: 'object.verify', items: [{ sha256: digest, uploadId: item.uploadId }] })
      checkpoint.equal(verified.items[0].status, 'verified')
      await callPlatform({ action: 'session.put', schema: 'session/1.0', sessionId: 'ticket-session', generation: 0, sequence: 1,
        contentHash: digest, snapshot: { sha256: digest, size: bytes.length }, turns: [],
        meta: { schemaVersion: 1, createdAt: '2026-10-19T00:00:00Z', repositoryIdentities: [] } })
      await waitForProjection(async () => {
        const result = await sql!.query('SELECT count(*)::int AS count FROM data_access.data_access_records')
        return result.rows[0].count
      }, 1, 'the real producer record must reach the data-access projection')
      const listed = await callCore('data-access', { action: 'items.query', product: 'agent-session' })
      checkpoint.equal(listed.result.items[0].user_id, session.userId)
      const response = await observed.run(() => {
        const finalHeaders = { ...headers }; traceHeaders(finalHeaders)
        return fetch(`http://127.0.0.1:${core!.port}/api/bundles/data-access/call`, { method: 'POST', headers: finalHeaders,
          body: JSON.stringify({ action: 'objects.get', object_id: listed.result.items[0].object.ref }) })
      })
      checkpoint.equal(response.status, 200)
      const body = await response.json()
      checkpoint.equal(body.result.sha256, digest); checkpoint.equal(body.result.bytes, bytes.length); checkpoint.deepEqual(body.result.content, content)
      checkpoint.ok(records.some(record => record.name === 'data.server.sessions.scan'), 'the production producer must execute the peer scan')
      checkpoint.ok(records.some(record => record.name === 'data.server.objects.locate'), 'the production producer must issue the object ticket')
      const peer = async (input: unknown, expected = 200) => {
        const result = await fetch(business!.url + '/components/data-platform-server/call', { method: 'POST',
          headers: { authorization: 'Bearer trusted-ticket-service', 'content-type': 'application/json' }, body: JSON.stringify({ input }) })
        checkpoint.equal(result.status, expected)
        return await result.json()
      }
      const indexedBytes = fixtureObjectBytes('indexed-report'), indexedDigest = createHash('sha256').update(indexedBytes).digest('hex')
      const split = Math.floor(indexedBytes.length / 2), chunks = [indexedBytes.subarray(0, split), indexedBytes.subarray(split)]
      const refs: SessionObjectRef[] = chunks.map(chunk => ({ kind: 'chunk', sha256: createHash('sha256').update(chunk).digest('hex'), sizeBytes: chunk.length }))
      const page = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: refs }))
      const rootRef: SessionObjectRef = { kind: 'page', sha256: createHash('sha256').update(page).digest('hex'), sizeBytes: page.length }
      await configureGroupAdministrators(business.url, 'management-ticket', [session.userId])
      const group = await callBusiness('team-groups-server', { action: 'create', name: 'Report ticket project' })
      const projectId = 'ordinary-report-project'
      await callBusiness('project-management-server', { action: 'project.create', projectId, teamId: group.id, operationId: 'create-report-project', definition: {
        name: 'Report tickets', description: '', businessOwnerId: session.userId, visibility: 'team',
        repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/Example-Org/Sample-Project.git', identity: 'github.com/Example-Org/Sample-Project' }, resources: [],
      } })
      const context = { scope: { kind: 'personal-session', sessionSpaceId: 'ordinary-report-space' }, bindingId: 'ordinary-report-source', scopeRevision: 1 }
      const streamId = 'ordinary-report-stream', descriptor = { mode: 'full-stream', format: 'icode-session-json/v1', checkpoint: 'fixed-report-checkpoint', branchId: 'report', selection: 'entire-session', complete: true, content: { sha256: indexedDigest, sizeBytes: indexedBytes.length } }
      const shared = (input: Record<string, unknown>) => callPlatform({ ...context, ...input })
      await shared({ action: 'shared-session.source.register', operationId: 'ordinary-report-register', streamId, identity: { adapterId: 'chrys', instanceId: 'device', nativeSessionId: 'indexed-report-session', workspaceId: 'workspace' } })
      await shared({ action: 'shared-session.bind', operationId: 'ordinary-report-bind', streamId, expectedScopeRevision: 0, selection: 'entire-session' })
      const publication = await shared({ action: 'shared-session.snapshot.prepare', operationId: 'ordinary-report-prepare', streamId, sourceRevision: 1, root: rootRef, descriptor })
      for (const [object, body] of [...refs.map((ref, index) => [ref, chunks[index]!] as const), [rootRef, page] as const]) {
        const prepared = await shared({ action: 'shared-session.object.prepare', direct: false, publicationId: publication.publicationId, object }) as { state: string; ticket?: UploadAccess }
        checkpoint.equal(prepared.state, 'upload')
        checkpoint.equal(prepared.ticket, undefined, 'shared-session object upload must relay through Business Host without exposing raw OBS tickets')
        const response: Response = await fetch(`${business!.url}/business/data-platform-server/content-upload`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${session.accessToken}`,
            'content-type': 'application/octet-stream',
            'x-icode-content-reference': Buffer.from(JSON.stringify({ ...context, publicationId: publication.publicationId, object }), 'utf8').toString('base64url'),
          },
          body: body as Uint8Array<ArrayBuffer>,
        })
        checkpoint.equal(response.status, 200, await response.clone().text()); await response.body?.cancel()
        await shared({ action: 'shared-session.object.verify', publicationId: publication.publicationId, object })
      }
      const finalized = await shared({ action: 'shared-session.snapshot.finalize', operationId: 'ordinary-report-finalize', publicationId: publication.publicationId }) as { snapshotRef: SharedSnapshotRef }
      checkpoint.deepEqual(await peer({ action: 'objects.locate', sha256: indexedDigest }), { found: false }, 'an unreported personal capture does not grant the statistics service access')
      const report = { action: 'session.put', schema: 'session/1.0', sessionId: 'indexed-report-session', generation: 0, sequence: 1,
        contentHash: indexedDigest, snapshot: { sha256: indexedDigest, size: indexedBytes.length, source: { context, streamId, sourceRevision: 1, root: rootRef, descriptor } }, turns: [],
        meta: { schemaVersion: 1, createdAt: '2026-10-19T01:00:00Z', repositoryIdentities: [] } }
      await callPlatform(report); await callPlatform(report)
      checkpoint.equal((await sql.query('SELECT count(*)::int AS count FROM object_registry WHERE sha256=$1', [indexedDigest])).rows[0].count, 0, 'the indexed source must not be copied into the old blob registry')
      const ordinaryScan = await peer({ action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 200 })
      const indexedRow = ordinaryScan.changes.find((row: { external_session_id: string }) => row.external_session_id === 'indexed-report-session')
      checkpoint.equal(indexedRow?.snapshot_channel, 'session', 'an indexed ordinary report must remain consumable by the existing statistics contract')
      const located = await peer({ action: 'objects.locate', sha256: indexedDigest })
      checkpoint.equal(located.kind, 'session-snapshot'); checkpoint.equal(located.snapshotId, finalized.snapshotRef.snapshotId)
      await peer({ action: 'objects.locate', sha256: indexedDigest, snapshotId: 'different-snapshot', path: [rootRef.sha256] }, 409)
      await callPlatform({ action: 'objects.locate', sha256: indexedDigest, snapshotId: finalized.snapshotRef.snapshotId, path: [rootRef.sha256] }, 403)
      await waitForProjection(async () => (await sql!.query('SELECT count(*)::int AS count FROM data_access.data_access_records')).rows[0].count, 2, 'both old blob and composite-source reports must reach the consumer once')
      const indexedList = await callCore('data-access', { action: 'items.query', product: 'agent-session', filters: { session_id: ['sess_dp_indexed-report-session'] } })
      checkpoint.equal(indexedList.result.items.length, 1)
      const indexedBody = await callCore('data-access', { action: 'objects.get', object_id: indexedList.result.items[0].object.ref })
      checkpoint.equal(indexedBody.result.sha256, indexedDigest); checkpoint.deepEqual(indexedBody.result.content, JSON.parse(indexedBytes.toString()))
      await waitForProjection(async () => {
        const result = await callCore('data-access', { action: 'items.get', product: 'agent-session', key: 'sess_dp_indexed-report-session' })
        return result.result.message_stats?.total ?? 0
      }, 6, 'the same indexed body must reach real message enrichment')
      const indexedStats = await callCore('data-access', { action: 'stats.query', product: 'agent-session', filters: { session_id: ['sess_dp_indexed-report-session'] }, messages: true })
      checkpoint.equal(indexedStats.result.records, 1, 'replaying a report does not duplicate statistics')
      checkpoint.deepEqual(indexedStats.result.messages, { total: 6, input: 1, thinking: 1, output: 1, tool_call: 1, tool_result: 1, other: 1, turns: 1, enriched_records: 1 })
      checkpoint.equal(finalized.snapshotRef.descriptor.content?.sha256, indexedDigest)
      const codexRolloutLines = [
        { timestamp: '2026-10-19T02:00:00.000Z', type: 'session_meta', payload: { id: '22222222-2222-4222-8222-222222222222', cwd: '/repo' } },
        { timestamp: '2026-10-19T02:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1', model: 'gpt-5-codex' } },
        { timestamp: '2026-10-19T02:00:01.100Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'System prompt must not appear in preview' }] } },
        { timestamp: '2026-10-19T02:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex JSONL preview message' }] } },
        { timestamp: '2026-10-19T02:00:03.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspect rollout lines' }] } },
        { timestamp: '2026-10-19T02:00:04.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'fc-1', name: 'shell_command', arguments: '{"command":"pwd"}' } },
        { timestamp: '2026-10-19T02:00:04.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc-1', output: '/repo' } },
        { timestamp: '2026-10-19T02:00:05.000Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'ct-1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' } },
        { timestamp: '2026-10-19T02:00:05.500Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'ct-1', output: 'Success.' } },
        { timestamp: '2026-10-19T02:00:06.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All done.' }] } },
      ]
      const codexBytes = Buffer.from(codexRolloutLines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8')
      const codexDigest = createHash('sha256').update(codexBytes).digest('hex')
      const codexBegun = await callPlatform({ action: 'object.begin', objects: [{ sha256: codexDigest, sizeBytes: codexBytes.length, channel: 'session' }] })
      const codexPut = await fetch(codexBegun.items[0].ticket.url, { method: 'PUT', headers: codexBegun.items[0].ticket.headers, body: codexBytes })
      checkpoint.ok(codexBegun.items[0].ticket.successStatuses.includes(codexPut.status)); await codexPut.body?.cancel()
      await callPlatform({ action: 'object.verify', items: [{ sha256: codexDigest, uploadId: codexBegun.items[0].uploadId }] })
      await callPlatform({
        action: 'session.put', schema: 'session/1.0', sessionId: 'codex-jsonl-session', generation: 0, sequence: 1,
        contentHash: codexDigest, agentTool: 'codex', sourceFormat: 'codex-rollout-jsonl/v1',
        snapshot: { sha256: codexDigest, size: codexBytes.length }, turns: [],
        meta: { schemaVersion: 1, createdAt: '2026-10-19T02:00:00Z', modelId: 'gpt-5-codex', repositoryIdentities: [] },
      })
      const codexScan = await peer({ action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 200 })
      const codexScanRow = codexScan.changes.find((row: { external_session_id: string }) => row.external_session_id === 'codex-jsonl-session')
      checkpoint.equal(codexScanRow?.agent_tool, 'codex')
      checkpoint.equal(codexScanRow?.source_format, 'codex-rollout-jsonl/v1')
      const codexLocate = await peer({ action: 'objects.locate', sha256: codexDigest })
      checkpoint.equal(codexLocate.sourceFormat, 'codex-rollout-jsonl/v1')
      await waitForProjection(async () => {
        const row = (await sql!.query(`SELECT message_stats FROM data_access.data_access_records WHERE record_key = 'sess_dp_codex-jsonl-session'`)).rows[0]
        return row?.message_stats?.total ?? 0
      }, 7, 'the Codex JSONL session must be synced, projected and enriched')
      const codexQuery = await callCore('data-access', { action: 'items.query', product: 'agent-session', filters: { session_id: ['sess_dp_codex-jsonl-session'] } })
      checkpoint.equal(codexQuery.result.items[0].agent_tool, 'codex')
      checkpoint.equal(codexQuery.result.items[0].source_format, 'codex-rollout-jsonl/v1')
      checkpoint.equal(codexQuery.result.items[0].preview, 'Codex JSONL preview message')
      checkpoint.deepEqual(codexQuery.result.items[0].message_stats, { total: 7, input: 1, thinking: 1, output: 1, tool_call: 2, tool_result: 2, other: 0, turns: 1 })
      const codexObject = await callCore('data-access', { action: 'objects.get', object_id: codexQuery.result.items[0].object.ref })
      checkpoint.equal(codexObject.result.sha256, codexDigest)
      checkpoint.equal(codexObject.result.content.format, 'codex-rollout-jsonl/v1')
      checkpoint.equal(codexObject.result.content.events.length, codexRolloutLines.length)

      await sql.query(`UPDATE data_access.data_access_records SET agent_tool = NULL, source_format = NULL, message_stats = NULL, message_stats_error = NULL WHERE record_key = 'sess_dp_codex-jsonl-session'`)
      const legacyCodexObject = await callCore('data-access', { action: 'objects.get', object_id: codexQuery.result.items[0].object.ref })
      checkpoint.equal(legacyCodexObject.result.content.format, 'codex-rollout-jsonl/v1')
      await waitForProjection(async () => {
        const row = (await sql!.query(`SELECT source_format, message_stats FROM data_access.data_access_records WHERE record_key = 'sess_dp_codex-jsonl-session'`)).rows[0]
        return row?.source_format === 'codex-rollout-jsonl/v1' && row?.message_stats?.total === 7 ? 1 : 0
      }, 1, 'pre-upgrade Codex row with NULL source_format must re-enrich and backfill source_format via objects.locate')

      const badCodexBytes = Buffer.from(`${JSON.stringify({ type: 'session_meta', payload: { id: '33333333-3333-4333-8333-333333333333' } })}\n{corrupt-jsonl-line\n`, 'utf8')
      const badCodexDigest = createHash('sha256').update(badCodexBytes).digest('hex')
      const badBegun = await callPlatform({ action: 'object.begin', objects: [{ sha256: badCodexDigest, sizeBytes: badCodexBytes.length, channel: 'session' }] })
      const badPut = await fetch(badBegun.items[0].ticket.url, { method: 'PUT', headers: badBegun.items[0].ticket.headers, body: badCodexBytes })
      checkpoint.ok(badBegun.items[0].ticket.successStatuses.includes(badPut.status)); await badPut.body?.cancel()
      await callPlatform({ action: 'object.verify', items: [{ sha256: badCodexDigest, uploadId: badBegun.items[0].uploadId }] })
      await callPlatform({
        action: 'session.put', schema: 'session/1.0', sessionId: 'codex-bad-jsonl-session', generation: 0, sequence: 1,
        contentHash: badCodexDigest, agentTool: 'codex', sourceFormat: 'codex-rollout-jsonl/v1',
        snapshot: { sha256: badCodexDigest, size: badCodexBytes.length }, turns: [],
        meta: { schemaVersion: 1, createdAt: '2026-10-19T02:05:00Z', repositoryIdentities: [] },
      })
      await waitForProjection(async () => {
        const row = (await sql!.query(`SELECT message_stats_error FROM data_access.data_access_records WHERE record_key = 'sess_dp_codex-bad-jsonl-session'`)).rows[0]
        return row?.message_stats_error ? 1 : 0
      }, 1, 'malformed Codex JSONL must record an explicit terminal enrichment error')
      const badRecord = await callCore('data-access', { action: 'items.get', product: 'agent-session', key: 'sess_dp_codex-bad-jsonl-session' })
      checkpoint.equal(badRecord.result.message_stats_error, '对象正文不是合法 Codex JSONL')
      const badObjectRes = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/data-access/call`, {
        method: 'POST', headers, body: JSON.stringify({ action: 'objects.get', object_id: badRecord.result.object.ref }),
      })
      checkpoint.notEqual(badObjectRes.status, 200, 'malformed Codex JSONL must fail objects.get explicitly')

      await sql.query(`INSERT INTO sessions (tenant, external_session_id, user_id, content_hash, observed_at)
        SELECT 'default', 'tie-' || lpad(n::text, 3, '0'), $1, $2, '2030-01-01T00:00:00.123456Z'::timestamptz
        FROM generate_series(1, 205) n`, [session.userId, digest])
      await sql.query("INSERT INTO sessions (tenant, external_session_id, user_id, content_hash, observed_at) VALUES ('other', 'foreign', $1, $2, '2030-01-01T00:00:00.123456Z')", [session.userId, digest])
      await sql.query(`INSERT INTO object_registry (tenant, sha256, size_bytes, channel, first_user_id, state, ticket_expires_at)
        VALUES ('default', $1, 1, 'session', $2, 'pending', now() - interval '1 day')`, ['b'.repeat(64), session.userId])
      const first = await peer({ action: 'sessions.scan', cursor: '2030-01-01T00:00:00Z', limit: 200 })
      checkpoint.equal(first.changes.length, 200)
      checkpoint.ok(first.changes.every((row: { tenant: string; observed_at: string }) => row.tenant === 'default' && row.observed_at === '2030-01-01T00:00:00.123456Z'))
      checkpoint.equal(Object.hasOwn(first.changes[0], 'format_version'), false, 'nullable fields must stay absent')
      const second = await peer({ action: 'sessions.scan', cursor: first.nextCursor, limit: 200 })
      checkpoint.equal(second.changes.length, 5)
      checkpoint.equal(new Set([...first.changes, ...second.changes].map(row => row.external_session_id)).size, 205)
      checkpoint.deepEqual((await peer({ action: 'sessions.scan', cursor: second.nextCursor, limit: 200 })).changes, [])
      checkpoint.deepEqual((await peer({ action: 'sessions.scan', cursor: '2030-01-01T00:00:00.123456Z', limit: 200 })).changes, [])
      checkpoint.deepEqual(await peer({ action: 'objects.locate', sha256: 'b'.repeat(64) }), { found: false })
      checkpoint.deepEqual(await peer({ action: 'objects.locate', sha256: 'c'.repeat(64) }), { found: false })
      await peer({ action: 'sessions.scan', cursor: 'scan:invalid', limit: 200 }, 400)
      await peer({ action: 'sessions.scan', cursor: '2030-01-01T00:00:00Z', limit: 201 }, 400)
      checkpoint.equal((await sql.query('SELECT state FROM object_registry WHERE sha256 = $1', ['b'.repeat(64)])).rows[0].state, 'pending', 'read-only peer calls must not expire pending objects')

    } catch (error) { failure = error; throw error }
    finally {
      const errors: unknown[] = []
      for (const cleanup of [() => core?.close(), () => business?.close(), () => sql?.end(), () => rm(root, { recursive: true, force: true })]) {
        try { await cleanup() } catch (error) { errors.push(error) }
      }
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
      if (errors.length) throw new AggregateError(failure === undefined ? errors : [failure, ...errors], 'ticket integration cleanup failed')
    }
  })
})
