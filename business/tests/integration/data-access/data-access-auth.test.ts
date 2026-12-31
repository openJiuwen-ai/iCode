// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packDataAccessServer } from '../../../domain/data-access/pack.js'
import { packAccountService } from '../../../foundation/account-access/pack.js'
import type { BusinessSession } from '../../../../business/foundation/account-access/src/contract.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { configureGroupAdministrators, resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { dataAccessTestKeys, fixtureEvent, fixtureEvents, fixtureObjectBytes, seedEvents, seedProxyObject, auditEntries, dataAccessObjectsRoot, dataPlatformSchemaFor, provisionDataAccessTestSchema, dropDataAccessTestSchema, signedDataAccessRelease, withHarnessUsers } from '../../support/data-access/harness.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'

interface Harness {
  root: string
  schema: string
  app: Awaited<ReturnType<typeof createBusinessHost>>
  users: Record<'owner' | 'member' | 'outsider', BusinessSession>
  groups: Record<'team' | 'other', string>
  query: (input: unknown, credential?: string) => Promise<{ status: number; body: Record<string, unknown> & { error?: string } }>
}

const waitForWatermark = async (checkpoint: Assertions, url: string, managementToken: string, expected: number): Promise<void> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    const response = await fetch(`${url}/components/data-access-server/snapshot`, { headers: { authorization: `Bearer ${managementToken}` } })
    const body = await response.json() as { projection?: { applied_seq?: number } }
    checkpoint.equal(response.status, 200, JSON.stringify(body))
    if ((body.projection?.applied_seq ?? 0) >= expected) return
    checkpoint.ok(Date.now() < deadline, 'projection worker did not apply fixture events before the assertions')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const boot = async (checkpoint: Assertions, root: string, restore: boolean, recordTelemetry?: (record: TelemetryRecord) => void): Promise<Harness> => {
  const schema = await provisionDataAccessTestSchema(root, restore)
  const options = { dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions(), ...(recordTelemetry ? { recordTelemetry } : {}) }
  const app = await createBusinessHost(options)
  const harness: Harness = {
    root, schema, app,
    users: {} as Harness['users'], groups: {} as Harness['groups'],
    query: async (input, credential) => {
      const response = await fetch(`${app.url}/business/data-access-server/call`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }),
      })
      return { status: response.status, body: await response.json() as Record<string, unknown> & { error?: string } }
    },
  }
  const teamCall = async (input: unknown, credential?: string) => fetch(`${app.url}/business/team-groups-server/call`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }),
  })
  try {
    if (!restore) {
      const install = async (componentId: string, version: string, bytes: Buffer, dependencies?: ComponentDependency[]) => {
        const response = await fetch(`${app.url}/components/apply`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
          body: JSON.stringify({ release: signedDataAccessRelease(componentId, version, bytes, dependencies), artifact: bytes.toString('base64') }),
        })
        checkpoint.equal(response.status, 200, await response.text())
      }
      const packs: Array<[string, string, Buffer, ComponentDependency[] | undefined]> = []
      const identity = join(root, 'account.json')
      await packAccountService('3.1.4', identity)
      packs.push(['account-access-server', '3.1.4', await readFile(identity), undefined])
      const groups = join(root, 'groups.json')
      await packTeamGroupsService('2.0.4', groups)
      packs.push(['team-groups-server', '2.0.4', await readFile(groups), JSON.parse(await readFile(groups, 'utf8')).dependencies])
      const data = join(root, 'data.json')
      await packDataAccessServer('1.1.0', data)
      packs.push(['data-access-server', '1.1.0', await readFile(data), [{ componentId: 'team-groups-server', range: '>=1.3.0-0 <3.0.0-0', initializationActions: [] }, { componentId: 'account-access-server', range: '>=1.0.0-0 <5.0.0-0' }]])
      for (const [componentId, version, bytes, dependencies] of packs) await install(componentId, version, bytes, dependencies)
      for (const name of ['owner', 'member', 'outsider'] as const) {
        const registered = await fetch(`${app.url}/business/account-access-server/call`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: { action: 'register', username: name, password: `${name}-password` } }),
        })
        const body = await registered.json() as BusinessSession & { error?: string }
        checkpoint.equal(registered.status, 200, JSON.stringify(body))
        harness.users[name] = body
      }
      await configureGroupAdministrators(app.url, options.token, [harness.users.owner.userId, harness.users.outsider.userId])
      const created = await teamCall({ action: 'create', name: 'data-team' }, harness.users.owner.accessToken)
      const group = await created.json() as { id: string }
      checkpoint.equal(created.status, 200)
      harness.groups.team = group.id
      checkpoint.equal((await teamCall({ action: 'add-member', groupId: group.id, userId: harness.users.member.userId }, harness.users.owner.accessToken)).status, 200)
      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: group.id, enabled: true }, harness.users.owner.accessToken)).status, 200, '群主开启本群数据共享')
      const other = await teamCall({ action: 'create', name: 'outside-team' }, harness.users.outsider.accessToken)
      checkpoint.equal(other.status, 200)
      harness.groups.other = (await other.json() as { id: string }).id
      const owners = {
        owner: harness.users.owner.userId,
        u_wang: harness.users.member.userId,
        u_li: harness.users.owner.userId,
        u_zhou: harness.users.member.userId,
        u_chen: harness.users.owner.userId,
        u_ingest: harness.users.owner.userId,
      }
      await seedEvents(schema, withHarnessUsers(owners, fixtureEvents))
      await waitForWatermark(checkpoint, app.url, options.token, fixtureEvents.length)
    }
  } catch (error) {
    await app.close()
    await dropDataAccessTestSchema(schema)
    throw error
  }
  return harness
}

