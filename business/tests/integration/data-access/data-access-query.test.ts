// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packDataAccessServer } from '../../../domain/data-access/pack.js'
import type { DataAccessEvent, DataRecordBody, ItemsQueryResponse, ObjectGetResponse, RecordGetResponse, SessionTreeResponse, StatsDimensionBucket, StatsQueryResponse } from '../../../../business/domain/data-access/src/contract.js'
import { packAccountService } from '../../../foundation/account-access/pack.js'
import type { BusinessSession } from '../../../../business/foundation/account-access/src/contract.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { configureGroupAdministrators, resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { dataAccessTestKeys, fixtureEvent, fixtureEvents, fixtureObjectBytes, seedEvents, seedProxyObject, waitForProjection, auditEntries, dataAccessObjectsRoot, dataPlatformSchemaFor, provisionDataAccessTestSchema, dropDataAccessTestSchema, signedDataAccessRelease } from '../../support/data-access/harness.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'

type DependencyDeclaration = { componentId: string; version: string }

flowTest('data-access query slice serves filtered, paginated records with freshness and audit over the event-fed projection', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-query-'))
    await resetPluginStores()
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
    const schema = await provisionDataAccessTestSchema(root, false)
    const options = { dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions(), recordTelemetry: (record: TelemetryRecord) => records.push(record) }
    const app = await createBusinessHost(options)
    const call = async (input: unknown, credential?: string) => fetch(`${app.url}/business/data-access-server/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }),
    })
    const query = async (input: unknown, credential?: string) => {
      const response = await call(input, credential)
      return { status: response.status, body: await response.json() as Record<string, unknown> & { error?: string } }
    }
    const account = (input: unknown) => fetch(`${app.url}/business/account-access-server/call`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
    })
    const teamCall = (input: unknown, credential: string) => fetch(`${app.url}/business/team-groups-server/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify({ input }),
    })
    const install = async (componentId: string, version: string, bytes: Buffer, dependencies?: ComponentDependency[]) => {
      const response = await fetch(`${app.url}/components/apply`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
        body: JSON.stringify({ release: signedDataAccessRelease(componentId, version, bytes, dependencies), artifact: bytes.toString('base64') }),
      })
      checkpoint.equal(response.status, 200, await response.text())
    }
    try {
      const identity = join(root, 'identity.json')
      await packAccountService('3.1.4', identity)
      await install('account-access-server', '3.1.4', await readFile(identity))
      const register = async (username: string): Promise<BusinessSession> => {
        const registered = await account({ action: 'register', username, password: `${username}-password` })
        checkpoint.equal(registered.status, 200)
        return await registered.json() as BusinessSession
      }
      const session = await register('owner')
      const wang = await register('u_wang')
      const li = await register('u_li')
      const groupsArtifact = join(root, 'groups.json')
      await packTeamGroupsService('2.0.4', groupsArtifact)
      await install('team-groups-server', '2.0.4', await readFile(groupsArtifact), JSON.parse(await readFile(groupsArtifact, 'utf8')).dependencies)
      const artifact = join(root, 'data-access-server.json')
      await packDataAccessServer('1.1.0', artifact)
      await install('data-access-server', '1.1.0', await readFile(artifact), [{ componentId: 'team-groups-server', range: '>=1.3.0-0 <3.0.0-0', initializationActions: [] }, { componentId: 'account-access-server', range: '>=1.0.0-0 <5.0.0-0' }])
      const token = session.accessToken
      await configureGroupAdministrators(app.url, options.token, [session.userId])
      const created = await teamCall({ action: 'create', name: 'data-team' }, token)
      const group = (await created.json()) as { id: string }
      checkpoint.equal(created.status, 200, JSON.stringify(group))
      for (const member of [wang, li]) {
        checkpoint.equal((await teamCall({ action: 'add-member', groupId: group.id, userId: member.userId }, token)).status, 200)
      }
      checkpoint.equal((await query({ action: 'sharing.set', group_id: group.id, enabled: true }, token)).status, 200, '开启本群数据共享')

      const dpSchema = dataPlatformSchemaFor(schema)
      if (dpSchema === undefined) throw new Error('each harness schema is paired with a data-platform fixture schema')
      for (const enrichedKey of ['sess_77b1', 'sess_9f2c']) {
        const enrichedBytes = fixtureObjectBytes(enrichedKey)
        const enrichedSha = sha256(enrichedBytes)
        await seedProxyObject(dpSchema, dataAccessObjectsRoot(root), {
          sha256: enrichedSha, bytes: enrichedBytes, channel: 'session', location: `session/${enrichedSha.slice(0, 2)}/${enrichedSha}`,
        })
      }
      for (const tamperedKey of ['sess_4b8e', 'sess_1a77']) {
        const declaredSha = sha256(fixtureObjectBytes(tamperedKey))
        const tamperedBytes = Buffer.from(JSON.stringify({ state: { messages: [{ role: 'user', contents: [{ type: 'text', text: `${tamperedKey} tampered` }] }] } }))
        await seedProxyObject(dpSchema, dataAccessObjectsRoot(root), {
          sha256: declaredSha, bytes: tamperedBytes, channel: 'session', location: `tampered/${declaredSha.slice(0, 2)}/${declaredSha}`,
        })
      }

      const memberIds: Record<'u_wang' | 'u_li', string> = { u_wang: wang.userId, u_li: li.userId }
      const visibleEvents = fixtureEvents.map(event => event.type === 'record.upsert'
        ? { ...event, user_id: memberIds[event.user_id as 'u_wang' | 'u_li'] ?? session.userId }
        : event)
      const seededSeqs = await seedEvents(schema, visibleEvents)
      checkpoint.ok(seededSeqs.every(seq => Number.isInteger(seq)), 'seeded events must be assigned a seq by the store')
      await waitForProjection(async () => {
        const counted = await query({ action: 'items.query', product: 'agent-session' }, token)
        return counted.body instanceof Object && 'items' in counted.body ? (counted.body as { items: unknown[] }).items.length : 0
      }, fixtureEvents.length, 'fixture events must reach the projection before query assertions')

      checkpoint.equal((await call({ action: 'products.list' })).status, 401, 'unauthenticated callers are rejected by the authorizer')
      checkpoint.equal((await call({ action: 'products.list' }, options.callToken)).status, 401, 'management and call tokens are not user credentials')
      const never = await query({ action: 'pull-tasks.create' }, token)
      checkpoint.equal(never.status, 400)
      checkpoint.match(never.body.error ?? '', /unsupported data-access action/)

      const catalogResponse = await observed.run(() => {
        const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
        traceHeaders(headers)
        return fetch(`${app.url}/business/data-access-server/call`, { method: 'POST', headers, body: JSON.stringify({ input: { action: 'products.list' } }) })
      })
      checkpoint.equal(catalogResponse.status, 200)
      const catalog = { status: catalogResponse.status, body: await catalogResponse.json() as Record<string, unknown> & { error?: string } }
      checkpoint.equal((catalog.body.products as Array<{ id: string }>).length, 1)
      checkpoint.equal((catalog.body.products as Array<{ id: string }>)[0].id, 'agent-session')
      checkpoint.deepEqual((catalog.body.products as Array<{ stats?: unknown }>)[0].stats, { records: 5, objects: 5 }, 'products.list must carry per-product stats')

      const everything = await query({ action: 'items.query', product: 'agent-session' }, token)
      checkpoint.equal(everything.status, 200)
      const all = everything.body as unknown as ItemsQueryResponse
      checkpoint.deepEqual(all.items.map(item => item.session_id), ['sess_0d3f', 'sess_9f2c', 'sess_1a77', 'sess_4b8e', 'sess_77b1'])
      checkpoint.equal(all.next_page_cursor, undefined)

      const august = await query({
        action: 'items.query', product: 'agent-session',
        filters: { started_from: '2026-08-01T00:00:00.000Z', started_before: '2026-09-01T00:00:00.000Z' },
      }, token)
      checkpoint.deepEqual((august.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_9f2c', 'sess_1a77', 'sess_4b8e'])
      const closedLeft = await query({
        action: 'items.query', product: 'agent-session',
        filters: { started_from: '2026-08-12T14:00:00.000Z', started_before: '2026-09-01T00:00:00.000Z' },
      }, token)
      checkpoint.ok((closedLeft.body as unknown as ItemsQueryResponse).items.some(item => item.session_id === 'sess_4b8e'), 'left bound is inclusive')
      const openRight = await query({
        action: 'items.query', product: 'agent-session',
        filters: { started_from: '2026-08-01T00:00:00.000Z', started_before: '2026-08-25T08:30:00.000Z' },
      }, token)
      checkpoint.deepEqual((openRight.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_4b8e'])

      const nonIso = await query({ action: 'items.query', product: 'agent-session', filters: { started_from: 'Aug 1, 2026' } }, token)
      checkpoint.equal(nonIso.status, 400)
      checkpoint.match(nonIso.body.error ?? '', /invalid data-access filter/)
      const dateOnly = await query({ action: 'items.query', product: 'agent-session', filters: { started_from: '2026-08-01' } }, token)
      checkpoint.equal(dateOnly.status, 200)
      checkpoint.equal((dateOnly.body as unknown as ItemsQueryResponse).items.length, 4)

      const parent = await query({ action: 'items.query', product: 'agent-session', filters: { team_id: ['team_hw'] } }, token)
      checkpoint.deepEqual((parent.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_0d3f', 'sess_9f2c', 'sess_1a77', 'sess_4b8e'])
      const leaf = await query({ action: 'items.query', product: 'agent-session', filters: { team_id: ['team_data'] } }, token)
      checkpoint.deepEqual((leaf.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_77b1'])
      const union = await query({ action: 'items.query', product: 'agent-session', filters: { team_id: ['team_platform', 'team_data'] } }, token)
      checkpoint.deepEqual((union.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_0d3f', 'sess_9f2c', 'sess_1a77', 'sess_77b1'])

      const both = await query({ action: 'items.query', product: 'agent-session', filters: { team_id: ['team_hw'], user_id: [wang.userId] } }, token)
      checkpoint.deepEqual((both.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_9f2c'])
      const none = await query({ action: 'items.query', product: 'agent-session', filters: { repository_identity: ['github.com/org/repo-a'], user_id: [li.userId] } }, token)
      checkpoint.equal((none.body as unknown as ItemsQueryResponse).items.length, 0)
      checkpoint.equal((none.body as unknown as ItemsQueryResponse).next_page_cursor, undefined)
      const single = await query({ action: 'items.query', product: 'agent-session', filters: { session_id: ['sess_9f2c'] } }, token)
      checkpoint.deepEqual((single.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_9f2c'])

      const pickStats = (value: unknown) => {
        const stats = value as { records: unknown; objects: unknown; users: unknown }
        return { records: stats.records, objects: stats.objects, users: stats.users }
      }
      const statsAll = await query({ action: 'stats.query', product: 'agent-session' }, token)
      checkpoint.equal(statsAll.status, 200)
      checkpoint.deepEqual(pickStats(statsAll.body), { records: 5, objects: 5, users: 3 }, '无筛选 = 授权全量口径（与 products.list stats 相同）')
      const statsAllBody = statsAll.body as Record<string, unknown>
      checkpoint.ok(Number.isFinite(Date.parse(String(statsAllBody.data_fresh_through))), 'stats.query must carry the freshness watermark')
      checkpoint.equal(statsAllBody.stale, false)
      const statsTeam = await query({ action: 'stats.query', product: 'agent-session', filters: { team_id: ['team_hw'] } }, token)
      checkpoint.deepEqual(pickStats(statsTeam.body), { records: 4, objects: 4, users: 3 }, 'team_hw 命中与列表相同的 4 条记录')
      const statsLeaf = await query({ action: 'stats.query', product: 'agent-session', filters: { team_id: ['team_data'] } }, token)
      checkpoint.deepEqual(pickStats(statsLeaf.body), { records: 1, objects: 1, users: 1 }, '本级 team_id 命中 team_path 为空的记录（与列表回归同口径）')
      const statsTime = await query({ action: 'stats.query', product: 'agent-session', filters: { started_from: '2026-08-01T00:00:00.000Z', started_before: '2026-09-01T00:00:00.000Z' } }, token)
      checkpoint.deepEqual(pickStats(statsTime.body), { records: 3, objects: 3, users: 3 }, '时间区间命中与列表相同的 3 条记录')
      const statsBoth = await query({ action: 'stats.query', product: 'agent-session', filters: { team_id: ['team_hw'], user_id: [wang.userId] } }, token)
      checkpoint.deepEqual(pickStats(statsBoth.body), { records: 1, objects: 1, users: 1 }, '跨字段交集与列表相同')
      const statsNone = await query({ action: 'stats.query', product: 'agent-session', filters: { repository_identity: ['github.com/org/repo-a'], user_id: [li.userId] } }, token)
      checkpoint.deepEqual(pickStats(statsNone.body), { records: 0, objects: 0, users: 0 }, '空命中显式为零，不缺席')
      const wangStats = await query({ action: 'stats.query', product: 'agent-session' }, wang.accessToken)
      checkpoint.equal(wangStats.status, 200)
      checkpoint.deepEqual(pickStats(wangStats.body), { records: 5, objects: 5, users: 3 }, '组员的统计覆盖互读范围（同群成员记录）')
      const statsGroup = await query({ action: 'stats.query', product: 'agent-session', group_ids: [group.id] }, token)
      checkpoint.equal(statsGroup.status, 200)
      checkpoint.deepEqual(pickStats(statsGroup.body), { records: 5, objects: 5, users: 3 }, '群组收窄到本群成员并集（同群即全量）')
      checkpoint.equal((await query({ action: 'stats.query', product: 'agent-session', group_ids: ['00000000-0000-4000-8000-000000000000'] }, token)).status, 404, '不存在的群组同形 404')
      const badGroup = await query({ action: 'stats.query', product: 'agent-session', group_ids: ['not-a-uuid'] }, token)
      checkpoint.equal(badGroup.status, 400, '非 UUID 群组 id 400')
      checkpoint.match(badGroup.body.error ?? '', /invalid data-access group filter/)
      checkpoint.equal((await query({ action: 'stats.query', product: 'no-such-product' }, token)).status, 404)
      const badStatsFilter = await query({ action: 'stats.query', product: 'agent-session', filters: { started_from: 'Aug 1, 2026' } }, token)
      checkpoint.equal(badStatsFilter.status, 400)
      checkpoint.match(badStatsFilter.body.error ?? '', /invalid data-access filter/)
      const extraField = await query({ action: 'stats.query', product: 'agent-session', limit: 2 }, token)
      checkpoint.equal(extraField.status, 400)
      checkpoint.match(extraField.body.error ?? '', /unexpected data-access request fields/)
      checkpoint.equal((await call({ action: 'stats.query', product: 'agent-session' })).status, 401)

      checkpoint.equal((statsAll.body as { teams?: unknown }).teams, 3, '无筛选 stats.query 携带 teams = 3')
      const statsDataTeam = await query({ action: 'stats.query', product: 'agent-session', filters: { team_id: ['team_data'] } }, token)
      checkpoint.equal((statsDataTeam.body as { teams?: unknown }).teams, 1, 'team_data 命中 1 条记录，teams = 1')
      const dimensioned = await query({ action: 'stats.query', product: 'agent-session', dimensions: ['model', 'tool', 'user', 'team'] }, token)
      checkpoint.equal(dimensioned.status, 200)
      const dimensionedBody = dimensioned.body as unknown as StatsQueryResponse
      checkpoint.deepEqual(dimensionedBody.by_dimension?.model, [{ value: 'chrys-max', records: 5 }], 'model 桶：五条记录同为 chrys-max')
      checkpoint.deepEqual(dimensionedBody.by_dimension?.tool, [
        { value: 'edit_file', records: 5 }, { value: 'run_tests', records: 3 },
      ], 'tool 桶：edit_file 全覆盖 5 条，run_tests 3 条（按记录数降序）')
      const byValue = (buckets: StatsDimensionBucket[] | undefined) => [...(buckets ?? [])].sort((a, b) => a.value.localeCompare(b.value))
      checkpoint.deepEqual(byValue(dimensionedBody.by_dimension?.user), byValue([
        { value: session.userId, records: 2 }, { value: wang.userId, records: 2 }, { value: li.userId, records: 1 },
      ]), 'user 桶值是真实账号 ID：owner/wang 各 2 条、li 1 条（与列表命中集一致）')
      checkpoint.deepEqual(dimensionedBody.by_dimension?.team, [
        { value: 'team_platform', records: 3 }, { value: 'team_data', records: 1 }, { value: 'team_hw', records: 1 },
      ], 'team 桶：team_platform 3 条，team_data/team_hw 各 1 条（同数按值字典序）')
      const teamHwTools = await query({ action: 'stats.query', product: 'agent-session', filters: { team_id: ['team_hw'] }, dimensions: ['tool'] }, token)
      checkpoint.equal(teamHwTools.status, 200)
      checkpoint.deepEqual((teamHwTools.body as unknown as StatsQueryResponse).by_dimension?.tool, [
        { value: 'edit_file', records: 4 }, { value: 'run_tests', records: 3 },
      ], 'team_hw 命中 4 条记录的 tool 桶与同筛选列表命中集一致')
      for (const dimensions of [['model', 'model'], ['bogus'], [], 'model']) {
        const rejected = await query({ action: 'stats.query', product: 'agent-session', dimensions }, token)
        checkpoint.equal(rejected.status, 400, `dimensions ${JSON.stringify(dimensions)} must be rejected`)
        checkpoint.match(rejected.body.error ?? '', /invalid data-access stats dimensions/)
      }

      const userDetail = await query({ action: 'stats.query', product: 'agent-session', dimensions: ['user_detail'] }, token)
      checkpoint.equal(userDetail.status, 200)
      checkpoint.deepEqual(byValue((userDetail.body as unknown as StatsQueryResponse).by_dimension?.user_detail), byValue([
        { value: session.userId, records: 2, last_active: '2026-09-02T16:45:00.000Z', top_model: 'chrys-max' },
        { value: wang.userId, records: 2, last_active: '2026-08-30T09:12:00.000Z', top_model: 'chrys-max' },
        { value: li.userId, records: 1, last_active: '2026-08-12T14:00:00.000Z', top_model: 'chrys-max' },
      ]), 'user_detail 桶：owner/wang 各 2 条、li 1 条，各带最近活跃与最常用模型')
      const userDetailTeam = await query({ action: 'stats.query', product: 'agent-session', filters: { team_id: ['team_hw'] }, dimensions: ['user_detail'] }, token)
      checkpoint.equal(userDetailTeam.status, 200)
      checkpoint.deepEqual(byValue((userDetailTeam.body as unknown as StatsQueryResponse).by_dimension?.user_detail), byValue([
        { value: session.userId, records: 2, last_active: '2026-09-02T16:45:00.000Z', top_model: 'chrys-max' },
        { value: wang.userId, records: 1, last_active: '2026-08-30T09:12:00.000Z', top_model: 'chrys-max' },
        { value: li.userId, records: 1, last_active: '2026-08-12T14:00:00.000Z', top_model: 'chrys-max' },
      ]), 'team_hw 筛选下 user_detail：owner 2 条、wang/li 各 1 条')
      const mixed = await query({ action: 'stats.query', product: 'agent-session', dimensions: ['model', 'user_detail'] }, token)
      checkpoint.equal(mixed.status, 200)
      const mixedBody = mixed.body as unknown as StatsQueryResponse
      checkpoint.deepEqual(mixedBody.by_dimension?.model, [{ value: 'chrys-max', records: 5 }], '混用时 model 桶保持 TopN 形态')
      checkpoint.equal(mixedBody.by_dimension?.user_detail?.length, 3, '混用时 user_detail 同带 3 桶')
      checkpoint.ok(mixedBody.by_dimension?.user_detail?.every(bucket => bucket.last_active !== undefined && bucket.top_model === 'chrys-max'), '混用时 user_detail 桶携带明细字段')

      const pageOne = await query({ action: 'items.query', product: 'agent-session', limit: 2 }, token)
      const firstPage = pageOne.body as unknown as ItemsQueryResponse
      checkpoint.deepEqual(firstPage.items.map(item => item.session_id), ['sess_0d3f', 'sess_9f2c'])
      checkpoint.ok(firstPage.next_page_cursor)
      const pageTwo = await query({ action: 'items.query', product: 'agent-session', limit: 2, page_cursor: firstPage.next_page_cursor }, token)
      const secondPage = pageTwo.body as unknown as ItemsQueryResponse
      checkpoint.deepEqual(secondPage.items.map(item => item.session_id), ['sess_1a77', 'sess_4b8e'])
      checkpoint.ok(secondPage.next_page_cursor)
      const pageThree = await query({ action: 'items.query', product: 'agent-session', limit: 2, page_cursor: secondPage.next_page_cursor }, token)
      const thirdPage = pageThree.body as unknown as ItemsQueryResponse
      checkpoint.deepEqual(thirdPage.items.map(item => item.session_id), ['sess_77b1'])
      checkpoint.equal(thirdPage.next_page_cursor, undefined)

      const clamped = await query({ action: 'items.query', product: 'agent-session', limit: 100000 }, token)
      checkpoint.equal(clamped.status, 200)
      checkpoint.equal((clamped.body as unknown as ItemsQueryResponse).items.length, 5)
      for (const limit of [0, 1.5, '2']) {
        const rejected = await query({ action: 'items.query', product: 'agent-session', limit }, token)
        checkpoint.equal(rejected.status, 400, `limit ${String(limit)} must be rejected`)
      }

      const mismatchedFilters = await query({
        action: 'items.query', product: 'agent-session', limit: 2,
        filters: { team_id: ['team_hw'] }, page_cursor: firstPage.next_page_cursor,
      }, token)
      checkpoint.equal(mismatchedFilters.status, 400)
      checkpoint.match(mismatchedFilters.body.error ?? '', /^filter_mismatch:/)
      const mismatchedLimit = await query({ action: 'items.query', product: 'agent-session', limit: 3, page_cursor: firstPage.next_page_cursor }, token)
      checkpoint.equal(mismatchedLimit.status, 400)
      checkpoint.match(mismatchedLimit.body.error ?? '', /^filter_mismatch:/)
      const garbage = await query({ action: 'items.query', product: 'agent-session', limit: 2, page_cursor: 'garbage' }, token)
      checkpoint.equal(garbage.status, 400)
      checkpoint.match(garbage.body.error ?? '', /^cursor_invalid:/)
      const tampered = firstPage.next_page_cursor!.slice(0, -2) + (firstPage.next_page_cursor!.endsWith('A') ? 'B' : 'A')
      const tamperedPage = await query({ action: 'items.query', product: 'agent-session', limit: 2, page_cursor: tampered }, token)
      checkpoint.equal(tamperedPage.status, 400)
      checkpoint.match(tamperedPage.body.error ?? '', /^cursor_invalid:/)

      const record = await query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, token)
      checkpoint.equal(record.status, 200)
      const body = record.body as unknown as RecordGetResponse
      checkpoint.equal(body.object.ref, 'obj_demo_9f2c')
      checkpoint.equal(body.index.model, 'chrys-max')
      checkpoint.ok(body.ended_at)
      checkpoint.ok(Number.isFinite(Date.parse(body.data_fresh_through!)), 'items.get must carry the freshness watermark')
      checkpoint.equal(typeof body.projection_lag_seconds, 'number')
      checkpoint.equal(body.stale, false, 'a just-projected record must not be stale')
      const absent = await query({ action: 'items.get', product: 'agent-session', key: 'sess_4b8e' }, token)
      checkpoint.equal(absent.status, 200)
      const absentBody = absent.body as unknown as DataRecordBody
      checkpoint.ok(!('ended_at' in absentBody), '⊘ ended_at must be omitted, not null')
      checkpoint.ok(!('lineage' in absentBody), '⊘ lineage must be omitted, not null')
      checkpoint.equal((await query({ action: 'items.get', product: 'agent-session', key: 'sess_missing' }, token)).status, 404)


      const object = await query({ action: 'objects.get', object_id: 'obj_demo_9f2c' }, token)
      checkpoint.equal(object.status, 200)
      const objectBody = object.body as unknown as ObjectGetResponse
      checkpoint.equal(sha256(Buffer.from(JSON.stringify(objectBody.content))), objectBody.sha256)
      checkpoint.equal(Buffer.byteLength(JSON.stringify(objectBody.content)), objectBody.bytes)
      checkpoint.equal((objectBody.content as { session_id: string }).session_id, 'sess_9f2c')
      checkpoint.equal((await query({ action: 'objects.get', object_id: 'obj_missing' }, token)).status, 404)

      const bigBody = { state: { messages: [{ role: 'user', text: 'x'.repeat(4096) }] } }
      const bigBytes = Buffer.from(JSON.stringify(bigBody))
      const bigSha = sha256(bigBytes)
      const bigLocation = `session/${bigSha.slice(0, 2)}/${bigSha}`
      await seedProxyObject(dpSchema, dataAccessObjectsRoot(root), { sha256: bigSha, bytes: bigBytes, channel: 'session', location: bigLocation })
      const bigEvent: DataAccessEvent = {
        ...fixtureEvent({
          record_key: 'sess_bigobj', team_id: 'team_hw', team_path: ['team_hw'], user_id: session.userId,
          started_at: '2026-09-10T08:00:00.000Z', snapshot_id: 'snap_big', checkpoint_reason: 'session_end',
          repository_identities: ['github.com/org/repo-a'],
        }),
        object: { ref: 'obj_demo_bigobj', sha256: bigSha, format_version: 2, bytes: bigBytes.length, external: { producer: 'data-platform', channel: 'session' } },
      }
      await seedEvents(schema, [bigEvent])
      await waitForProjection(async () => {
        const counted = await query({ action: 'items.query', product: 'agent-session' }, token)
        return counted.body instanceof Object && 'items' in counted.body ? (counted.body as { items: unknown[] }).items.length : 0
      }, fixtureEvents.length + 1, 'the large object record must reach the projection before max_bytes assertions')

      const clipped = await query({ action: 'objects.get', object_id: 'obj_demo_bigobj', max_bytes: 1024 }, token)
      checkpoint.equal(clipped.status, 200)
      const clippedBody = clipped.body as unknown as ObjectGetResponse
      checkpoint.equal(clippedBody.truncated, true)
      checkpoint.equal(typeof clippedBody.content, 'string', 'truncated content is the raw prefix string, not a parsed object')
      checkpoint.equal(clippedBody.content, bigBytes.subarray(0, 1024).toString('utf8'), 'truncated content must equal the first max_bytes bytes of the stored file')
      checkpoint.equal(clippedBody.sha256, bigSha, 'sha256 stays the full object digest')
      checkpoint.equal(clippedBody.bytes, bigBytes.length, 'bytes stays the full object size')

      const exact = await query({ action: 'objects.get', object_id: 'obj_demo_bigobj', max_bytes: bigBytes.length }, token)
      checkpoint.equal(exact.status, 200)
      checkpoint.equal('truncated' in exact.body, false, 'a body exactly within the budget is not truncated')
      checkpoint.deepEqual((exact.body as unknown as ObjectGetResponse).content, bigBody)

      const whole = await query({ action: 'objects.get', object_id: 'obj_demo_bigobj' }, token)
      checkpoint.equal(whole.status, 200)
      checkpoint.equal('truncated' in whole.body, false, 'without max_bytes the response must not carry truncated')
      checkpoint.deepEqual((whole.body as unknown as ObjectGetResponse).content, bigBody)

      for (const maxBytes of [0, 524_289, 1.5]) {
        const rejected = await query({ action: 'objects.get', object_id: 'obj_demo_bigobj', max_bytes: maxBytes }, token)
        checkpoint.equal(rejected.status, 400, `max_bytes ${String(maxBytes)} must be rejected`)
        checkpoint.match(rejected.body.error ?? '', /invalid data-access max_bytes/)
      }

      for (const response of [all, firstPage, thirdPage]) {
        checkpoint.equal(typeof response.data_fresh_through, 'string')
        checkpoint.ok(Number.isFinite(Date.parse(response.data_fresh_through!)))
        checkpoint.ok(Number.isInteger(response.projection_lag_seconds) && response.projection_lag_seconds! >= 0)
        checkpoint.equal(response.stale, response.projection_lag_seconds! > 600)
      }

      checkpoint.equal((await query({ action: 'items.query', product: 'no-such-product' }, token)).status, 404)

      const expectedMessageStats = { total: 6, input: 1, thinking: 1, output: 1, tool_call: 1, tool_result: 1, other: 1, turns: 1 }
      const managementSnapshot = async () => {
        const response = await fetch(`${app.url}/components/data-access-server/snapshot`, { headers: { authorization: `Bearer ${options.token}` } })
        checkpoint.equal(response.status, 200, 'management snapshot must stay reachable')
        return await response.json() as { enrichment?: { pending: number; failed: number; last_error?: string } }
      }
      await waitForProjection(async () => {
        const enrichment = (await managementSnapshot()).enrichment
        return enrichment !== undefined && enrichment.pending === 1 ? 1 : 0
      }, 1, 'the enrichment worker must drain all but the deferred 404 record')

      for (const enrichedKey of ['sess_77b1', 'sess_9f2c']) {
        const got = await query({ action: 'items.get', product: 'agent-session', key: enrichedKey }, token)
        checkpoint.equal(got.status, 200)
        checkpoint.deepEqual((got.body as Record<string, unknown>).message_stats, expectedMessageStats, `${enrichedKey} 的消息统计与手工数期望一致`)
        checkpoint.ok(!('message_stats_error' in got.body), `${enrichedKey} 富化成功行不得携带终态失败原因（两字段互斥）`)
      }
      const failedRecord = await query({ action: 'items.get', product: 'agent-session', key: 'sess_4b8e' }, token)
      checkpoint.equal(failedRecord.status, 200)
      checkpoint.match(String((failedRecord.body as Record<string, unknown>).message_stats_error ?? ''), /sha256 与登记不符/, 'sess_4b8e 登记 sha 与文件内容不符 → 终态失败显式记账')
      checkpoint.ok(!('message_stats' in failedRecord.body), 'sess_4b8e 终态失败行不得携带 message_stats（两字段互斥）')
      const deferredRecord = await query({ action: 'items.get', product: 'agent-session', key: 'sess_0d3f' }, token)
      checkpoint.equal(deferredRecord.status, 200)
      checkpoint.ok(!('message_stats' in deferredRecord.body) && !('message_stats_error' in deferredRecord.body), 'sess_0d3f 暂不可读行保持 pending，两个统计字段都不落')
      const listedEnriched = await query({ action: 'items.query', product: 'agent-session', filters: { session_id: ['sess_77b1'] } }, token)
      checkpoint.deepEqual(((listedEnriched.body as unknown as ItemsQueryResponse).items[0] as unknown as Record<string, unknown>).message_stats, expectedMessageStats, 'items.query 行同样携带 message_stats')
      const enrichedTree = await query({ action: 'session.tree', product: 'agent-session', key: 'sess_9f2c' }, token)
      checkpoint.equal(enrichedTree.status, 200)
      checkpoint.deepEqual((enrichedTree.body as unknown as SessionTreeResponse).summary.message_stats, expectedMessageStats, 'session.tree 根节点 summary 携带 message_stats')

      const messageStats = await query({ action: 'stats.query', product: 'agent-session', filters: { session_id: ['sess_77b1', 'sess_9f2c'] }, messages: true }, token)
      checkpoint.equal(messageStats.status, 200)
      checkpoint.deepEqual((messageStats.body as unknown as StatsQueryResponse).messages,
        { total: 12, input: 2, thinking: 2, output: 2, tool_call: 2, tool_result: 2, other: 2, turns: 2, enriched_records: 2 },
        '两条已富化记录的消息统计合计（每条六类各 1 / total 6 / turns 1）')
      const messageStatsAll = await query({ action: 'stats.query', product: 'agent-session', messages: true }, token)
      checkpoint.equal(messageStatsAll.status, 200)
      checkpoint.deepEqual((messageStatsAll.body as unknown as StatsQueryResponse).messages,
        { total: 12, input: 2, thinking: 2, output: 2, tool_call: 2, tool_result: 2, other: 2, turns: 2, enriched_records: 3 },
        '全量口径计入 sess_bigobj 的零值富化行，终态失败行不计入合计')
      checkpoint.ok(!('messages' in statsAll.body), 'messages 未请求时 stats.query 响应不得携带 messages')
      const badMessages = await query({ action: 'stats.query', product: 'agent-session', messages: '1' }, token)
      checkpoint.equal(badMessages.status, 400)
      checkpoint.match(badMessages.body.error ?? '', /invalid data-access stats messages flag/)
      const enrichment = (await managementSnapshot()).enrichment
      checkpoint.deepEqual({ pending: enrichment?.pending, failed: enrichment?.failed }, { pending: 1, failed: 2 },
        'sess_4b8e/sess_1a77 终态失败显式计数，sess_0d3f 暂不可读留 pending')
      checkpoint.match(String(enrichment?.last_error ?? ''), /暂不可读 1 条/, '暂不可读显式进管理投影 last_error，不静默')

      const lateBytes = fixtureObjectBytes('sess_0d3f')
      const lateSha = sha256(lateBytes)
      await seedProxyObject(dpSchema, dataAccessObjectsRoot(root), {
        sha256: lateSha, bytes: lateBytes, channel: 'session', location: `session/${lateSha.slice(0, 2)}/${lateSha}`,
      })
      await waitForProjection(async () => {
        const snapshot = (await managementSnapshot()).enrichment
        return snapshot !== undefined && snapshot.pending === 0 ? 1 : 0
      }, 1, 'the deferred record must be enriched once its object becomes readable')
      const recovered = await query({ action: 'items.get', product: 'agent-session', key: 'sess_0d3f' }, token)
      checkpoint.equal(recovered.status, 200)
      checkpoint.deepEqual((recovered.body as Record<string, unknown>).message_stats, expectedMessageStats, 'sess_0d3f 对象补播后自动富化成功')
      checkpoint.ok(!('message_stats_error' in recovered.body), '恢复行全程不得落终态失败标记')

      const noModelBase = fixtureEvent({
        record_key: 'sess_nomodel', team_id: 'team_hw', team_path: ['team_hw'], user_id: session.userId,
        started_at: '2026-09-03T08:00:00.000Z', snapshot_id: 'snap_nomodel', checkpoint_reason: 'session_end',
        repository_identities: ['github.com/org/repo-a'],
      })
      const noModelEvent: DataAccessEvent = { ...noModelBase, index: { ...noModelBase.index, model: '' } }
      await seedEvents(schema, [noModelEvent])
      await waitForProjection(async () => (await query({ action: 'items.get', product: 'agent-session', key: 'sess_nomodel' }, token)).status === 200 ? 1 : 0, 1,
        'the no-model record must reach the projection before the dimension assertions')
      const noModelStats = await query({ action: 'stats.query', product: 'agent-session', dimensions: ['model'] }, token)
      checkpoint.equal(noModelStats.status, 200, '空 model 记录在场时 stats.query 必须正常返回（不被空桶值击垮）')
      const noModelBody = noModelStats.body as unknown as StatsQueryResponse
      checkpoint.equal(noModelBody.records, 7, '空 model 记录仍计入命中总量（5 条 fixture + sess_bigobj + sess_nomodel）')
      checkpoint.equal(noModelBody.users, 3, '空 model 记录的用户仍计入去重用户数')
      checkpoint.deepEqual(noModelBody.by_dimension?.model, [{ value: 'chrys-max', records: 6 }],
        '空串模型值不进入 model 维度分布（sess_nomodel 只进总量不进桶）')

      const audit = await auditEntries(schema)
      const entries = audit.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
      checkpoint.ok(entries.length >= 20)
      for (const entry of entries) {
        checkpoint.equal(typeof entry.at, 'string')
        checkpoint.ok(entry.subject === session.userId || entry.subject === wang.userId, 'audit subject must be a real caller identity')
        checkpoint.equal(typeof entry.action, 'string')
        checkpoint.ok(entry.status === 'ok' || entry.status === 'error')
        checkpoint.equal(typeof entry.elapsed_ms, 'number')
      }
      const objectAccess = entries.find(entry => entry.action === 'objects.get' && entry.status === 'ok')
      checkpoint.equal(objectAccess?.object_id, 'obj_demo_9f2c')
      checkpoint.equal(objectAccess?.bytes, objectBody.bytes)
      const missed = entries.find(entry => entry.action === 'items.get' && entry.status === 'error')
      checkpoint.ok(missed, 'the 404 items.get must be audited')
      const paged = entries.find(entry => entry.action === 'items.query' && entry.page === true && entry.status === 'ok')
      checkpoint.equal(paged?.limit, 2)
      checkpoint.ok(Array.isArray(paged?.filters) === false && typeof paged?.filters === 'object')
      const statsAudit = entries.find(entry => entry.action === 'stats.query' && entry.status === 'ok')
      checkpoint.ok(statsAudit, 'stats.query must be audited')
      checkpoint.equal(statsAudit?.returned, 5)
      checkpoint.ok(typeof statsAudit?.filters === 'object' && !Array.isArray(statsAudit?.filters), 'stats.query audit carries the filter payload')
      const statsDimensionAudit = entries.find(entry => entry.action === 'stats.query' && entry.status === 'ok' && entry.dimensions !== undefined)
      checkpoint.ok(statsDimensionAudit, 'the dimensioned stats.query must be audited with the dimension count')
      checkpoint.equal(statsDimensionAudit?.dimensions, 4)
      const statsMissed = entries.find(entry => entry.action === 'stats.query' && entry.status === 'error')
      checkpoint.ok(statsMissed, 'the 404 stats.query must be audited')
      checkpoint.ok(!audit.includes(token), 'audit must never contain the access token')
      checkpoint.ok(!audit.includes('demo fixture message'), 'audit must never contain object content')

      const kwBody = { state: { messages: [{ role: 'user', contents: [{ type: 'text', text: 'Keyword Alpha_100% Search Target' }] }] } }
      const kwBytes = Buffer.from(JSON.stringify(kwBody))
      const kwSha = sha256(kwBytes)
      await seedProxyObject(dpSchema, dataAccessObjectsRoot(root), {
        sha256: kwSha, bytes: kwBytes, channel: 'session', location: `session/${kwSha.slice(0, 2)}/${kwSha}`,
      })
      const kwEvent: DataAccessEvent = {
        ...fixtureEvent({
          record_key: 'sess_kw_tokens', team_id: 'team_hw', team_path: ['team_hw'], user_id: session.userId,
          started_at: '2026-09-11T08:00:00.000Z', snapshot_id: 'snap_kw', checkpoint_reason: 'session_end',
          repository_identities: ['github.com/org/repo-a'],
        }),
        object: { ref: 'obj_demo_kw_tokens', sha256: kwSha, format_version: 2, bytes: kwBytes.length, external: { producer: 'data-platform', channel: 'session' } },
        total_tokens: 98765,
      }
      await seedEvents(schema, [kwEvent])
      await waitForProjection(async () => {
        const got = await query({ action: 'items.get', product: 'agent-session', key: 'sess_kw_tokens' }, token)
        return got.status === 200 && 'message_stats' in got.body ? 1 : 0
      }, 1, 'the keyword/token record must reach projection and enrichment')

      const kwGet = await query({ action: 'items.get', product: 'agent-session', key: 'sess_kw_tokens' }, token)
      checkpoint.equal(kwGet.status, 200)
      checkpoint.equal((kwGet.body as unknown as RecordGetResponse).total_tokens, 98765, 'items.get must return total_tokens when present')
      checkpoint.ok(!('total_tokens' in absentBody), 'records without total_tokens must omit total_tokens')

      const byPreview = await query({ action: 'items.query', product: 'agent-session', filters: { query: '  alpha_100% search  ' } }, token)
      checkpoint.equal(byPreview.status, 200)
      const byPreviewBody = byPreview.body as unknown as ItemsQueryResponse
      checkpoint.deepEqual(byPreviewBody.items.map(item => item.session_id), ['sess_kw_tokens'], 'query must match persisted preview_text case-insensitively and escape LIKE wildcards')
      checkpoint.equal(byPreviewBody.items[0]?.total_tokens, 98765, 'items.query must return total_tokens when present')
      checkpoint.equal(byPreviewBody.items[0]?.preview, 'Keyword Alpha_100% Search Target')

      const byKey = await query({ action: 'items.query', product: 'agent-session', filters: { query: 'SESS_9F2C' } }, token)
      checkpoint.equal(byKey.status, 200)
      checkpoint.deepEqual((byKey.body as unknown as ItemsQueryResponse).items.map(item => item.session_id), ['sess_9f2c'], 'query must match record_key case-insensitively')

      const wildcardOnly = await query({ action: 'items.query', product: 'agent-session', filters: { query: '%%' } }, token)
      checkpoint.equal(wildcardOnly.status, 200)
      checkpoint.equal((wildcardOnly.body as unknown as ItemsQueryResponse).items.length, 0, 'LIKE metacharacters in query must match literally')

      const blankQuery = await query({ action: 'items.query', product: 'agent-session', filters: { query: '   ' } }, token)
      checkpoint.equal(blankQuery.status, 200)
      checkpoint.equal((blankQuery.body as unknown as ItemsQueryResponse).items.length, 8, 'whitespace-only query must be treated as no filter')

      const queryStats = await query({ action: 'stats.query', product: 'agent-session', filters: { query: 'ALPHA_100%' } }, token)
      checkpoint.equal(queryStats.status, 200)
      checkpoint.equal((queryStats.body as unknown as StatsQueryResponse).records, 1, 'stats.query must share the query filter semantics')

      const longQuery = await query({ action: 'items.query', product: 'agent-session', filters: { query: 'a'.repeat(129) } }, token)
      checkpoint.equal(longQuery.status, 400)
      checkpoint.match(longQuery.body.error ?? '', /invalid data-access filter: query/)
      const nonStringQuery = await query({ action: 'items.query', product: 'agent-session', filters: { query: 42 } }, token)
      checkpoint.equal(nonStringQuery.status, 400)
      checkpoint.match(nonStringQuery.body.error ?? '', /invalid data-access filter: query/)
    } finally {
      delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
      delete process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS
      await app.close()
      await rm(root, { recursive: true, force: true })
      await dropDataAccessTestSchema(schema)
    }
  })
})
