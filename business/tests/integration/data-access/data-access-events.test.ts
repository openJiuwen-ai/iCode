// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { packDataAccessServer } from '../../../domain/data-access/pack.js'
import { packAccountService } from '../../../foundation/account-access/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { bootDataAccessHost, dataAccessObjectsRoot, dataAccessTestKeys, dataAccessTestQuery, dataPlatformSchemaFor, dropDataAccessTestSchema, fixtureObjectBytes, provisionDataAccessTestSchema, seedEvents, seedProxyObject, signedDataAccessRelease, upsertEvent, waitForProjection, withHarnessUsers, type DataAccessHarness } from '../../support/data-access/harness.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'

const waitForWorkerError = async (checkpoint: Assertions, harness: DataAccessHarness, present: boolean): Promise<string | undefined> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    const response = await fetch(`${harness.app.url}/components/data-access-server/snapshot`, {
      headers: { authorization: 'Bearer management-secret' },
    })
    const error = response.status === 200
      ? ((await response.json() as { projection?: { last_error?: string } }).projection)?.last_error
      : undefined
    if (present === (error !== undefined)) return error
    checkpoint.ok(Date.now() < deadline, `worker failure evidence never became ${present ? 'present' : 'cleared'}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const serve = (observed: ReturnType<typeof bindObservedOperation>, url: string, token: string, input: unknown) => observed.run(() => {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  traceHeaders(headers)
  return fetch(`${url}/business/data-access-server/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
})

flowTest('seeded events feed the projection worker: apply, delete and freshness', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-events-basic-'))
    await resetPluginStores()
    let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    let schema: string | undefined
    try {
      const h = await bootDataAccessHost(checkpoint, root, false, undefined, record => records.push(record))
      app = h.app
      schema = h.schema
      const first = upsertEvent('sess_aaa1')
      const [firstSeq] = await h.seed(withHarnessUsers(h.userIds, [first]))
      checkpoint.equal(firstSeq, 1, 'seq is assigned by the store starting at 1')
      await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_aaa1' })).status === 200 ? 1 : 0, 1, 'upsert must reach the projection')
      const objectBytes = fixtureObjectBytes('sess_aaa1')
      const objectLocation = `session/${first.object.sha256.slice(0, 2)}/${first.object.sha256}`
      const dp = dataPlatformSchemaFor(h.schema)
      if (dp === undefined) throw new Error('each harness schema is paired with a data-platform fixture schema')
      await seedProxyObject(dp, dataAccessObjectsRoot(root), { sha256: first.object.sha256, bytes: objectBytes, channel: 'session', location: objectLocation })
      const served = await serve(observed, h.app.url, h.token, { action: 'objects.get', object_id: first.object.ref })
      checkpoint.equal(served.status, 200)
      const objectBody = await served.json() as unknown as { sha256: string; bytes: number }
      checkpoint.equal(objectBody.sha256, first.object.sha256)
      checkpoint.equal(objectBody.bytes, objectBytes.length)

      await h.seed({ type: 'record.delete', product: 'agent-session', record_key: 'sess_aaa1' })
      await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_aaa1' })).status === 404 ? 1 : 0, 1, 'delete must remove the row')
      const replacement = upsertEvent('sess_aaa1', { started_at: '2026-09-02T09:00:00.000Z' })
      await h.seed(withHarnessUsers(h.userIds, [replacement]))
      await waitForProjection(async () => {
        const record = await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_aaa1' })
        return record.status === 200 && (record.body as unknown as { started_at: string }).started_at === replacement.started_at ? 1 : 0
      }, 1, 're-upsert must replace the row')

      const fresh = await h.query({ action: 'items.query', product: 'agent-session' })
      const freshBody = fresh.body as unknown as { data_fresh_through: string; stale: boolean }
      checkpoint.ok(Date.parse(freshBody.data_fresh_through) > Date.now() - 60_000, 'watermark must track apply time')
      checkpoint.equal(freshBody.stale, false)
    } finally {
      delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
      await app?.close()
      await rm(root, { recursive: true, force: true })
      if (schema !== undefined) await dropDataAccessTestSchema(schema)
    }
  })
})