const serve = (observed: ReturnType<typeof bindObservedOperation>, harness: Harness, credential: string, input: unknown) => observed.run(() => {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${credential}` }
  traceHeaders(headers)
  return fetch(`${harness.app.url}/business/data-access-server/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
})

const cleanup = async (harness: Harness, env: Record<string, string>): Promise<void> => {
  await harness.app.close()
  for (const name of Object.keys(env)) delete process.env[name]
  await rm(harness.root, { recursive: true, force: true })
  await dropDataAccessTestSchema(harness.schema)
}

flowTest('成员互读：同群成员互读上报数据，退群即时失效，群主无额外特权', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-visibility-'))
    await resetPluginStores()
    let harness: Harness | undefined
    try {
      harness = await boot(checkpoint, root, false, record => records.push(record))
      const ownerToken = harness.users.owner.accessToken
      const memberToken = harness.users.member.accessToken
      const outsiderToken = harness.users.outsider.accessToken
      const outsiderId = harness.users.outsider.userId
      const targetGroupId = harness.groups.team
      const appUrl = harness.app.url
      const teamCall = async (input: unknown, credential: string) => fetch(`${appUrl}/business/team-groups-server/call`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify({ input }),
      })
      const listedKeys = async (token: string) => {
        const page = await harness!.query({ action: 'items.query', product: 'agent-session' }, token)
        return (page.body as { items: Array<{ session_id: string }> }).items.map(item => item.session_id)
      }

      const catalogResponse = await serve(observed, harness, outsiderToken, { action: 'products.list' })
      checkpoint.equal(catalogResponse.status, 200)
      const catalog = { body: await catalogResponse.json() as Record<string, unknown> & { error?: string } }
      const outsiderProducts = catalog.body.products as Array<{ can_manage?: unknown; stats?: { records: number } }>
      checkpoint.equal('can_manage' in outsiderProducts[0], false, 'products.list 不再携带 can_manage')
      checkpoint.equal(outsiderProducts[0].stats?.records, 0, '无共同群组：目录统计只见本人记录（此时为零）')
      const ownerCatalog = await harness.query({ action: 'products.list' }, ownerToken)
      const ownerProducts = ownerCatalog.body.products as Array<{ stats?: { records: number } }>
      checkpoint.equal(ownerProducts[0].stats?.records, fixtureEvents.length, '群主统计覆盖本群成员记录')

      checkpoint.deepEqual(await listedKeys(memberToken), ['sess_0d3f', 'sess_9f2c', 'sess_1a77', 'sess_4b8e', 'sess_77b1'], '成员可读本群其他成员的上报记录')
      checkpoint.deepEqual(await listedKeys(ownerToken), ['sess_0d3f', 'sess_9f2c', 'sess_1a77', 'sess_4b8e', 'sess_77b1'], '群主读本群成员记录与成员同权')

      const invisibleGet = await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, outsiderToken)
      const missingGet = await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_missing' }, outsiderToken)
      checkpoint.equal(invisibleGet.status, 404, 'invisible items.get on an existing key must be 404')
      checkpoint.equal(missingGet.status, 404, 'items.get must not leak key existence')
      checkpoint.equal(invisibleGet.body.error, missingGet.body.error, 'invisible and missing responses must be indistinguishable')

      const demoBytes = fixtureObjectBytes('sess_9f2c')
      const demoSha = sha256(demoBytes)
      const demoLocation = `session/${demoSha.slice(0, 2)}/${demoSha}`
      const dp = dataPlatformSchemaFor(harness.schema)
      if (dp === undefined) throw new Error('each harness schema is paired with a data-platform fixture schema')
      await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: demoSha, bytes: demoBytes, channel: 'session', location: demoLocation })
      const invisibleObject = await harness.query({ action: 'objects.get', object_id: 'obj_demo_9f2c' }, outsiderToken)
      const missingObject = await harness.query({ action: 'objects.get', object_id: 'obj_missing' }, outsiderToken)
      checkpoint.equal(invisibleObject.status, 404, 'invisible object access must look like a missing object')
      checkpoint.equal(missingObject.status, 404)
      checkpoint.equal(invisibleObject.body.error, missingObject.body.error, 'invisible and missing object responses must be indistinguishable')
      checkpoint.equal((await harness.query({ action: 'objects.get', object_id: 'obj_demo_9f2c' }, ownerToken)).status, 200, '群主互读本群对象正常')

      await seedEvents(harness.schema, [fixtureEvent({
        record_key: 'sess_own1', team_id: 'team_data', team_path: [], user_id: outsiderId,
        started_at: '2026-09-10T08:00:00.000Z', snapshot_id: 'snap_own', checkpoint_reason: 'session_end',
        repository_identities: ['github.com/org/repo-own'],
      })])
      await waitForWatermark(checkpoint, harness.app.url, 'management-secret', fixtureEvents.length + 1)
      checkpoint.deepEqual(await listedKeys(outsiderToken), ['sess_own1'], '归属者本人始终可见自己的记录')

      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_own1' }, ownerToken)).status, 404, '群主不额外看到非本群数据')

      checkpoint.equal((await teamCall({ action: 'add-member', groupId: targetGroupId, userId: outsiderId }, ownerToken)).status, 200)
      checkpoint.equal((await listedKeys(outsiderToken)).length, fixtureEvents.length + 1, '入群后成员事实立即纳入互读')
      const paged = await harness.query({ action: 'items.query', product: 'agent-session', limit: 1 }, outsiderToken)
      const memberCursor = paged.body.next_page_cursor as string
      checkpoint.ok(memberCursor)
      checkpoint.equal((await harness.query({ action: 'items.query', product: 'agent-session', limit: 1, page_cursor: memberCursor }, outsiderToken)).status, 200, '成员范围未变时游标续读有效')

      const left = await teamCall({ action: 'leave-group', groupId: targetGroupId }, outsiderToken)
      checkpoint.equal(left.status, 200)
      checkpoint.deepEqual(await listedKeys(outsiderToken), ['sess_own1'], '移出群组后回到仅本人可见')
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, outsiderToken)).status, 404, '移出后他人记录回到不可见（与不存在同形）')
      checkpoint.equal((await harness.query({ action: 'items.query', product: 'agent-session', limit: 1, page_cursor: memberCursor }, outsiderToken)).status, 400, '成员范围变化使旧游标失效')

      checkpoint.equal((await teamCall({ action: 'remove-member', groupId: targetGroupId, userId: harness.users.member.userId }, ownerToken)).status, 200)
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, ownerToken)).status, 404, '成员移出后其记录对原同群成员立即不可见')
      checkpoint.equal((await listedKeys(ownerToken)).length, fixtureEvents.length - 3, '移出成员后群主只见本人记录')
      checkpoint.equal((await teamCall({ action: 'add-member', groupId: targetGroupId, userId: harness.users.member.userId }, ownerToken)).status, 200)
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, ownerToken)).status, 200, '重新入群即恢复互读，无需个人共享开关')

      const deniedGrant = await harness.query({ action: 'access.grant', subject_id: outsiderId, product: 'agent-session', group_id: targetGroupId }, ownerToken)
      checkpoint.equal(deniedGrant.status, 400, 'access.grant 已随授权台账层退役')
      checkpoint.match(deniedGrant.body.error ?? '', /unsupported data-access action/)
      const deniedRevoke = await harness.query({ action: 'access.revoke', grant_id: '00000000-0000-0000-0000-00000000000a' }, ownerToken)
      checkpoint.equal(deniedRevoke.status, 400, 'access.revoke 已随授权台账层退役')
      checkpoint.match(deniedRevoke.body.error ?? '', /unsupported data-access action/)

      const memberAccess = await harness.query({ action: 'access.list' }, memberToken)
      checkpoint.equal(memberAccess.status, 200, JSON.stringify(memberAccess.body))
      const memberAccessBody = memberAccess.body as { revision?: unknown; can_manage?: unknown; grants?: unknown; users?: unknown; usernames?: Record<string, string>; groups?: Array<{ id: string; name: string; ownerUserId: string; userIds: string[] }> }
      checkpoint.ok(typeof memberAccessBody.revision === 'number' && memberAccessBody.revision >= 0, 'revision 语义保留')
      checkpoint.equal(memberAccessBody.groups?.length, 1, '透明视图只含本人所属群组')
      checkpoint.equal(memberAccessBody.groups?.[0].id, targetGroupId)
      checkpoint.equal(memberAccessBody.groups?.[0].name, 'data-team')
      checkpoint.equal(memberAccessBody.groups?.[0].ownerUserId, harness.users.owner.userId)
      checkpoint.deepEqual(memberAccessBody.groups?.[0].userIds.slice().sort(), [harness.users.owner.userId, harness.users.member.userId].sort(), '成员事实携带互读成员集（含群主）')
      checkpoint.deepEqual(memberAccessBody.usernames, { [harness.users.owner.userId]: 'owner', [harness.users.member.userId]: 'member' }, '账号名映射覆盖全部互读成员（不以成员是否上报过数据为转移）')
      checkpoint.deepEqual(memberAccessBody.grants, [], '台账退役：grants 恒空（≤0.1.1 客户端的过渡兼容字段）')
      checkpoint.equal(memberAccessBody.can_manage, false, '管理面退役：can_manage 恒 false（过渡兼容字段）')
      checkpoint.deepEqual(memberAccessBody.users, [], '不再返回全量账号目录（过渡兼容字段恒空）')
      const outsiderAccess = await harness.query({ action: 'access.list' }, outsiderToken)
      const outsiderGroups = (outsiderAccess.body as { groups: Array<{ id: string; userIds: string[] }> }).groups
      checkpoint.deepEqual(outsiderGroups.map(group => group.id), [harness.groups.other], '组外主体只看到自己的群组')
      checkpoint.deepEqual(outsiderGroups[0].userIds, [outsiderId], '群主即成员：userIds 含群主本人')

      const scopedByGroup = await harness.query({ action: 'items.query', product: 'agent-session', group_ids: [targetGroupId] }, memberToken)
      checkpoint.equal(scopedByGroup.status, 200, JSON.stringify(scopedByGroup.body))
      const unscoped = await harness.query({ action: 'items.query', product: 'agent-session' }, memberToken)
      checkpoint.deepEqual((scopedByGroup.body as { items: unknown }).items, (unscoped.body as { items: unknown }).items, '成员仅属一群组时群组筛选与全量可见一致')
      checkpoint.equal((await harness.query({ action: 'items.query', product: 'agent-session', group_ids: [harness.groups.other] }, memberToken)).status, 404, '非本人所属群组不泄漏存在性')
      checkpoint.equal((await harness.query({ action: 'items.query', product: 'agent-session', group_ids: ['00000000-0000-4000-8000-000000000000'] }, memberToken)).status, 404, '不存在的群组同形 404')

      const syncRun = await harness.query({ action: 'sync.run' }, memberToken)
      checkpoint.equal(syncRun.status, 200, JSON.stringify(syncRun.body))
      checkpoint.deepEqual(syncRun.body, { action: 'sync.run', ok: true })

      checkpoint.equal((await harness.query({ action: 'data-scope', groupIds: [targetGroupId] }, outsiderToken)).status, 400, '不能借数据查询入口读取群组内部授权合同')
      const forgedScope = await teamCall({ action: 'data-scope', groupIds: [targetGroupId] }, outsiderToken)
      checkpoint.equal(forgedScope.status, 403, '非群成员不能直接伪造受信 peer 范围查询')

      await harness.app.close()
      harness = await boot(checkpoint, root, true)
      checkpoint.equal((await listedKeys(memberToken)).length, fixtureEvents.length, '重启后成员互读边界一致')

      const deleted = await fetch(`${harness.app.url}/business/team-groups-server/call`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ input: { action: 'delete', groupId: targetGroupId } }),
      })
      checkpoint.equal(deleted.status, 200)
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, ownerToken)).status, 404, '群组删除使成员事实消失，不能变成全员范围')
      checkpoint.equal((await listedKeys(memberToken)).length, 3, '群组删除后成员只读本人记录')

    } finally {
      if (harness) await cleanup(harness, { ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS: '50' })
      else {
        delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
        await rm(root, { recursive: true, force: true })
      }
    }
  })
})

