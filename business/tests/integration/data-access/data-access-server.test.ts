// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packDataAccessServer } from '../../../domain/data-access/pack.js'
import { packAccountService } from '../../../foundation/account-access/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import type { BusinessSession } from '../../../../business/foundation/account-access/src/contract.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { dataAccessTestKeys, dropDataAccessTestSchema, provisionDataAccessTestSchema, signedDataAccessRelease } from '../../support/data-access/harness.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'


flowTest('data-access-server serves the product list through the authenticated call entry', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok',
    checkpoints: { served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-server-'))
    await resetPluginStores()
    const schema = await provisionDataAccessTestSchema(root, false)
    const options = { dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions(), recordTelemetry: (record: TelemetryRecord) => records.push(record) }
    const app = await createBusinessHost(options)
    const call = async (componentId: string, input: unknown, credential?: string) => fetch(`${app.url}/business/${componentId}/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }),
    })
    const account = (input: unknown, credential?: string) => call('account-access-server', input, credential)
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
      const registered = await account({ action: 'register', username: 'owner', password: 'owner-password' })
      checkpoint.equal(registered.status, 200)
      const session = await registered.json() as BusinessSession

      checkpoint.equal((await call('data-access-server', { action: 'products.list' })).status, 401, 'unauthenticated callers are rejected by the authorizer')
      checkpoint.equal((await call('data-access-server', { action: 'products.list' }, options.callToken)).status, 401, 'management and call tokens are not user credentials')

      const groups = join(root, 'groups.json')
      await packTeamGroupsService('2.0.4', groups)
      await install('team-groups-server', '2.0.4', await readFile(groups), JSON.parse(await readFile(groups, 'utf8')).dependencies)
      const artifact = join(root, 'data-access-server.json')
      await packDataAccessServer('1.1.0', artifact)
      await install('data-access-server', '1.1.0', await readFile(artifact), JSON.parse(await readFile(artifact, 'utf8')).dependencies)

      const unknown = await call('data-access-server', { action: 'pull-tasks.create' }, session.accessToken)
      checkpoint.equal(unknown.status, 400)
      const unknownBody = await unknown.json() as { error: string }
      checkpoint.match(unknownBody.error, /unsupported data-access action/)

      const served = await observed.run(() => {
        const headers = { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` }
        traceHeaders(headers)
        return fetch(`${app.url}/business/data-access-server/call`, { method: 'POST', headers, body: JSON.stringify({ input: { action: 'products.list' } }) })
      })
      checkpoint.equal(served.status, 200)
      const { products } = await served.json() as { products: Array<Record<string, unknown>> }
      checkpoint.equal(products.length, 1)
      checkpoint.deepEqual(products[0], {
        id: 'agent-session', version: 1, display_name: 'Agent 会话数据',
        description: '每次 Agent 会话的清单、标准化索引、原始对象引用',
        filters: ['started_at', 'team_id', 'user_id', 'session_id', 'repository_identity'],
        schema_ref: 'docs/specs/data-opening.md',
        data_form: 'session-tree', data_origin: 'data-platform',
        stats: { records: 0, objects: 0 },
      })

      const empty = await call('data-access-server', { action: 'items.query', product: 'agent-session' }, session.accessToken)
      checkpoint.equal(empty.status, 200)
      const emptyBody = await empty.json() as { items: unknown[]; data_fresh_through: string | null; stale: boolean; projection_lag_seconds: number | null }
      checkpoint.deepEqual(emptyBody.items, [])
      checkpoint.equal(emptyBody.data_fresh_through, null)
      checkpoint.equal(emptyBody.stale, false)
      checkpoint.equal(emptyBody.projection_lag_seconds, null)
      checkpoint.equal((await call('data-access-server', { action: 'items.get', product: 'agent-session', key: 'sess_missing' }, session.accessToken)).status, 404)

      const snapshot = await fetch(`${app.url}/components/data-access-server/snapshot`, {
        headers: { authorization: `Bearer ${options.token}` },
      })
      checkpoint.equal(snapshot.status, 200)
      const snapshotBody = await snapshot.json() as Record<string, unknown>
      checkpoint.deepEqual(snapshotBody.projection, { applied_seq: 0, records: 0 })
      checkpoint.deepEqual(snapshotBody.products, { 'agent-session': { records: 0, objects: 0 } })
      const syncState = snapshotBody.sync as { watermark?: string; synced_at?: string; last_error?: string }
      checkpoint.ok(syncState && typeof syncState === 'object', 'the sync worker state must be part of the management snapshot')
      checkpoint.equal(syncState.last_error, undefined, 'an empty upstream must keep the sync worker healthy')
      checkpoint.equal(syncState.watermark, undefined, 'an empty upstream must not advance the sync watermark')
    } finally {
      await app.close()
      await rm(root, { recursive: true, force: true })
      await dropDataAccessTestSchema(schema)
    }
  })
})
