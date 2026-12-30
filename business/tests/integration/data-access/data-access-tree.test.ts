// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readTicketObject } from '../../../domain/data-access/src/service/data-platform-object-ticket.js'
import { readIndexedSessionObject } from '../../../domain/data-access/src/service/data-platform-source-snapshot.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { packDataAccessServer } from '../../../domain/data-access/pack.js'
import { packAccountService } from '../../../foundation/account-access/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import type { BusinessSession } from '../../../../business/foundation/account-access/src/contract.js'
import type { DataAccessEvent, SessionTreeChild, SessionTreeNode, SessionTreeResponse } from '../../../../business/domain/data-access/src/contract.js'
import { resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import {
  auditEntries, bootDataAccessHost, dataAccessObjectsRoot, dataAccessTestKeys, dataAccessTestQuery,
  dataPlatformSchemaFor, dropDataAccessTestSchema, fixtureEvent, fixtureObjectBytes, provisionDataAccessTestSchema, seedEvents,
  seedProxyObject, signedDataAccessRelease, waitForProjection, withHarnessUsers,
} from '../../support/data-access/harness.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'

const hex = (digit: string): string => digit.repeat(64)

const countNodes = (node: SessionTreeNode): number =>
  1 + node.children.reduce((sum, child) => sum + (child.kind === 'session' ? countNodes(child.node) : 0), 0)

const ownContentRef = (recordKey: string): Extract<SessionTreeChild, { kind: 'content' }> => {
  const bytes = fixtureObjectBytes(recordKey)
  return { kind: 'content', sha256: sha256(bytes), bytes: bytes.length, producer: 'data-platform', channel: 'session' }
}

type Harness = Awaited<ReturnType<typeof bootDataAccessHost>>

const waitForItems = async (h: Harness, expected: number, label: string): Promise<void> => {
  await waitForProjection(async () => {
    const counted = await h.query({ action: 'items.query', product: 'agent-session' })
    return 'items' in counted.body ? (counted.body as { items: unknown[] }).items.length : 0
  }, expected, label)
}

caseTest('session.tree assembles content refs and child sessions into a server-side recursive tree', { category: 'unit', reason: 'V5 批次④主链路：父会话 A + lineage 子会话 B + A 的两条内容引用 → 树形响应含 recordKey/summary（记录体口径）/children 判别联合与递归形状，truncated=false；审计落 action=session.tree 一条。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-tree-'))
  await resetPluginStores()
  let app: Harness['app'] | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    cleanupSchema = h.schema
    await h.seed(withHarnessUsers(h.userIds, [
      fixtureEvent({
        record_key: 'sess_tree_a', team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_li',
        started_at: '2026-08-12T14:00:00.000Z', snapshot_id: 'snap_a', checkpoint_reason: 'session_end',
        repository_identities: ['github.com/org/repo-b'],
      }),
      fixtureEvent({
        record_key: 'sess_tree_b', team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_li',
        started_at: '2026-08-12T15:00:00.000Z', snapshot_id: 'snap_b', checkpoint_reason: 'session_end',
        lineage: { parent_session_id: 'sess_tree_a' }, repository_identities: ['github.com/org/repo-b'],
      }),
    ]))
    await waitForItems(h, 2, 'both records must reach the projection')
    await dataAccessTestQuery(h.schema, `INSERT INTO data_access_content_refs (product, record_key, sha256, producer, channel, bytes, seq)
VALUES ('agent-session', 'sess_tree_a', $1, 'data-platform', 'session-transcript', 100, 91),
       ('agent-session', 'sess_tree_a', $2, 'data-platform', 'session-diff', 200, 92)`, [hex('1'), hex('2')])

    const tree = await h.query({ action: 'session.tree', product: 'agent-session', key: 'sess_tree_a' })
    assert.equal(tree.status, 200, JSON.stringify(tree.body))
    const body = tree.body as unknown as SessionTreeResponse
    assert.equal(body.recordKey, 'sess_tree_a')
    assert.equal(body.truncated, false)
    assert.equal(body.summary.session_id, 'sess_tree_a')
    assert.equal(body.summary.index.model, 'chrys-max')
    assert.equal(body.summary.object.ref, 'obj_demo_tree_a')
    assert.deepEqual(body.children.map(child => child.kind), ['content', 'content', 'content', 'session'])
    const refs = body.children.slice(0, 3) as Array<Extract<SessionTreeChild, { kind: 'content' }>>
    assert.deepEqual(refs[0], ownContentRef('sess_tree_a'))
    assert.deepEqual(refs[1], { kind: 'content', sha256: hex('1'), bytes: 100, producer: 'data-platform', channel: 'session-transcript' })
    assert.deepEqual(refs[2], { kind: 'content', sha256: hex('2'), bytes: 200, producer: 'data-platform', channel: 'session-diff' })
    const child = body.children[3] as Extract<SessionTreeChild, { kind: 'session' }>
    assert.equal(child.node.recordKey, 'sess_tree_b')
    assert.equal(child.node.summary.session_id, 'sess_tree_b')
    assert.equal(child.node.summary.lineage?.parent_session_id, 'sess_tree_a')
    assert.deepEqual(child.node.children, [ownContentRef('sess_tree_b')], 'the leaf session carries only its own event content ref')
    assert.equal(countNodes(body), 2)
    assert.ok(Number.isFinite(Date.parse(body.data_fresh_through!)), 'session.tree must carry the freshness watermark')
    assert.equal(typeof body.projection_lag_seconds, 'number')
    assert.equal(body.stale, false, 'a just-projected record must not be stale')

    const entries = (await auditEntries(h.schema)).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    const treeAudit = entries.find(entry => entry.action === 'session.tree' && entry.status === 'ok')
    assert.ok(treeAudit, 'the session.tree call must be audited')
    assert.equal(treeAudit.product, 'agent-session')
    assert.equal(treeAudit.key, 'sess_tree_a')
    assert.equal(treeAudit.returned, 2)
    assert.equal(typeof treeAudit.elapsed_ms, 'number')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('session.tree stops at the depth budget and reports truncated=true', { category: 'unit', reason: '设计上限呈现：7 层 lineage 链超过深度上限 6 → 树只含 6 层节点、响应带 truncated=true；截断非故障（响应 200、审计 ok 且带 truncated 标记）。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-tree-truncated-'))
  await resetPluginStores()
  let app: Harness['app'] | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    cleanupSchema = h.schema
    const chain: DataAccessEvent[] = []
    for (let level = 1; level <= 7; level++) {
      chain.push(fixtureEvent({
        record_key: `sess_chain_${level}`, team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_li',
        started_at: `2026-08-12T1${level}:00:00.000Z`, snapshot_id: `snap_${level}`, checkpoint_reason: 'session_end',
        ...(level > 1 ? { lineage: { parent_session_id: `sess_chain_${level - 1}` } } : {}),
        repository_identities: ['github.com/org/repo-b'],
      }))
    }
    await h.seed(withHarnessUsers(h.userIds, chain))
    await waitForItems(h, 7, 'the chain must reach the projection')

    const tree = await h.query({ action: 'session.tree', product: 'agent-session', key: 'sess_chain_1' })
    assert.equal(tree.status, 200, JSON.stringify(tree.body))
    const body = tree.body as unknown as SessionTreeResponse
    assert.equal(body.truncated, true, 'a 7-level chain exceeds the depth budget of 6')
    assert.equal(countNodes(body), 6, 'the tree must stop at depth 6')
    let deepest = body as SessionTreeNode
    while (true) {
      const next = deepest.children.find(child => child.kind === 'session') as Extract<SessionTreeChild, { kind: 'session' }> | undefined
      if (next === undefined) break
      deepest = next.node
    }
    assert.equal(deepest.recordKey, 'sess_chain_6')
    assert.deepEqual(deepest.children, [ownContentRef('sess_chain_6')])

    const entries = (await auditEntries(h.schema)).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    const treeAudit = entries.find(entry => entry.action === 'session.tree' && entry.status === 'ok')
    assert.equal(treeAudit?.returned, 6)
    assert.equal(treeAudit?.truncated, true, 'truncation is recorded as a design-limit marker, not an error')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('session.tree keeps visibility indistinguishable from absence: subjects outside the visibility set get 404 either way', { category: 'unit', reason: '存在性探测防护（同 items.get 先例）：可见集（同组成员∪本人）之外的主体对已存在/不存在的 key 一律 404（他人记录不可见）；可见主体对缺失 key 才见 404。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-tree-auth-'))
  await resetPluginStores()
  let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let cleanupSchema: string | undefined
  try {
    const schema = await provisionDataAccessTestSchema(root, false)
    cleanupSchema = schema
    const options = { dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() }
    const host = await createBusinessHost(options)
    app = host
    const install = async (componentId: string, version: string, bytes: Buffer, dependencies?: Parameters<typeof signedDataAccessRelease>[3]) => {
      const response = await fetch(`${host.url}/components/apply`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
        body: JSON.stringify({ release: signedDataAccessRelease(componentId, version, bytes, dependencies), artifact: bytes.toString('base64') }),
      })
      assert.equal(response.status, 200, await response.text())
    }
    const identity = join(root, 'identity.json')
    await packAccountService('3.1.4', identity)
    await install('account-access-server', '3.1.4', await readFile(identity))
    const groups = join(root, 'groups.json')
    await packTeamGroupsService('2.0.4', groups)
    await install('team-groups-server', '2.0.4', await readFile(groups), JSON.parse(await readFile(groups, 'utf8')).dependencies)
    const artifact = join(root, 'data-access-server.json')
    await packDataAccessServer('1.1.0', artifact)
    await install('data-access-server', '1.1.0', await readFile(artifact), [{ componentId: 'team-groups-server', range: '>=1.3.0-0 <3.0.0-0', initializationActions: [] }, { componentId: 'account-access-server', range: '>=1.0.0-0 <5.0.0-0' }])
    const call = (componentId: string, input: unknown, credential?: string) => fetch(`${host.url}/business/${componentId}/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }),
    })
    const users: Record<'owner' | 'outsider', BusinessSession> = {} as never
    for (const name of ['owner', 'outsider'] as const) {
      const registered = await call('account-access-server', { action: 'register', username: name, password: `${name}-password` })
      assert.equal(registered.status, 200)
      users[name] = await registered.json() as BusinessSession
    }
    const query = async (input: unknown, credential: string) => {
      const response = await call('data-access-server', input, credential)
      return { status: response.status, body: await response.json() as Record<string, unknown> & { error?: string } }
    }
    await seedEvents(schema, fixtureEvent({
      record_key: 'sess_tree_auth', team_id: 'team_hw', team_path: ['team_hw'], user_id: users.owner.userId,
      started_at: '2026-08-12T14:00:00.000Z', snapshot_id: 'snap_auth', checkpoint_reason: 'session_end',
      repository_identities: ['github.com/org/repo-b'],
    }))
    await waitForProjection(async () => {
      const counted = await query({ action: 'items.query', product: 'agent-session' }, users.owner.accessToken)
      return 'items' in counted.body ? (counted.body as { items: unknown[] }).items.length : 0
    }, 1, 'the seeded record must reach the projection')

    assert.equal((await query({ action: 'session.tree', product: 'agent-session', key: 'sess_tree_auth' }, users.outsider.accessToken)).status, 404, 'a subject outside the visibility set must get 404 on an existing key')
    assert.equal((await query({ action: 'session.tree', product: 'agent-session', key: 'sess_missing' }, users.outsider.accessToken)).status, 404, 'an invisible session.tree must not leak key existence')
    assert.equal((await query({ action: 'session.tree', product: 'agent-session', key: 'sess_tree_auth' }, users.owner.accessToken)).status, 200, 'the record owner reads the tree normally')
    const missing = await query({ action: 'session.tree', product: 'agent-session', key: 'sess_missing' }, users.owner.accessToken)
    assert.equal(missing.status, 404, 'authorized subjects still get 404 for missing keys')
    assert.match(missing.body.error ?? '', /record not found/)
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('objects.get proxies external content refs: bytes served from the objects root with sha256 verification', { category: 'unit', reason: 'V5 批次④代理链路：外部引用形记录 → 经对方对象登记表 location 列定位 + 对象根读字节；返回原字节且 sha256 一致、字节不落本库；篡改 → 500（不伪装 404）；登记行缺失 → 404（对方未登记即不存在）；登记有行而对象文件缺失 → 500（§错误码：存储损坏不伪装成不存在）；审计沿用 objects.get 分支。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-proxy-'))
  await resetPluginStores()
  let app: Harness['app'] | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    cleanupSchema = h.schema
    const dp = dataPlatformSchemaFor(h.schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')
    const content = { format: 'session-snapshot', format_version: 2, session_id: 'sess_ext_demo', turns: [{ n: 1 }] }
    const bytes = Buffer.from(JSON.stringify(content))
    const sha = sha256(bytes)
    const location = `default/${sha.slice(0, 2)}/${sha}`
    const objectsRoot = dataAccessObjectsRoot(root)
    await seedProxyObject(dp, objectsRoot, { sha256: sha, bytes, channel: 'default', location })
    const external = (recordKey: string, ref: string, objectSha256: string, objectBytes: number): DataAccessEvent => ({
      ...fixtureEvent({
        record_key: recordKey, team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_li',
        started_at: '2026-08-12T14:00:00.000Z', snapshot_id: 'snap_ext', checkpoint_reason: 'session_end',
        repository_identities: ['github.com/org/repo-b'],
      }),
      object: { ref, sha256: objectSha256, format_version: 2, bytes: objectBytes, external: { producer: 'data-platform', channel: 'default' } },
    })
    await h.seed(withHarnessUsers(h.userIds, [external('sess_ext_demo', 'obj_ext_demo', sha, bytes.length), external('sess_ext_gone', 'obj_ext_gone', hex('9'), 10)]))
    await waitForItems(h, 2, 'both external records must reach the projection')

    const served = await h.query({ action: 'objects.get', object_id: 'obj_ext_demo' })
    assert.equal(served.status, 200, JSON.stringify(served.body))
    assert.deepEqual(served.body.content, content)
    assert.equal(served.body.sha256, sha)
    assert.equal(served.body.bytes, bytes.length)
    assert.equal(sha256(Buffer.from(JSON.stringify(served.body.content))), sha)
    const entries = (await auditEntries(h.schema)).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    const proxied = entries.find(entry => entry.action === 'objects.get' && entry.status === 'ok' && entry.object_id === 'obj_ext_demo')
    assert.ok(proxied, 'the proxied read must be audited')
    assert.equal(proxied.bytes, bytes.length)

    await writeFile(join(objectsRoot, location), Buffer.from(JSON.stringify({ tampered: true })))
    const tampered = await h.query({ action: 'objects.get', object_id: 'obj_ext_demo' })
    assert.equal(tampered.status, 500, JSON.stringify(tampered.body))
    assert.ok(!(tampered.body.error ?? '').includes(objectsRoot), 'the error must not leak the objects root path')

    await rm(join(objectsRoot, location))
    const missing = await h.query({ action: 'objects.get', object_id: 'obj_ext_demo' })
    assert.equal(missing.status, 500, JSON.stringify(missing.body))
    assert.ok(!(missing.body.error ?? '').includes(objectsRoot), 'the missing-file error must not leak the objects root path')
    assert.equal((await h.query({ action: 'objects.get', object_id: 'obj_ext_gone' })).status, 404)
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('session.tree and proxied objects.get are counted in the same consumer rate-limit window', { category: 'unit', reason: '限流无豁免：session.tree 与 objects.get（含代理分支）与 items.* 同窗口同计数——窗口内混打两类动作后超限即 429，且限流拒绝落审计。' }, async () => {
  process.env.ICODE_DATA_ACCESS_RATE_LIMIT_PER_MIN = '5'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-tree-ratelimit-'))
  await resetPluginStores()
  let app: Harness['app'] | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    cleanupSchema = h.schema
    assert.equal((await h.query({ action: 'session.tree', product: 'agent-session', key: 'sess_none' })).status, 404, 'call 1 within limit')
    assert.equal((await h.query({ action: 'objects.get', object_id: 'obj_none' })).status, 404, 'call 2 within limit')
    assert.equal((await h.query({ action: 'session.tree', product: 'agent-session', key: 'sess_none' })).status, 404, 'call 3 within limit')
    assert.equal((await h.query({ action: 'objects.get', object_id: 'obj_none' })).status, 404, 'call 4 fills the window')
    const throttled = await h.query({ action: 'session.tree', product: 'agent-session', key: 'sess_none' })
    assert.equal(throttled.status, 429, 'call 5 exceeds the shared window')
    assert.match(throttled.body.error ?? '', /^rate_limited:/)
    const audit = await auditEntries(h.schema)
    assert.ok(audit.includes('rate_limited'), 'rate limit denials must be audited')
    assert.ok(audit.includes('session.tree'), 'session.tree calls must be audited')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_RATE_LIMIT_PER_MIN
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('objects.get resolves tree content children by their 64-hex sha256 across multi-content sessions', {
  category: 'unit',
  reason: 'P1-5 回归：同一会话多条内容引用时 session.tree 返回 ≥2 个 content 子节点，非主内容子节点只带 64 位 sha256（行上 object_ref 只指向主内容）——以 sha256 作 object_id 调 objects.get 必须按内容精确命中（data_access_content_refs_sha256 索引回退）取回该子节点自身字节（200、sha256/bytes 一致），修复前恒 404 伪造成数据缺失；object_ref 寻址、主对象自身 sha256 寻址与未知 id 404 语义不变。',
}, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-object-sha-'))
  await resetPluginStores()
  let app: Harness['app'] | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    cleanupSchema = h.schema
    const dp = dataPlatformSchemaFor(h.schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')
    await h.seed(withHarnessUsers(h.userIds, [fixtureEvent({
      record_key: 'sess_sha1', team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_li',
      started_at: '2026-08-12T14:00:00.000Z', snapshot_id: 'snap_sha', checkpoint_reason: 'session_end',
      repository_identities: ['github.com/org/repo-b'],
    })]))
    await waitForItems(h, 1, 'the record must reach the projection')

    const childContent = { format: 'session-snapshot', format_version: 2, session_id: 'sess_sha1', kind: 'transcript' }
    const childBytes = Buffer.from(JSON.stringify(childContent))
    const childSha = sha256(childBytes)
    await dataAccessTestQuery(h.schema,
      `INSERT INTO data_access_content_refs (product, record_key, sha256, producer, channel, bytes, seq)
VALUES ('agent-session', 'sess_sha1', $1, 'data-platform', 'session-transcript', $2, 91)`, [childSha, childBytes.length])
    const childLocation = `default/${childSha.slice(0, 2)}/${childSha}`
    await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: childSha, bytes: childBytes, channel: 'session-transcript', location: childLocation })

    const tree = await h.query({ action: 'session.tree', product: 'agent-session', key: 'sess_sha1' })
    assert.equal(tree.status, 200, JSON.stringify(tree.body))
    const contentChildren = (tree.body as unknown as SessionTreeResponse).children
      .filter((child): child is Extract<SessionTreeChild, { kind: 'content' }> => child.kind === 'content')
    assert.deepEqual(contentChildren.map(child => child.sha256), [ownContentRef('sess_sha1').sha256, childSha],
      'the session must expose both content children, the non-primary one addressable only by sha256')

    const bySha = await h.query({ action: 'objects.get', object_id: childSha })
    assert.equal(bySha.status, 200, JSON.stringify(bySha.body))
    assert.deepEqual(bySha.body.content, childContent)
    assert.equal(bySha.body.sha256, childSha)
    assert.equal(bySha.body.bytes, childBytes.length)

    const ownBytes = fixtureObjectBytes('sess_sha1')
    const ownSha = sha256(ownBytes)
    await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: ownSha, bytes: ownBytes, channel: 'session', location: `session/${ownSha.slice(0, 2)}/${ownSha}` })
    const byRef = await h.query({ action: 'objects.get', object_id: 'obj_demo_sha1' })
    assert.equal(byRef.status, 200, JSON.stringify(byRef.body))
    assert.equal(byRef.body.sha256, ownSha)
    const byOwnSha = await h.query({ action: 'objects.get', object_id: ownSha })
    assert.equal(byOwnSha.status, 200, 'the primary object must stay reachable through its own sha256')
    assert.equal(byOwnSha.body.sha256, ownSha)

    assert.equal((await h.query({ action: 'objects.get', object_id: 'obj_missing' })).status, 404)
    assert.equal((await h.query({ action: 'objects.get', object_id: hex('f') })).status, 404)
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('items.query derives the first-input preview from the object head without materializing the whole file', { category: 'unit', reason: 'P1-2 回归：预览只读对象头部定长字节（fs.open + read ≤4KB，不 readFile 全文整对象物化——对象可达数 MiB～256MiB，整文件物化随页行数放大内存），首个 input 前 16 字符的输出语义保持；object_bytes 是摄入声明值不作短路依据——声明 0 但对象实际存在（迁移过渡期存量行常态）照常提取；登记缺失按行占位（预览不可用）不阻断列表，且失败占位不缓存——对象后补登记后再次查询即自愈出真实预览。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-query-preview-'))
  await resetPluginStores()
  let app: Harness['app'] | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    cleanupSchema = h.schema
    const dp = dataPlatformSchemaFor(h.schema)
    assert.ok(dp, 'each harness schema is paired with a data-platform fixture schema')
    const previewBody = { state: { messages: [{ role: 'user', contents: [{ type: 'text', text: '帮我看下这条构建失败的流水线日志，谢谢' }] }] } }
    const previewBytes = Buffer.from(JSON.stringify(previewBody))
    const previewSha = sha256(previewBytes)
    const zeroBody = { state: { messages: [{ role: 'user', contents: [{ type: 'text', text: '声明零字节但对象实际存在的会话' }] }] } }
    const zeroBytes = Buffer.from(JSON.stringify(zeroBody))
    const zeroSha = sha256(zeroBytes)
    const absentBody = { state: { messages: [{ role: 'user', contents: [{ type: 'text', text: '后补登记的自愈会话内容' }] }] } }
    const absentBytes = Buffer.from(JSON.stringify(absentBody))
    const absentSha = sha256(absentBytes)
    const previewRecord = (recordKey: string, startedAt: string, object: { ref: string; sha256: string; bytes: number }): DataAccessEvent => ({
      ...fixtureEvent({
        record_key: recordKey, team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_li',
        started_at: startedAt, snapshot_id: `snap_${recordKey.slice(5)}`, checkpoint_reason: 'session_end',
        repository_identities: ['github.com/org/repo-a'],
      }),
      object: { ...object, format_version: 2, external: { producer: 'data-platform', channel: 'session' } },
    })
    await h.seed(withHarnessUsers(h.userIds, [
      previewRecord('sess_preview', '2026-09-11T08:00:00.000Z', { ref: 'obj_demo_preview', sha256: previewSha, bytes: previewBytes.length }),
      previewRecord('sess_preview_zero', '2026-09-11T09:00:00.000Z', { ref: 'obj_demo_zero', sha256: zeroSha, bytes: 0 }),
      previewRecord('sess_preview_absent', '2026-09-11T10:00:00.000Z', { ref: 'obj_demo_absent', sha256: absentSha, bytes: 128 }),
    ]))
    await seedProxyObject(dp, dataAccessObjectsRoot(root), {
      sha256: previewSha, bytes: previewBytes, channel: 'session', location: `session/${previewSha.slice(0, 2)}/${previewSha}`,
    })
    await seedProxyObject(dp, dataAccessObjectsRoot(root), {
      sha256: zeroSha, bytes: zeroBytes, channel: 'session', location: `session/${zeroSha.slice(0, 2)}/${zeroSha}`,
    })
    await waitForItems(h, 3, 'all preview fixture records must reach the projection')

    const listed = await h.query({ action: 'items.query', product: 'agent-session' })
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    const items = (listed.body as unknown as { items: Array<{ session_id: string; preview: string }> }).items
    assert.equal(items.find(item => item.session_id === 'sess_preview')?.preview, '帮我看下这条构建失败的流水线日志，谢谢',
      'preview must keep up to 120 characters of the first input text')
    assert.equal(items.find(item => item.session_id === 'sess_preview_zero')?.preview, '声明零字节但对象实际存在的会话',
      '声明 bytes=0 不作短路依据：对象实际存在时照常读取提取')
    assert.equal(items.find(item => item.session_id === 'sess_preview_absent')?.preview, '（预览不可用）',
      'a record whose object registry entry is absent renders the explicit placeholder')

    await seedProxyObject(dp, dataAccessObjectsRoot(root), {
      sha256: absentSha, bytes: absentBytes, channel: 'session', location: `session/${absentSha.slice(0, 2)}/${absentSha}`,
    })
    const relisted = await h.query({ action: 'items.query', product: 'agent-session' })
    assert.equal(relisted.status, 200)
    const healed = (relisted.body as unknown as { items: Array<{ session_id: string; preview: string }> }).items
    assert.equal(healed.find(item => item.session_id === 'sess_preview_absent')?.preview, '后补登记的自愈会话内容',
      '失败预览不缓存：对象补登记后同 sha 预览必须自愈')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('session.tree prunes cross-user lineage children to honor per-record visibility', { category: 'unit', reason: '第 3 轮盲审 P1 回归（核验子 agent 裁决）：可见性按记录判定是 spec 公理——「根可见即整树放行」不再作为未登记例外存在。跨用户 lineage 边（子会话归属者不在请求者可见集）的子会话必须在存储层剪枝缺席；同组子会话照常呈现；不可见子记录经 items.get 仍为同形 404。' }, async () => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
  process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-tree-crossuser-'))
  await resetPluginStores()
  let app: Harness['app'] | undefined
  let cleanupSchema: string | undefined
  try {
    const h = await bootDataAccessHost(assert, root, false)
    app = h.app
    cleanupSchema = h.schema
    await h.seed(withHarnessUsers(h.userIds, [
      fixtureEvent({
        record_key: 'sess_cross_root', team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_wang',
        started_at: '2026-08-13T10:00:00.000Z', snapshot_id: 'snap_cr', checkpoint_reason: 'session_end',
        repository_identities: ['github.com/org/repo-b'],
      }),
      fixtureEvent({
        record_key: 'sess_cross_visible', team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_wang',
        started_at: '2026-08-13T11:00:00.000Z', snapshot_id: 'snap_cv', checkpoint_reason: 'session_end',
        lineage: { parent_session_id: 'sess_cross_root' }, repository_identities: ['github.com/org/repo-b'],
      }),
      fixtureEvent({
        record_key: 'sess_cross_invisible', team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_cross',
        started_at: '2026-08-13T12:00:00.000Z', snapshot_id: 'snap_ci', checkpoint_reason: 'session_end',
        lineage: { parent_session_id: 'sess_cross_root' }, repository_identities: ['github.com/org/repo-b'],
      }),
    ]))
    await waitForItems(h, 2, 'the visible records must reach the projection')

    const tree = await h.query({ action: 'session.tree', product: 'agent-session', key: 'sess_cross_root' })
    assert.equal(tree.status, 200)
    const sessionChildren = ((tree.body as { children: Array<{ kind: string; node?: { recordKey: string } }> }).children
      .filter(child => child.kind === 'session') as Array<{ node: { recordKey: string } }>).map(child => child.node.recordKey)
    assert.deepEqual(sessionChildren, ['sess_cross_visible'],
      'the visible same-group child must render; the cross-user child must be pruned')
    assert.match(((tree.body as { summary: { user_id: string } }).summary.user_id), /.+/, 'the root summary renders for its visible owner')

    assert.equal((await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_cross_invisible' })).status, 404,
      'the invisible child stays 404 via items.get, matching the tree pruning')
  } finally {
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
    delete process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS
    await app?.close()
    await rm(root, { recursive: true, force: true })
    if (cleanupSchema !== undefined) await dropDataAccessTestSchema(cleanupSchema)
  }
})

caseTest('object tickets bound preview reads and reject redirects, invalid metadata and incomplete bodies', {
  category: 'unit', reason: 'The native download boundary must preserve size integrity and cancellation, never forward service credentials, and never expose signed URLs through transport errors.',
}, async () => {
  const credentials: Array<string | undefined> = []
  const huge = Buffer.alloc(1024 * 1024, 120)
  let redirected = false
  const server = createServer((request, response) => {
    credentials.push(request.headers.authorization)
    if (request.url === '/redirect?signature=private') {
      response.writeHead(302, { location: '/redirect-target' }); response.end(); return
    }
    if (request.url === '/redirect-target') { redirected = true; response.end('target'); return }
    if (request.url === '/slow') { response.writeHead(200); response.write('x'); return }
    response.writeHead(200); response.end(request.url === '/large' ? huge : 'abc')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const metadata = (path: string, sizeBytes: number) => ({ found: true, sizeBytes, ticket: {
    key: 'object-key', expiresAt: new Date(Date.now() + 60_000).toISOString(), url: origin + path,
    method: 'GET', headers: { 'x-ticket': 'download-only' }, successStatuses: [200],
  } })
  try {
    assert.equal(await readTicketObject({ found: false }, {}), undefined)
    assert.equal((await readTicketObject(metadata('/small', 3), {}))!.toString(), 'abc')
    assert.equal((await readTicketObject(metadata('/large', huge.length), { maxBytes: 262_144 }))!.length, 262_144)
    await assert.rejects(readTicketObject(metadata('/small', 4), {}), /recorded size or sha256/)
    await assert.rejects(readTicketObject(metadata('/small', 2), {}), /recorded size or sha256/)
    await assert.rejects(readTicketObject(metadata('/large', 268_435_457), {}), /invalid download metadata/)
    await assert.rejects(readTicketObject(metadata('/redirect?signature=private', 6), {}), error => {
      assert.doesNotMatch(String(error), /signature|private|http:/)
      return /transport failed/.test(String(error))
    })
    assert.equal(redirected, false)
    const abort = new AbortController()
    const pending = readTicketObject(metadata('/slow', 3), { signal: abort.signal })
    abort.abort(new Error('preview request stopped'))
    await assert.rejects(pending, /preview request stopped/)
    assert.ok(credentials.length > 0)
    assert.ok(credentials.every(value => value === undefined), 'service authorization must not reach storage')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('indexed report reads preserve fixed identity and verify chunks before returning full or preview bytes', {
  category: 'unit', reason: 'A real bounded HTTP body provider exercises composite-source integrity, preview limits and cancellation without asserting a business projection or live cloud behavior.',
}, async () => {
  const chunks = [Buffer.from('abc'), Buffer.from('def')]
  const refs = chunks.map(bytes => ({ kind: 'chunk' as const, sha256: sha256(bytes), sizeBytes: bytes.length }))
  const page = Buffer.from(JSON.stringify({ schema: 'shared-session.page.v1', level: 0, children: refs }))
  const root = { kind: 'page' as const, sha256: sha256(page), sizeBytes: page.length }
  const objects = new Map([[root.sha256, page], ...refs.map((ref, index) => [ref.sha256, chunks[index]!] as const)])
  const snapshot = { found: true, kind: 'session-snapshot', snapshotId: 'fixed-snapshot', sha256: sha256(Buffer.from('abcdef')), sizeBytes: 6, root }
  const requested: string[] = [], credentials: Array<string | undefined> = []
  let corrupt: string | undefined, changedIdentity = false
  const server = createServer((request, response) => {
    const hash = request.url!.slice(1); requested.push(hash); credentials.push(request.headers.authorization)
    const bytes = objects.get(hash)
    if (!bytes) { response.writeHead(404).end(); return }
    response.writeHead(200); response.end(hash === corrupt ? Buffer.alloc(bytes.length, 120) : bytes)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const ticket = (hash: string) => ({ url: origin + '/' + hash, method: 'GET', headers: { 'x-download-only': 'fixture' }, successStatuses: [200], expiresAt: new Date(Date.now() + 60_000).toISOString() })
  const locate = async (snapshotId: string, path: string[], signal: AbortSignal) => {
    signal.throwIfAborted(); assert.equal(snapshotId, 'fixed-snapshot'); assert.equal(path[0], root.sha256)
    const hash = path.at(-1)!, object = hash === root.sha256 ? root : refs.find(ref => ref.sha256 === hash)!
    return { found: true, kind: 'session-snapshot-object', snapshotId: changedIdentity ? 'different-snapshot' : snapshotId, object, ticket: ticket(hash) }
  }
  try {
    assert.equal((await readIndexedSessionObject(snapshot.sha256, snapshot, locate, {})).toString(), 'abcdef')
    assert.deepEqual(requested, [root.sha256, refs[0]!.sha256, refs[1]!.sha256])
    requested.length = 0
    assert.equal((await readIndexedSessionObject(snapshot.sha256, snapshot, locate, { maxBytes: 2 })).toString(), 'ab')
    assert.deepEqual(requested, [root.sha256, refs[0]!.sha256], 'a preview does not fetch the unused suffix')
    corrupt = refs[0]!.sha256
    await assert.rejects(readIndexedSessionObject(snapshot.sha256, snapshot, locate, { maxBytes: 1 }), /recorded size or sha256/, 'a corrupt chunk must not leak even its preview prefix')
    corrupt = root.sha256
    await assert.rejects(readIndexedSessionObject(snapshot.sha256, snapshot, locate, {}), /recorded size or sha256/)
    corrupt = undefined
    await assert.rejects(readIndexedSessionObject(snapshot.sha256, { ...snapshot, sizeBytes: 7 }, locate, {}), /recorded size or sha256/)
    const wrongDigest = sha256(Buffer.from('different complete body'))
    await assert.rejects(readIndexedSessionObject(wrongDigest, { ...snapshot, sha256: wrongDigest }, locate, {}), /recorded size or sha256/)
    changedIdentity = true
    await assert.rejects(readIndexedSessionObject(snapshot.sha256, snapshot, locate, {}), /indexed snapshot metadata is malformed/)
    changedIdentity = false
    await assert.rejects(readIndexedSessionObject(snapshot.sha256, { ...snapshot, sizeBytes: 268_435_457 }, locate, {}), /indexed snapshot metadata is malformed/)
    await assert.rejects(readTicketObject({ found: true, sizeBytes: 3, ticket: ticket(refs[0]!.sha256) }, {}), /invalid download metadata/, 'the separate legacy ticket contract still requires its storage key')
    const abort = new AbortController(); abort.abort(new Error('indexed preview stopped'))
    await assert.rejects(readIndexedSessionObject(snapshot.sha256, snapshot, locate, { signal: abort.signal }), /indexed preview stopped/)
    assert.ok(credentials.every(value => value === undefined))
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('object ticket cleanup preserves successful reads, cancellation and paired stream failures', {
  category: 'unit', reason: 'Exercises native stream read/cancel failures and lock ownership without a storage service; cleanup must complete before any result settles and must retain both failure causes.',
}, async t => {
  const metadata = { found: true, sizeBytes: 3, ticket: {
    key: 'object-key', expiresAt: new Date(Date.now() + 60_000).toISOString(), url: 'https://storage.invalid/private-ticket',
    method: 'GET', headers: {}, successStatuses: [200],
  } }
  let body: ReadableStream<Uint8Array>
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 200 }))
  let cancelled = 0
  const readable = (cancelFails = false, abort?: AbortController) => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from('abc')) },
    pull() { abort?.abort(new Error('preview request stopped')) },
    cancel() { cancelled++; if (cancelFails) throw new Error('private storage cleanup failure') },
  })
  body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('abc')); controller.close() } })
  assert.equal((await readTicketObject(metadata, {}))!.toString(), 'abc')
  assert.equal(body.locked, false)

  let finishCancel!: () => void, cancelStarted!: () => void
  const cleanup = new Promise<void>(resolve => { finishCancel = resolve })
  const cancelling = new Promise<void>(resolve => { cancelStarted = resolve })
  body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('abc')) },
    async cancel() { cancelled++; cancelStarted(); await cleanup },
  })
  const preview = readTicketObject(metadata, { maxBytes: 2 })
  let settled = false
  void preview.then(() => { settled = true })
  await cancelling
  await Promise.resolve()
  assert.equal(settled, false, 'preview success must await cancellation of the unconsumed remainder')
  assert.equal(body.locked, true)
  finishCancel()
  assert.equal((await preview)!.toString(), 'ab')
  assert.equal(cancelled, 1)
  assert.equal(body.locked, false)

  body = readable(true)
  await assert.rejects(readTicketObject(metadata, { maxBytes: 2 }), error => {
    assert.ok(error instanceof Error && !(error instanceof AggregateError))
    assert.equal(error.message, 'data-platform object ticket stream cleanup failed')
    return true
  })
  assert.equal(body.locked, false)

  const streamFailure = new Error('private storage read failure')
  body = new ReadableStream({ start(controller) { controller.error(streamFailure) } })
  await assert.rejects(readTicketObject(metadata, {}), error => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.message, 'data-platform object read and cleanup failed')
    assert.deepEqual(error.errors.map((cause: Error) => cause.message), [
      'data-platform object ticket stream failed', 'data-platform object ticket stream cleanup failed',
    ])
    return true
  })
  assert.equal(body.locked, false)

  for (const cancelFails of [false, true]) {
    const abort = new AbortController()
    body = readable(cancelFails, abort)
    await assert.rejects(readTicketObject(metadata, { signal: abort.signal }), error => {
      if (cancelFails) {
        assert.ok(error instanceof AggregateError)
        assert.equal(error.errors[0], abort.signal.reason, 'the original cancellation reason must remain first')
        assert.equal(error.errors[1].message, 'data-platform object ticket stream cleanup failed')
      } else assert.equal(error, abort.signal.reason)
      return true
    })
    assert.equal(body.locked, false)
  }
  assert.equal(cancelled, 4)
})