flowTest('群级数据共享总闸：未开启的群不参与成员互读，开关实时生效且重启持久', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-sharing-'))
    await resetPluginStores()
    let harness: Harness | undefined
    try {
      harness = await boot(checkpoint, root, false, record => records.push(record))
      const ownerToken = harness.users.owner.accessToken
      const memberToken = harness.users.member.accessToken
      const outsiderToken = harness.users.outsider.accessToken
      const team = harness.groups.team
      const listedKeys = async (token: string) => {
        const page = await harness!.query({ action: 'items.query', product: 'agent-session' }, token)
        return (page.body as { items: Array<{ session_id: string }> }).items.map(item => item.session_id)
      }

      const baseline = await serve(observed, harness, memberToken, { action: 'items.get', product: 'agent-session', key: 'sess_9f2c' })
      checkpoint.equal(baseline.status, 200, '开启共享后成员互读正常')
      const statsOn = await harness.query({ action: 'stats.query', product: 'agent-session', group_ids: [team] }, memberToken)
      checkpoint.ok(statsOn.status === 200 && (statsOn.body as { records: number }).records > 0, '开启共享时群组筛选统计覆盖本群成员记录')

      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: team, enabled: false }, memberToken)).status, 403, '普通成员无开关写权')
      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: team, enabled: false }, outsiderToken)).status, 403, '组外主体无开关写权')
      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: team }, ownerToken)).status, 400, 'enabled 必填')
      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: team, enabled: 'yes' }, ownerToken)).status, 400, 'enabled 必须是布尔')
      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: '00000000-0000-0000-0000-000000000099', enabled: true }, ownerToken)).status, 404, '未知群组 404')

      const paged = await harness.query({ action: 'items.query', product: 'agent-session', limit: 1 }, memberToken)
      const staleCursor = paged.body.next_page_cursor as string
      checkpoint.ok(staleCursor)
      const off = await harness.query({ action: 'sharing.set', group_id: team, enabled: false }, ownerToken)
      checkpoint.equal(off.status, 200, JSON.stringify(off.body))
      checkpoint.equal(off.body.sharing, false)
      const memberOwn = fixtureEvents.filter(event => event.type === 'record.upsert' && ['u_wang', 'u_zhou'].includes(event.user_id)).length
      checkpoint.equal((await listedKeys(memberToken)).length, memberOwn, '关闭共享后成员回到仅本人可见')
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, ownerToken)).status, 404, '关闭共享即时收回群主互读')
      const statsOff = await harness.query({ action: 'stats.query', product: 'agent-session', group_ids: [team], dimensions: ['team'] }, memberToken)
      checkpoint.deepEqual([statsOff.status, (statsOff.body as { records: number }).records], [200, 0], '统计与列表同一总闸：关闭后群组筛选统计收窄为空，不残留本群聚合')
      checkpoint.equal((await harness.query({ action: 'items.query', product: 'agent-session', limit: 1, page_cursor: staleCursor }, memberToken)).status, 400, '开关变化使旧游标失效')
      const ownerList = await harness.query({ action: 'access.list' }, ownerToken)
      const teamEntry = (ownerList.body.groups as Array<{ id: string; sharing: boolean; manageable: boolean }>).find(group => group.id === team)!
      checkpoint.deepEqual([teamEntry.sharing, teamEntry.manageable], [false, true], 'access.list 携带群共享状态与调用者写权标记')
      const memberList = await harness.query({ action: 'access.list' }, memberToken)
      const memberEntry = (memberList.body.groups as Array<{ id: string; sharing: boolean; manageable: boolean }>).find(group => group.id === team)!
      checkpoint.deepEqual([memberEntry.sharing, memberEntry.manageable], [false, false], '普通成员只见状态、无写权标记')

      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: team, enabled: true }, ownerToken)).status, 200)
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, memberToken)).status, 200, '重新开启恢复成员互读')

      await harness.app.close()
      harness = await boot(checkpoint, root, true)
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, ownerToken)).status, 200, '重启后开启状态保持')
      checkpoint.equal((await harness.query({ action: 'sharing.set', group_id: team, enabled: false }, ownerToken)).status, 200)
      await harness.app.close()
      harness = await boot(checkpoint, root, true)
      checkpoint.equal((await harness.query({ action: 'items.get', product: 'agent-session', key: 'sess_9f2c' }, ownerToken)).status, 404, '显式关闭跨重启保持')

      const audit = await auditEntries(harness.schema)
      checkpoint.ok(audit.includes('sharing.set'), '共享开关变更必须进访问审计')
    } finally {
      if (harness) await cleanup(harness, { ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS: '50' })
      else {
        delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
        await rm(root, { recursive: true, force: true })
      }
    }
  })
})

