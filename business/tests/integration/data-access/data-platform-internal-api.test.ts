// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packProjectManagementService } from '../../../foundation/project-management/src/service/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packDataAccessServer } from '../../../domain/data-access/pack.js'
import { testPgOptions, configureGroupAdministrators } from '../../../../engineering/testing/service-pg.js'
import { dataAccessTestKeys, signedDataAccessRelease } from '../../support/data-access/harness.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'


const INTERNAL_ACTIONS = ['internal.session-data.index', 'internal.session-data.content', 'internal.session-data.events', 'internal.session-data.events.content']

const consumerSource = (componentId: string) => `export const version = '1.0.0'
export default ctx => ctx.provide(${JSON.stringify(componentId)}, {
  version, health: () => true,
  async call(input, principal, callPlugin) {
    if (!principal) throw Object.assign(new Error('user identity is required'), { status: 401 })
    if (!callPlugin) throw Object.assign(new Error('peer channel is required'), { status: 403 })
    return await callPlugin('data-access-server', input)
  },
})`

const consumerArtifact = (componentId: string, actions: string[]): Buffer => Buffer.from(JSON.stringify({
  componentId, featureId: componentId, version: '1.0.0', hostApi: 'server-v3',
  entry: 'server.js', contract: 'contract.js',
  pluginScope: { layer: 'business', id: componentId },
  dependencies: [{ componentId: 'data-access-server', range: '>=0.3.0-0 <1.0.0-0', actions }],
  files: {
    'server.js': consumerSource(componentId),
    'contract.js': 'export {}',
  },
}))

