// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { writeSourceClientLauncher } from '../../../../engineering/development/local-credential.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import versions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { currentClientPlatformApis, installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions, trackPoolShutdown } from '../../../../engineering/testing/service-pg.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { packProjectManagement, packProjectManagementService } from '../../../foundation/project-management/pack.js'
import { packTeamGroups, packTeamGroupsService } from '../../../foundation/team-groups/pack.js'
import { packAccountAccess, packAccountService } from '../../../foundation/account-access/pack.js'

async function rotationFaults(hostUrl: string) {
  const accountPath = '/business/account-access-server/call'
  const paths = new Set([accountPath, '/business/team-groups-server/call', '/business/project-management-server/call'])
  const state = {
    fault: 'none' as 'none' | 'drop-committed' | 'unavailable',
    refreshes: [] as Array<{ operationId: string; status: number }>,
  }
  const server = createServer(async (request, response) => {
    try {
      const path = request.url ?? ''
      if (request.method !== 'POST' || !paths.has(path)) {
        response.writeHead(404).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      const { input } = JSON.parse(body)
      if (path === accountPath && input.action === 'refresh' && state.fault === 'unavailable') {
        state.fault = 'none'
        response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"test outage"}')
        return
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (request.headers.traceparent) headers.traceparent = String(request.headers.traceparent)
      if (request.headers.authorization) headers.authorization = request.headers.authorization
      const reply = await fetch(new URL(path, hostUrl), { method: 'POST', headers, body, redirect: 'error' })
      const bytes = Buffer.from(await reply.arrayBuffer())
      if (path === accountPath && input.action === 'refresh') {
        state.refreshes.push({ operationId: input.operationId, status: reply.status })
        if (reply.ok && state.fault === 'drop-committed') {
          state.fault = 'none'
          response.destroy()
          return
        }
      }
      response.writeHead(reply.status, { 'content-type': 'application/json' }).end(bytes)
    } catch (error) {
      response.destroy(error instanceof Error ? error : new Error(String(error)))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    state, origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}

flowTest('a restarted Core recovers a committed expired rotation and signs out a pending session after a service outage', {
  category: 'business', timeout: 90_000,
}, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'teams-rotation-recovery-'))
  const pg = testPgOptions()
  const cluster = new Pool({ connectionString: pg.url, max: 1 })
  const closeCluster = trackPoolShutdown(cluster)
  const database = 'rotation_' + randomUUID().replaceAll('-', '')
  const databaseUrl = new URL(pg.url)
  databaseUrl.pathname = '/' + database
  const store = new Pool({ connectionString: databaseUrl.href, max: 1 })
  const closeStore = trackPoolShutdown(store)
  let databaseCreated = false
  const username = 'rotation-' + randomUUID()
  const password = randomUUID()
  const credential = randomUUID()
  const records: TelemetryRecord[] = []
  const observed = () => bindObservedOperation(flow, () => records, {
    name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok',
    checkpoints: { response: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  let service: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let proxy: Awaited<ReturnType<typeof rotationFaults>> | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let userId: string | undefined
  try {
    await cluster.query('CREATE DATABASE ' + database)
    databaseCreated = true
    service = await createBusinessHost({
      dataDir: join(root, 'service'), pg: { ...pg, url: databaseUrl.href },
      token: credential, callToken: randomUUID(), authorizerComponentId: 'account-access-server',
    })
    const services = [['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService],
      ['project-management-server', packProjectManagementService]] as const
    for (const [id, pack] of services) {
      const artifact = await pack(versions.components[id], join(root, id + '.json'))
      const payload = Buffer.from(JSON.stringify({ ...artifact, sourceKind: 'teams', runtimePlatform: process.platform + '-' + process.arch }))
      const release = describePlugin(payload, { artifact: id + '.json', publisher: 'icode-teams-official' })
      const installed = await fetch(new URL('/components/apply', service.url), {
        method: 'POST', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
        body: JSON.stringify({ release, artifact: payload.toString('base64') }),
      })
      if (!installed.ok) throw new Error('Installing ' + id + ' failed: HTTP ' + installed.status + ' ' + await installed.text())
      await installed.arrayBuffer()
    }
    proxy = await rotationFaults(service.url)
    const { state, origin } = proxy
    const dataDir = join(root, 'core')
    const initialBundles: NonNullable<Parameters<typeof startCore>[0]['initialBundles']> = []
    const clients = [['account-access', packAccountAccess], ['team-groups', packTeamGroups], ['project-management', packProjectManagement]] as const
    for (const [id, pack] of clients) {
      const bundleDir = join(root, id)
      await mkdir(bundleDir)
      const packed = await pack(versions.components[id], join(root, id + '.json'))
      packed.manifest.sourceKind = 'teams'
      await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify(packed.manifest))
      for (const [file, source] of Object.entries(packed.files)) await writeFile(join(bundleDir, file), source)
      initialBundles.push({ manifest: packed.manifest, artifactPath: bundleDir })
    }
    await installClientPlatformFixture(dataDir, {}, currentClientPlatformApis)
    const sourceLauncher = await writeSourceClientLauncher(join(root, 'source-cli'), origin)
    const launch = () => startCore({ credential, dataDir, businessUrl: origin, sourceLauncher, initialBundles, recordTelemetry: record => records.push(record) })
    core = await launch()
    const call = async (action: string, input: Record<string, unknown> = {}, component = 'account-access') => {
      const headers = { authorization: 'Bearer ' + credential, 'content-type': 'application/json' }
      traceHeaders(headers)
      const reply = await fetch('http://127.0.0.1:' + core!.port + '/api/bundles/' + component + '/call', {
        method: 'POST', headers, body: JSON.stringify({ action, ...input }),
      })
      return { status: reply.status, body: await reply.json() }
    }
    const replay = observed()
    await replay.checkpoint('response', async (assert: Assertions) => {
      const registered = await call('register', { username, password })
      assert.equal(registered.status, 200)
      userId = registered.body.result.account.userId
      assert.equal(typeof userId, 'string')
      const team = await call('create', { name: username }, 'team-groups')
      assert.equal(team.status, 200)
      const projectId = randomUUID()
      const created = await call('project.create', { projectId, teamId: team.body.result.id, operationId: randomUUID(),
        definition: { name: username, description: '', businessOwnerId: userId, visibility: 'team', resources: [],
          repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/example/repo', identity: 'github.com/example/repo' } },
      }, 'project-management')
      assert.equal(created.status, 200, created.body.error)
      state.fault = 'drop-committed'
      const lost = await call('refresh')
      assert.notEqual(lost.status, 200)
      assert.deepEqual(state.refreshes.map(r => r.status), [200], 'response dropped after a real committed rotation')

      const aged = await store.query(`WITH aged_session AS (
        UPDATE account_access.sessions SET access_expires_at = access_expires_at - interval '1 hour',
          refresh_expires_at = refresh_expires_at - interval '1 hour' WHERE user_id = $1 RETURNING access_hash
      ) UPDATE account_access.session_rotations SET expires_at = expires_at - interval '1 hour'
        WHERE next_access_hash IN (SELECT access_hash FROM aged_session)`, [userId])
      assert.equal(aged.rowCount, 1)
      const expiry = await store.query(`SELECT access_expires_at < now() AS expired, refresh_expires_at > now() AS renewable
        FROM account_access.sessions WHERE user_id = $1`, [userId])
      assert.deepEqual(expiry.rows, [{ expired: true, renewable: true }])
      await core!.close()
      core = undefined
      core = await launch()
      const project = await replay.run(() => call('project.get', { projectId }, 'project-management'))
      assert.equal(project.status, 200, project.body.error)
      assert.equal(project.body.result.subject, userId)
      assert.equal(project.body.result.project.projectId, projectId)
      assert.equal(project.body.result.permissions.write, true)
      assert.deepEqual(state.refreshes.map(r => r.status), [200, 200, 200])
      assert.equal(state.refreshes[1].operationId, state.refreshes[0].operationId, 'first request replays the committed operation')
      assert.notEqual(state.refreshes[2].operationId, state.refreshes[0].operationId, 'second rotation issues a fresh access token')
    })

    const signout = observed()
    await signout.checkpoint('response', async (assert: Assertions) => {
      state.fault = 'drop-committed'
      assert.notEqual((await call('refresh')).status, 200)
      assert.equal(state.refreshes.length, 4)
      assert.equal(state.refreshes[3].status, 200)
      state.fault = 'unavailable'
      const failed = await call('logout')
      assert.notEqual(failed.status, 200)
      assert.match(failed.body.error, /500/)
      assert.equal((await call('status')).body.result.account.userId, userId)
      const removed = await store.query(`DELETE FROM account_access.session_rotations WHERE next_access_hash IN
        (SELECT access_hash FROM account_access.sessions WHERE user_id = $1)`, [userId])
      assert.equal(removed.rowCount, 1)
      const confirmed = await signout.run(() => call('logout'))
      assert.equal(confirmed.status, 200)
      assert.equal(confirmed.body.result.account, null)
      assert.deepEqual(state.refreshes[4], { operationId: state.refreshes[3].operationId, status: 401 })
      const sessions = await store.query('SELECT count(*)::int AS count FROM account_access.sessions WHERE user_id = $1', [userId])
      assert.equal(sessions.rows[0].count, 0, 'logout revoked the committed candidate on the real host')
      assert.equal((await call('status')).body.result.account, null)
      assert.equal((await call('login', { username, password })).body.result.account.userId, userId)
      assert.equal((await call('logout')).body.result.account, null)
    })
  } finally {
    try {
      await core?.close()
      await proxy?.close()
      await service?.close()
    } finally {
      try {
        await closeStore()
        if (databaseCreated) await cluster.query('DROP DATABASE ' + database + ' WITH (FORCE)')
      } finally {
        await closeCluster()
        await rm(root, { recursive: true, force: true })
      }
    }
  }
})