flowTest('projection worker survives restarts and surfaces storage failures without silent swallowing', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '250'
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-events-restart-'))
    await resetPluginStores()
    let app: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    let schema: string | undefined
    try {
      let h = await bootDataAccessHost(checkpoint, root, false, undefined, record => records.push(record))
      app = h.app
      schema = h.schema
      const userIds = h.userIds
      await h.seed(withHarnessUsers(userIds, [upsertEvent('sess_boot1')]))
      await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_boot1' })).status === 200 ? 1 : 0, 1, 'first boot apply')
      checkpoint.equal(((await h.snapshot()).projection as { applied_seq: number }).applied_seq, 1)
      const token = h.token
      await h.app.close()

      h = await bootDataAccessHost(checkpoint, root, true, token, record => records.push(record))
      app = h.app
      const restored = (await h.snapshot()).projection as { applied_seq: number; records: number }
      checkpoint.equal(restored.applied_seq, 1, 'worker state must survive restart')
      checkpoint.equal(restored.records, 1, 'restored rows must not be replayed into duplicates')
      const [boot2Seq] = await h.seed(withHarnessUsers(userIds, [upsertEvent('sess_boot2', { started_at: '2026-09-03T08:00:00.000Z' })]))
      checkpoint.equal(boot2Seq, 2, 'seq continues from the stream tail after restart')
      await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_boot2' })).status === 200 ? 1 : 0, 1, 'post-restart apply')
      const served = await serve(observed, h.app.url, h.token, { action: 'items.get', product: 'agent-session', key: 'sess_boot2' })
      checkpoint.equal(served.status, 200)

      const [third] = withHarnessUsers(userIds, [upsertEvent('sess_boot3', { started_at: '2026-09-04T08:00:00.000Z' })])
      await dataAccessTestQuery(h.schema, `INSERT INTO data_access_events (at,type,product,record_key,payload) VALUES ($1,$2,$3,$4,'{}')`,
        [new Date().toISOString(), third.type, third.product, third.record_key])
      const failed = await waitForWorkerError(checkpoint, h, true)
      checkpoint.ok(failed, 'worker failure must be visible in the management snapshot')
      checkpoint.equal(((await h.snapshot()).projection as { applied_seq: number }).applied_seq, 2)
      await dataAccessTestQuery(h.schema, 'UPDATE data_access_events SET payload = $1 WHERE seq = 3', [JSON.stringify(third)])
      await waitForWorkerError(checkpoint, h, false)
      await waitForProjection(async () => (await h.query({ action: 'items.get', product: 'agent-session', key: 'sess_boot3' })).status === 200 ? 1 : 0, 1, 'recovery apply')
      await h.app.close()
      app = undefined

      await dataAccessTestQuery(h.schema, `UPDATE data_access_kv SET v = 'tampered'`)
      await checkpoint.rejects(createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() }), /hmac key/, 'tampered cursor signing key must block startup')

      await dataAccessTestQuery(h.schema, `UPDATE schema_migrations SET sha256 = '${'0'.repeat(64)}'`)
      await checkpoint.rejects(createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() }), /sha256/, 'tampered migration ledger must block startup')
    } finally {
      delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
      await app?.close()
      await rm(root, { recursive: true, force: true })
      if (schema !== undefined) await dropDataAccessTestSchema(schema)
    }
  })
})

flowTest('projection worker emits Trace evidence through the host observer', { category: 'business' }, async flow => {
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '60000'
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-events-trace-'))
    await resetPluginStores()
    const schema = await provisionDataAccessTestSchema(root, false)
    const app = await createBusinessHost({ dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions(), port: 0, recordTelemetry: record => records.push(record) })
    try {
      const install = async (componentId: string, version: string, bytes: Buffer, dependencies?: ComponentDependency[]) => {
        const response = await fetch(`${app.url}/components/apply`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer management-secret' },
          body: JSON.stringify({ release: signedDataAccessRelease(componentId, version, bytes, dependencies), artifact: bytes.toString('base64') }),
        })
        checkpoint.equal(response.status, 200, await response.text())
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
      const registered = await fetch(`${app.url}/business/account-access-server/call`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: { action: 'register', username: 'owner', password: 'owner-password' } }),
      })
      checkpoint.equal(registered.status, 200)
      const owner = await registered.json() as { accessToken: string }

      await waitForTraceOperation(() => records, { name: 'data-access.projection.apply', status: 'ok', componentId: 'data-access-server' })

      const [seededSeq] = await seedEvents(schema, upsertEvent('sess_trace'))
      checkpoint.equal(seededSeq, 1, 'the first seeded row is assigned seq 1')
      const seededRows = await dataAccessTestQuery(schema, 'SELECT type, product, record_key, at FROM data_access_events WHERE seq = 1')
      checkpoint.deepEqual(seededRows[0]?.type, 'record.upsert')
      checkpoint.deepEqual(seededRows[0]?.product, 'agent-session')
      checkpoint.deepEqual(seededRows[0]?.record_key, 'sess_trace')
      checkpoint.ok(typeof seededRows[0]?.at === 'string' && Number.isFinite(Date.parse(String(seededRows[0].at))), 'at must be an ISO timestamp text')

      const served = await serve(observed, app.url, owner.accessToken, { action: 'items.query', product: 'agent-session' })
      checkpoint.equal(served.status, 200)
    } finally {
      delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
      await app.close()
      await rm(root, { recursive: true, force: true })
      await dropDataAccessTestSchema(schema)
    }
  })
})