flowTest('options.list 暴露候选团队与用户目录：下拉数据源按请求者主体圈定', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-options-'))
    await resetPluginStores()
    let harness: Harness | undefined
    try {
      harness = await boot(checkpoint, root, false, record => records.push(record))
      const served = await serve(observed, harness, harness.users.owner.accessToken, { action: 'options.list' })
      checkpoint.equal(served.status, 200)
      const ownerBody = await served.json() as { teams: Array<{ id: string; name: string }>; users: Array<{ id: string; username: string }> }
      checkpoint.deepEqual(ownerBody.teams.map(team => team.id).sort(), [...new Set(fixtureEvents.filter(event => event.type === 'record.upsert').map(event => event.team_id))].sort(), '筛选团队来自授权范围内的数据，不混用群组ID')
      checkpoint.deepEqual(ownerBody.users.map(user => user.username).sort(), ['member', 'owner'], '候选用户只包含授权范围内的数据拥有者')

      const outsiderOptions = await harness.query({ action: 'options.list' }, harness.users.outsider.accessToken)
      checkpoint.equal(outsiderOptions.status, 200)
      const outsiderBody = outsiderOptions.body as { teams: Array<{ id: string; name: string }> }
      checkpoint.deepEqual(outsiderBody.teams, [], '无可读数据不暴露其他团队候选')

      checkpoint.equal((await harness.query({ action: 'options.list' })).status, 401)
      checkpoint.equal((await harness.query({ action: 'options.list', product: 'agent-session' }, harness.users.owner.accessToken)).status, 400, 'unexpected fields must be rejected')
    } finally {
      if (harness) await cleanup(harness, { ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS: '50' })
      else {
        delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
        await rm(root, { recursive: true, force: true })
      }
    }
  })
})