flowTest('internal session data enforces the peer allowlist, group visibility and ticket boundaries', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-internal-session-data-'))
    const databaseName = `dp_internal_api_${randomBytes(6).toString('hex')}`
    const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
    let dbCreated = false
    const envKeys = [
      'ICODE_DATA_ACCESS_INTERNAL_CALLERS',
      'ICODE_DATA_ACCESS_DP_SERVER_URL',
      'ICODE_DATA_ACCESS_DP_CALL_TOKEN',
      'ICODE_BUSINESS_CALL_TOKEN',
      'ICODE_DATA_ACCESS_SYNC_INTERVAL_MS',
      'ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS',
      'ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS',
      'ICODE_DATA_PLATFORM_INTERNAL_CALLERS',
      'ICODE_DATA_PLATFORM_TRUSTED_SUBJECT',
      'ICODE_DATA_PLATFORM_TENANT',
    ]
    const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
    let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    let failure: unknown
    try {
      await admin.query(`CREATE DATABASE "${databaseName}"`)
      dbCreated = true
      const isolatedUrl = new URL(testPgOptions().url)
      isolatedUrl.pathname = `/${databaseName}`
      for (const key of envKeys) delete process.env[key]
      const platformUrl = new URL(isolatedUrl.href)
      platformUrl.searchParams.set('options', '-c search_path=data_platform_shared')
      process.env.ICODE_DATA_ACCESS_INTERNAL_CALLERS = 'session-data-consumer'
      process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '600000'
      process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '600000'
      process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '600000'
      business = await createBusinessHost({
        dataDir: join(root, 'service'), publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret',
        authorizerComponentId: 'account-access-server', pg: { url: isolatedUrl.href, maxConnections: 8 }, recordTelemetry: record => records.push(record),
        objectStorage: {
          schemaVersion: 1, stores: { files: { provider: 'fs', root: join(root, 'object-storage'), basePrefix: 'main/plugins/' } },
          bindings: {
            'account-access-server': { store: 'files', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2_097_152, maxAccessTtlSeconds: 60 },
            'data-platform-server': { store: 'files', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 2_097_152, maxAccessTtlSeconds: 60 },
          },
        },
      })
      process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = `${business.url}/components/data-platform-server/call`
      process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = 'service-secret'
      process.env.ICODE_BUSINESS_CALL_TOKEN = 'service-secret'
      const apply = async (componentId: string, pack: (version: string, file: string) => Promise<unknown>, version: string) => {
        const file = join(root, `${componentId}.json`)
        await pack(version, file)
        const bytes = await readFile(file)
        const response = await fetch(`${business!.url}/components/apply`, {
          method: 'POST', headers: { authorization: 'Bearer management-secret', 'content-type': 'application/json' },
          body: JSON.stringify({ release: signedDataAccessRelease(componentId, version, bytes, JSON.parse(bytes.toString()).dependencies), artifact: bytes.toString('base64') }),
        })
        checkpoint.equal(response.status, 200, await response.text())
      }
      await apply('account-access-server', packAccountService, declaredVersions.components['account-access-server'])
      await apply('team-groups-server', packTeamGroupsService, declaredVersions.components['team-groups-server'])
      await apply('project-management-server', packProjectManagementService, declaredVersions.components['project-management-server'])
      await apply('data-platform-server', packDataPlatformServer, declaredVersions.components['data-platform-server'])
      await apply('data-access-server', packDataAccessServer, declaredVersions.components['data-access-server'])
      const applyBytes = async (bytes: Buffer, dependencies: ComponentDependency[]) => {
        const response = await fetch(`${business!.url}/components/apply`, {
          method: 'POST', headers: { authorization: 'Bearer management-secret', 'content-type': 'application/json' },
          body: JSON.stringify({ release: signedDataAccessRelease(JSON.parse(bytes.toString()).componentId, '1.0.0', bytes, dependencies), artifact: bytes.toString('base64') }),
        })
        checkpoint.equal(response.status, 200, await response.text())
      }
      const dependency: ComponentDependency = { componentId: 'data-access-server', range: '>=0.3.0-0 <1.0.0-0', actions: INTERNAL_ACTIONS }
      await applyBytes(consumerArtifact('session-data-consumer', INTERNAL_ACTIONS), [dependency])
      await applyBytes(consumerArtifact('stranger-consumer', INTERNAL_ACTIONS), [dependency])

      const businessCall = async (componentId: string, input: unknown, accessToken?: string, expected = 200) => {
        const response = await fetch(`${business!.url}/business/${componentId}/call`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
          body: JSON.stringify({ input }),
        })
        const body = await response.json().catch(() => undefined) as { error?: string; items?: unknown[]; page?: { nextCursor?: string } } | undefined
        checkpoint.equal(response.status, expected, JSON.stringify(body))
        return body
      }
      const register = async (username: string) => {
        const session = (await businessCall('account-access-server', { action: 'register', username, password: `${username}-password` })) as { userId: string; accessToken: string }
        return session
      }
      const owner = await register('internal-owner')
      const member = await register('internal-member')
      const outsider = await register('internal-outsider')

      await configureGroupAdministrators(business.url, 'management-secret', [owner.userId])
      const group = (await businessCall('team-groups-server', { action: 'create', name: 'Internal API' }, owner.accessToken)) as { id: string }
      await businessCall('team-groups-server', { action: 'add-member', groupId: group.id, userId: member.userId }, owner.accessToken)

      const ingestSnapshot = async (sessionId: string, accessToken: string, source?: { agentTool: string; storageKey: string }) => {
        const bytes = Buffer.from(JSON.stringify({ state: { messages: [{ role: 'user', contents: [{ type: 'text', text: `${sessionId} body` }] }] } }))
        const digest = createHash('sha256').update(bytes).digest('hex')
        const begun = (await businessCall('data-platform-server', { action: 'object.begin', objects: [{ sha256: digest, sizeBytes: bytes.length, channel: 'session' }] }, accessToken)) as { items: Array<{ status: string; uploadId?: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } }> }
        const item = begun.items[0]!
        const upload = await fetch(item.ticket!.url, { method: item.ticket!.method, headers: item.ticket!.headers, body: bytes })
        checkpoint.ok(item.ticket!.successStatuses.includes(upload.status))
        await upload.body?.cancel()
        await businessCall('data-platform-server', { action: 'object.verify', items: [{ sha256: digest, uploadId: item.uploadId }] }, accessToken)
        await businessCall('data-platform-server', { action: 'session.put', schema: 'session/1.0', sessionId, generation: 0, sequence: 1,
          ...source, contentHash: digest, snapshot: { sha256: digest, size: bytes.length }, turns: [],
          meta: { schemaVersion: 1, createdAt: '2026-10-20T00:00:00Z', repositoryIdentities: [] } }, accessToken)
        return { bytes, digest }
      }
      const ownerSession = await ingestSnapshot('owner-session', owner.accessToken)
      const source = { agentTool: 'codex', storageKey: 'a'.repeat(64) }
      const memberSnapshot = await ingestSnapshot('member-session', member.accessToken, source)
      const verify = { sessionId: 'member-session', ...source, contentHash: memberSnapshot.digest }
      const verified = await businessCall('data-platform-server', {
        action: 'sessions.verify', items: [verify, { ...verify, storageKey: 'b'.repeat(64) }],
      }, member.accessToken) as { items: Array<Record<string, unknown>> }
      checkpoint.equal(verified.items[0].synchronized, true)
      checkpoint.deepEqual(verified.items[1], { sessionId: verify.sessionId, exists: true, synchronized: false, sourceConflict: true })
      const agentConfigBytes = Buffer.from('{"schema":"agent-config/2.0","platform":"test-amd64"}')
      const agentConfigDigest = createHash('sha256').update(agentConfigBytes).digest('hex')
      const configBegin = (await businessCall('data-platform-server', { action: 'object.begin', objects: [{ sha256: agentConfigDigest, sizeBytes: agentConfigBytes.length, channel: 'agent_config' }] }, owner.accessToken)) as { items: Array<{ status: string; uploadId?: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } }> }
      const configItem = configBegin.items[0]!
      const configUpload = await fetch(configItem.ticket!.url, { method: configItem.ticket!.method, headers: configItem.ticket!.headers, body: agentConfigBytes })
      checkpoint.ok(configItem.ticket!.successStatuses.includes(configUpload.status))
      await configUpload.body?.cancel()
      await businessCall('data-platform-server', { action: 'object.verify', items: [{ sha256: agentConfigDigest, uploadId: configItem.uploadId }] }, owner.accessToken)
      const agentConfigPut = (await businessCall('data-platform-server', { action: 'agent_config.put', schema: 'agent-config/2.0', sessionId: 'owner-session', contentHash: agentConfigDigest, workspaceKind: 'git', capturedAt: '2026-11-06T00:00:00.000Z', agentConfig: { sha256: agentConfigDigest, size: agentConfigBytes.length } }, owner.accessToken)) as { outcome: string; contentHash: string; workspaceKind: string }
      checkpoint.equal(agentConfigPut.outcome, 'stored')
      checkpoint.equal(agentConfigPut.contentHash, agentConfigDigest)
      checkpoint.equal(agentConfigPut.workspaceKind, 'git')
      const agentConfigDuplicate = (await businessCall('data-platform-server', { action: 'agent_config.put', schema: 'agent-config/2.0', sessionId: 'owner-session', contentHash: agentConfigDigest, workspaceKind: 'git', capturedAt: '2026-11-06T00:00:00.000Z', agentConfig: { sha256: agentConfigDigest, size: agentConfigBytes.length } }, owner.accessToken)) as { outcome: string }
      checkpoint.equal(agentConfigDuplicate.outcome, 'duplicate')
      const unregistered = 'f'.repeat(64)
      await businessCall('data-platform-server', { action: 'agent_config.put', schema: 'agent-config/2.0', sessionId: 'owner-session', contentHash: unregistered, workspaceKind: 'git', capturedAt: '2026-11-06T00:00:00.000Z', agentConfig: { sha256: unregistered, size: 10 } }, owner.accessToken, 400)
      const driftBytes = Buffer.from('{"schema":"agent-config/2.0","platform":"test-amd64","drift":true}')
      const driftDigest = createHash('sha256').update(driftBytes).digest('hex')
      const driftBegin = (await businessCall('data-platform-server', { action: 'object.begin', objects: [{ sha256: driftDigest, sizeBytes: driftBytes.length, channel: 'agent_config' }] }, owner.accessToken)) as { items: Array<{ status: string; uploadId?: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } }> }
      const driftItem = driftBegin.items[0]!
      const driftUpload = await fetch(driftItem.ticket!.url, { method: driftItem.ticket!.method, headers: driftItem.ticket!.headers, body: driftBytes })
      checkpoint.ok(driftItem.ticket!.successStatuses.includes(driftUpload.status))
      await driftUpload.body?.cancel()
      await businessCall('data-platform-server', { action: 'object.verify', items: [{ sha256: driftDigest, uploadId: driftItem.uploadId }] }, owner.accessToken)
      await businessCall('data-platform-server', { action: 'agent_config.put', schema: 'agent-config/2.0', sessionId: 'owner-session', contentHash: driftDigest, workspaceKind: 'git', capturedAt: '2026-11-06T02:00:00.000Z', agentConfig: { sha256: driftDigest, size: driftBytes.length } }, owner.accessToken)
      const rawWindow = Buffer.from([
        JSON.stringify({ schema_version: 1, event_id: 'evt-1', sequence: 1, event_type: 'turn.started', turn_id: 'turn-1', occurred_at: '2026-10-20T00:00:01Z' }),
        JSON.stringify({ schema_version: 1, event_id: 'evt-2', sequence: 2, event_type: 'turn.finished', turn_id: 'turn-1', occurred_at: '2026-10-20T00:00:02Z' }),
        '',
      ].join('\n'), 'utf8')
      const windowDigest = createHash('sha256').update(rawWindow).digest('hex')
      const windowBegin = (await businessCall('data-platform-server', { action: 'object.begin', objects: [{ sha256: windowDigest, sizeBytes: rawWindow.length, channel: 'eventBatch' }] }, owner.accessToken)) as { items: Array<{ status: string; uploadId?: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } }> }
      const windowItem = windowBegin.items[0]!
      const windowUpload = await fetch(windowItem.ticket!.url, { method: windowItem.ticket!.method, headers: windowItem.ticket!.headers, body: rawWindow })
      checkpoint.ok(windowItem.ticket!.successStatuses.includes(windowUpload.status))
      await windowUpload.body?.cancel()
      await businessCall('data-platform-server', { action: 'object.verify', items: [{ sha256: windowDigest, uploadId: windowItem.uploadId }] }, owner.accessToken)
      await businessCall('data-platform-server', { action: 'eventBatch.put', schema: 'event-batch/1.0', sessionId: 'owner-session', generation: 0,
        batchId: 'owner-session:0:1-2', sequence: 2, firstSequence: 1, lastSequence: 2, eventCount: 2, unparsedCount: 0, gapCount: 0,
        completeness: 'complete', payloadSha256: windowDigest, payloadSize: rawWindow.length,
        events: [
          { eventId: 'evt-1', sequence: 1, eventType: 'turn.started', turnId: 'turn-1', occurredAt: '2026-10-20T00:00:01Z' },
          { eventId: 'evt-2', sequence: 2, eventType: 'turn.finished', turnId: 'turn-1', occurredAt: '2026-10-20T00:00:02Z' },
        ] }, owner.accessToken)

      const indexInput = (overrides: Record<string, unknown> = {}) => ({ action: 'internal.session-data.index', schema: 'internal-session-index/1.0', ...overrides })

      await businessCall('data-platform-server', indexInput(), owner.accessToken, 400)
      await businessCall('data-access-server', indexInput(), owner.accessToken, 403)
      await businessCall('stranger-consumer', indexInput(), owner.accessToken, 403)
      await businessCall('session-data-consumer', indexInput(), undefined, 401)

      const ownerSelf = (await businessCall('session-data-consumer', indexInput(), owner.accessToken)) as { items: Array<{ sessionId: string; userId: string; agent?: Record<string, unknown> }>; authorization: { basis: string } }
      checkpoint.deepEqual(ownerSelf.items.map(item => item.sessionId), ['owner-session'])
      checkpoint.equal(ownerSelf.authorization.basis, 'self')
      checkpoint.deepEqual(
        Object.keys(ownerSelf.items[0]!.agent ?? {}).filter(key => key.startsWith('agentConfig') || key === 'workspaceKind'),
        [], '内部索引不得透出环境配置的引用或观察序列',
      )
      const memberSelf = (await businessCall('session-data-consumer', indexInput(), member.accessToken)) as { items: Array<{ sessionId: string; agent?: Record<string, unknown> }> }
      checkpoint.deepEqual(memberSelf.items.map(item => item.sessionId), ['member-session'])

      const groupScope = await observed.run(async () => {
        const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${owner.accessToken}` }
        traceHeaders(headers)
        const response = await fetch(`${business!.url}/business/session-data-consumer/call`, {
          method: 'POST', headers, body: JSON.stringify({ input: indexInput({ scope: { kind: 'group-members', groupId: group.id } }) }),
        })
        checkpoint.equal(response.status, 200)
        return await response.json() as {
          items: Array<{ sessionId: string; userId: string; content: { sha256: string; available: boolean; generation: number } }>
          authorization: { basis: string; groupRole: string }
          page: { hasMore: boolean }
        }
      })
      checkpoint.ok(records.some(record => record.name === 'data-access.internal.session-data.index.server' && record.componentId === 'data-access-server'), '生产实现的内部索引操作必须留下真实 Trace')
      checkpoint.deepEqual(groupScope.items.map(item => item.sessionId).sort(), ['member-session', 'owner-session'])
      checkpoint.equal(groupScope.authorization.basis, 'group-admin')
      checkpoint.equal(groupScope.authorization.groupRole, 'owner')
      checkpoint.equal(groupScope.page.hasMore, false)
      checkpoint.ok(groupScope.items.every(item => item.content.available), '已上传快照的索引项 content.available 必须为 true')

      await businessCall('session-data-consumer', indexInput({ scope: { kind: 'group-members', groupId: group.id } }), member.accessToken, 403)
      await businessCall('session-data-consumer', indexInput({ scope: { kind: 'group-members', groupId: group.id } }), outsider.accessToken, 404)
      await businessCall('session-data-consumer', indexInput({ scope: { kind: 'users', groupId: group.id, userIds: [outsider.userId] } }), owner.accessToken, 403)

      const firstPage = (await businessCall('session-data-consumer', indexInput({ scope: { kind: 'group-members', groupId: group.id }, limit: 1 }), owner.accessToken)) as { page: { nextCursor: string } }
      checkpoint.equal(firstPage.page.nextCursor !== undefined, true, 'limit 1 且共 2 条时必须有下一页游标')
      await businessCall('session-data-consumer', indexInput({ scope: { kind: 'group-members', groupId: group.id }, limit: 2, cursor: firstPage.page.nextCursor }), owner.accessToken, 409)

      const content = (await businessCall('session-data-consumer', { action: 'internal.session-data.content', schema: 'internal-session-content/1.0',
        items: [
          { sessionId: 'owner-session', sha256: ownerSession.digest, generation: 0 },
          { sessionId: 'missing-session', sha256: ownerSession.digest },
        ] }, owner.accessToken)) as { items: Array<{ sessionId: string; status: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } & Record<string, unknown>; content?: { sizeBytes: number }; sensitive?: boolean; handling?: string }> }
      const ticketItem = content.items.find(item => item.sessionId === 'owner-session')!
      const missingItem = content.items.find(item => item.sessionId === 'missing-session')!
      checkpoint.equal(ticketItem.status, 'ticket')
      checkpoint.equal(missingItem.status, 'not_found')
      checkpoint.equal(Object.hasOwn(ticketItem.ticket!, 'key'), false, '内部票据不得携带对象 key')
      checkpoint.equal(ticketItem.sensitive, true)
      checkpoint.equal(ticketItem.handling, 'in-process-only')
      const downloaded = await fetch(ticketItem.ticket!.url, { method: ticketItem.ticket!.method, headers: ticketItem.ticket!.headers })
      checkpoint.ok(ticketItem.ticket!.successStatuses.includes(downloaded.status), '票据必须能取回正文')
      const body = Buffer.from(await downloaded.arrayBuffer())
      checkpoint.equal(body.length, ticketItem.content!.sizeBytes, '读回字节数必须与登记一致')
      checkpoint.equal(body.toString(), ownerSession.bytes.toString(), '读回内容必须与上传快照一致')

      const crossUser = (await businessCall('session-data-consumer', { action: 'internal.session-data.content', schema: 'internal-session-content/1.0',
        items: [{ sessionId: 'member-session', sha256: groupScope.items.find(item => item.sessionId === 'member-session')!.content.sha256, groupId: group.id }] }, owner.accessToken)) as { items: Array<{ status: string }> }
      checkpoint.equal(crossUser.items[0]!.status, 'ticket')
      await businessCall('session-data-consumer', { action: 'internal.session-data.events', schema: 'internal-session-events/1.0', sessionId: 'owner-session' }, member.accessToken, 403)
      await businessCall('session-data-consumer', { action: 'internal.session-data.events', schema: 'internal-session-events/1.0', sessionId: 'owner-session', groupId: group.id }, member.accessToken, 403)

      const ownDownload = (await businessCall('data-platform-server', { action: 'body.download', sessionId: 'owner-session', sha256: ownerSession.digest }, owner.accessToken)) as { ticket?: { url: string } }
      checkpoint.ok(typeof ownDownload.ticket?.url === 'string', '所有者按 sha 定位自己会话的正文')
      await businessCall('data-platform-server', { action: 'body.download', sessionId: 'owner-session', role: 'snapshot' }, member.accessToken, 403)
      await businessCall('data-platform-server', { action: 'body.download', sessionId: 'owner-session', sha256: ownerSession.digest }, outsider.accessToken, 403)
      await businessCall('data-platform-server', { action: 'body.download', sessionId: 'missing-session', role: 'snapshot' }, owner.accessToken, 404)
      await businessCall('data-platform-server', { action: 'body.download', sessionId: 'owner-session', role: 'agentConfig' }, owner.accessToken, 400)
      await businessCall('data-platform-server', { action: 'body.download', sessionId: 'owner-session', sha256: agentConfigDigest }, owner.accessToken, 400)
      const ownerBody = (await businessCall('data-platform-server', { action: 'body.status', sessionId: 'owner-session' }, owner.accessToken)) as { objects: Array<{ role: string }> }
      checkpoint.equal(ownerBody.objects.some(object => object.role === 'agentConfig'), false, '环境观察不参与正文体检')

      const events = (await businessCall('session-data-consumer', { action: 'internal.session-data.events', schema: 'internal-session-events/1.0', sessionId: 'owner-session' }, owner.accessToken)) as {
        stream: { generation: number; currentGeneration: number; coverage: { present: boolean; eventCount: number; state: string; windowCount: number; gapRangesAvailable: boolean } }
        events: Array<{ sequence: number; eventType: string; batchId: string }>
        batchRefs: Array<{ batchId: string; completeness: string; processing: string; payload: { sha256: string; sizeBytes: number } }>
        warnings: string[]
      }
      checkpoint.equal(events.stream.coverage.present, true)
      checkpoint.equal(events.stream.coverage.eventCount, 2)
      checkpoint.equal(events.stream.coverage.state, 'complete')
      checkpoint.equal(events.stream.coverage.windowCount, 1)
      checkpoint.equal(events.stream.coverage.gapRangesAvailable, false)
      checkpoint.equal(events.stream.generation, 0)
      checkpoint.equal(events.events.length, 2)
      checkpoint.equal(events.events[0]!.batchId, 'owner-session:0:1-2')
      checkpoint.equal(events.batchRefs[0]!.batchId, 'owner-session:0:1-2')
      checkpoint.equal(events.batchRefs[0]!.payload.sha256, windowDigest)
      checkpoint.equal(events.batchRefs[0]!.payload.sizeBytes, rawWindow.length)

      const eventContent = (await businessCall('session-data-consumer', { action: 'internal.session-data.events.content', schema: 'internal-session-event-content/1.0', sessionId: 'owner-session',
        items: [{ batchId: 'owner-session:0:1-2', sha256: windowDigest, generation: 0 }] }, owner.accessToken)) as { items: Array<{ status: string; ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } & Record<string, unknown> }> }
      checkpoint.equal(eventContent.items[0]!.status, 'ticket')
      checkpoint.equal(Object.hasOwn(eventContent.items[0]!.ticket!, 'key'), false)
      const windowDownload = await fetch(eventContent.items[0]!.ticket!.url, { method: eventContent.items[0]!.ticket!.method, headers: eventContent.items[0]!.ticket!.headers })
      checkpoint.ok(eventContent.items[0]!.ticket!.successStatuses.includes(windowDownload.status))
      checkpoint.equal(Buffer.from(await windowDownload.arrayBuffer()).toString(), rawWindow.toString(), '事件批次原文必须原样可取回')

      await businessCall('session-data-consumer', indexInput({ surprise: true }), owner.accessToken, 400)
      await businessCall('session-data-consumer', indexInput({ schema: 'internal-session-index/2.0' }), owner.accessToken, 400)

      const seedPool = new Pool({ connectionString: platformUrl.toString(), max: 1 })
      try {
        for (const [sessionId, observed] of [
          ['tie-a', '2031-01-01T00:00:00.123999Z'],
          ['tie-b', '2031-01-01T00:00:00.123456Z'],
          ['tie-c', '2031-01-01T00:00:00.123000Z'],
        ] as const) {
          await seedPool.query('INSERT INTO sessions (tenant, external_session_id, user_id, content_hash, observed_at) VALUES ($1, $2, $3, $4, $5::timestamptz)',
            ['default', sessionId, owner.userId, ownerSession.digest, observed])
        }
      } finally { await seedPool.end() }
      const paged: string[] = []
      let pageCursor: string | undefined
      do {
        const page = (await businessCall('session-data-consumer', indexInput({ limit: 1, ...(pageCursor === undefined ? {} : { cursor: pageCursor }) }), owner.accessToken)) as {
          items: Array<{ sessionId: string }>
          page: { hasMore: boolean; nextCursor?: string }
        }
        paged.push(...page.items.map(item => item.sessionId))
        pageCursor = page.page.hasMore ? page.page.nextCursor : undefined
      } while (pageCursor !== undefined)
      checkpoint.ok(paged.includes('tie-a') && paged.includes('tie-b') && paged.includes('tie-c'), `同毫秒微秒平局翻页不得丢行（实际顺序：${paged.join(',')}）`)
      checkpoint.equal(new Set(paged).size, paged.length, '翻页不得重复')
      checkpoint.deepEqual(paged.slice(0, 4), ['tie-a', 'tie-b', 'tie-c', 'owner-session'], '微秒降序与毫秒截断回归都不得改变全序')

      const { SharedSessionClient } = await import('../../../domain/data-platform/src/client/shared-session/client.js')
      const { mkdir } = await import('node:fs/promises')
      const sessionId = 'aaaaaaaa-1111-2222-3333-444444444444', sessionsRoot = join(root, 'native-sessions'), nativeDir = join(sessionsRoot, 'aaaaaaaa1111')
      await mkdir(nativeDir, { recursive: true, mode: 0o700 })
      const native = { meta: { schema_version: 1, app_version: '0.29.2', session_id: sessionId, kind: 'chat', primary_cwd: root, title: 'Unified legacy corpus', message_count: 3 }, session_checkpoint_id: 'legacy-fixed', state: { turn_counter: 2, total_session_tokens: 321, messages: [{ role: 'user', contents: [{ type: 'text', text: '中文😀 input' }], additional_properties: { _chrys_created_at: '2026-11-01T00:00:01.000Z' } }, { role: 'assistant', contents: [{ type: 'function_call', name: 'write_file', arguments: '{"path":"a.ts","content":"export const n=1"}' }] }], compressed_msgs: [{ messages: [{ role: 'assistant', contents: [{ type: 'text', text: 'compressed history retained' }], additional_properties: { _chrys_created_at: '2026-10-31T23:59:59.000Z' } }] }] } }
      const nativeBytes = Buffer.from(JSON.stringify(native)); await writeFile(join(nativeDir, 'session.json'), nativeBytes, { mode: 0o600 })
      const client = new SharedSessionClient(join(root, 'collector'), () => true, undefined, () => false)
      const account = { contractVersion: 1 as const, subject: owner.userId, serviceBindingId: `sha256:${'a'.repeat(64)}` }
      const channel = async (component: string, raw: unknown) => {
        const command = raw as any
        checkpoint.equal(component, 'account-access', 'Ordinary report collection requires no Task or sharing provider')
        if (command.action === 'request-identity') return account
        if (command.action === 'content.upload') {
          checkpoint.deepEqual(command.expectedIdentity, account)
          checkpoint.equal(command.componentId, 'data-platform-server')
          const bytes = await readFile(command.path)
          const response = await fetch(`${business!.url}/business/${command.componentId}/content-upload`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${owner.accessToken}`,
              'content-type': 'application/octet-stream',
              'x-icode-content-reference': Buffer.from(JSON.stringify(command.reference), 'utf8').toString('base64url'),
            },
            body: new Uint8Array(bytes),
          })
          checkpoint.equal(response.status, 200, await response.clone().text())
          return response.json()
        }
        checkpoint.equal(command.action, 'invoke-bound'); checkpoint.deepEqual(command.expectedIdentity, account); checkpoint.equal(command.componentId, 'data-platform-server')
        return businessCall('data-platform-server', command.input, owner.accessToken)
      }
      let captured = await client.captureReport({ sessionsRoot, sessionId, generation: 0 }, channel)
      while ('pending' in captured) captured = await client.captureReport({ sessionsRoot, sessionId, generation: 0 }, channel)
      if (!('sourceSnapshot' in captured)) throw new Error('Expected a completed ordinary source')
      for (let n = 0; n < 8; n++) { if ((await client.call({ action: 'shared-session.drain' }, channel) as { remaining: number }).remaining === 0) break }
      const report = { action: 'session.put', schema: 'session/1.0', sessionId, generation: 0, sequence: 1, contentHash: captured.index.contentHash, meta: captured.index.meta, turns: [], snapshot: { ...captured.sourceSnapshot, source: captured.sourceSnapshot.source } }
      const codeBytes = Buffer.from(JSON.stringify({ schema: 'code-change/1.0', sessionId, files: [] })), codeSha = createHash('sha256').update(codeBytes).digest('hex')
      const begun = await businessCall('data-platform-server', { action: 'object.begin', objects: [{ sha256: codeSha, sizeBytes: codeBytes.length, channel: 'codeChange' }] }, owner.accessToken) as any
      const item = begun.items[0]; checkpoint.equal(item.status, 'ticket')
      const uploaded = await fetch(item.ticket.url, { method: item.ticket.method, headers: item.ticket.headers, body: codeBytes }); checkpoint.ok(item.ticket.successStatuses.includes(uploaded.status)); await uploaded.body?.cancel()
      await businessCall('data-platform-server', { action: 'object.verify', items: [{ sha256: codeSha, uploadId: item.uploadId }] }, owner.accessToken)
      const archiveInput = { action: 'session.archive.put', schema: 'session-archive/1.0', sessionId, generation: 0, branchId: 'legacy-main', turn: 2, capturedAt: '2026-11-07T00:00:00.000Z', snapshot: report.snapshot, codeChange: { sha256: codeSha, size: codeBytes.length, fileCount: 0 } }
      await businessCall('data-platform-server', archiveInput, owner.accessToken); checkpoint.equal((await businessCall('data-platform-server', archiveInput, owner.accessToken) as any).outcome, 'duplicate')
      checkpoint.equal((await businessCall('data-platform-server', report, owner.accessToken) as any).outcome, 'stored')
      checkpoint.equal((await businessCall('data-platform-server', report, owner.accessToken) as any).outcome, 'duplicate')
      const reusedEventBatch = {
        action: 'eventBatch.put', schema: 'event-batch/1.0', sessionId, generation: 0, batchId: sessionId + ':0:1-1',
        sequence: 1, firstSequence: 1, lastSequence: 1, eventCount: 1, unparsedCount: 0, gapCount: 0, completeness: 'complete',
        payloadSource: report.snapshot.source, payloadSha256: report.snapshot.sha256, payloadSize: report.snapshot.size,
        events: [{ eventId: 'shared-source-1', sequence: 1, eventType: 'turn.started', turnId: 't1', occurredAt: '2026-11-07T00:00:00Z' }],
      }
      await businessCall('data-platform-server', { ...reusedEventBatch, payloadSize: reusedEventBatch.payloadSize + 1 }, owner.accessToken, 409)
      checkpoint.equal((await businessCall('data-platform-server', reusedEventBatch, owner.accessToken) as any).outcome, 'stored')
      checkpoint.equal((await businessCall('data-platform-server', reusedEventBatch, owner.accessToken) as any).outcome, 'duplicate')
      const batchContent = await businessCall('session-data-consumer', {
        action: 'internal.session-data.events.content', schema: 'internal-session-event-content/1.0', sessionId,
        items: [{ batchId: reusedEventBatch.batchId, sha256: reusedEventBatch.payloadSha256, generation: 0 }],
      }, owner.accessToken) as any
      checkpoint.equal(batchContent.items[0].status, 'snapshot')
      checkpoint.equal(batchContent.items[0].snapshot.snapshotRef.streamId, report.snapshot.source.streamId)
      const detail = await businessCall('data-platform-server', { action: 'sessions.get', sessionId }, owner.accessToken) as any
      checkpoint.equal(detail.session.messages, 3); checkpoint.equal(detail.session.turns, 2); checkpoint.equal(detail.session.totalTokens, 321)
      const indexed = await businessCall('session-data-consumer', indexInput(), owner.accessToken) as any
      const completed = indexed.items.find((item: any) => item.sessionId === sessionId)
      checkpoint.equal(completed.createdAt, captured.index.meta.createdAt)
      checkpoint.equal(completed.capture.schemaVersion, 1); checkpoint.equal(completed.capture.producerVersion, '0.29.2')
      const metadataPool = new Pool({ connectionString: platformUrl.toString(), max: 1 })
      try {
        const row = (await metadataPool.query('SELECT format_version FROM sessions WHERE tenant=$1 AND external_session_id=$2', ['default', sessionId])).rows[0]
        checkpoint.equal(row.format_version, 1, 'The trusted ingestion scan must retain the actual report format version')
      } finally { await metadataPool.end() }
      const archive = await businessCall('data-platform-server', { action: 'session.archive.get', sessionId }, owner.accessToken) as any
      const fixed = archive.final.sessionSnapshot.ref
      checkpoint.equal(fixed.streamId, captured.sourceSnapshot.source.streamId); checkpoint.equal(archive.final.codeChange.sha256, codeSha)
      const legacyDownload = await businessCall('data-platform-server', { action: 'body.download', sessionId, role: 'snapshot' }, owner.accessToken) as any
      checkpoint.equal(legacyDownload.kind, 'session-snapshot'); checkpoint.equal(legacyDownload.snapshotRef.snapshotId, fixed.snapshotId)
      const read = async (path?: string[]) => businessCall('session-data-consumer', { action: 'internal.session-data.content', schema: 'internal-session-content/1.0', items: [{ sessionId, sha256: captured.index.contentHash, generation: 0, ...(path ? { snapshotId: fixed.snapshotId, path } : {}) }] }, owner.accessToken) as Promise<any>
      const manifest = await read([fixed.root.sha256]); checkpoint.equal(manifest.items[0].status, 'snapshot')
      const chunk = manifest.items[0].content.page.children[0], chunkResponse = await read([fixed.root.sha256, chunk.sha256]), ticket = chunkResponse.items[0].content.ticket
      const download = await fetch(ticket.url, { headers: ticket.headers }); checkpoint.ok(ticket.successStatuses.includes(download.status)); checkpoint.deepEqual(Buffer.from(await download.arrayBuffer()), nativeBytes)
      const totals = await businessCall('data-platform-server', { action: 'sessions.list', limit: 100 }, owner.accessToken) as any
      checkpoint.equal(totals.items.filter((value: any) => value.sessionId === sessionId).length, 1); checkpoint.equal(totals.items.reduce((n: number, value: any) => n + value.totalTokens, 0), 321)
      await captured.release()
    } catch (error) { failure = error; throw error } finally {
      const errors: unknown[] = []
      for (const cleanup of [
        () => business?.close(),
        async () => { if (dbCreated) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`) },
        () => admin.end(),
        () => rm(root, { recursive: true, force: true }),
      ]) {
        try { await cleanup() } catch (error) { errors.push(error) }
      }
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
      if (errors.length) throw new AggregateError(failure === undefined ? errors : [failure, ...errors], 'internal session data test cleanup failed')
    }
  })
})