flowTest('rate limiting guards the consumer surface per subject', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    process.env.ICODE_DATA_ACCESS_RATE_LIMIT_PER_MIN = '3'
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-ratelimit-'))
    await resetPluginStores()
    let harness: Harness | undefined
    try {
      harness = await boot(checkpoint, root, false, record => records.push(record))
      const token = harness.users.outsider.accessToken
      const within = await serve(observed, harness, token, { action: 'items.query', product: 'agent-session' })
      checkpoint.equal(within.status, 200, 'call 1 within limit')
      for (let index = 1; index < 3; index++) {
        checkpoint.equal((await harness.query({ action: 'items.query', product: 'agent-session' }, token)).status, 200, `call ${index + 1} within limit`)
      }
      const throttled = await harness.query({ action: 'items.query', product: 'agent-session' }, token)
      checkpoint.equal(throttled.status, 429)
      checkpoint.match(throttled.body.error ?? '', /^rate_limited:/)
      checkpoint.equal((await harness.query({ action: 'items.query', product: 'agent-session' }, harness.users.owner.accessToken)).status, 200, 'limits are per subject')

      const audit = await auditEntries(harness.schema)
      checkpoint.ok(audit.includes('rate_limited'), 'rate limit denials must be audited')
    } finally {
      if (harness) await cleanup(harness, { ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS: '50', ICODE_DATA_ACCESS_RATE_LIMIT_PER_MIN: '3' })
      else {
        delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
        delete process.env.ICODE_DATA_ACCESS_RATE_LIMIT_PER_MIN
        await rm(root, { recursive: true, force: true })
      }
    }
  })
})
