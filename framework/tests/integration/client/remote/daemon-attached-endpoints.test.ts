// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'
import { observedTestContext } from '../../../../../engineering/testing/observed-operation-flow.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import type { AttachedEndpointSummary, HeartbeatRequest, NodeRegistration, NodeState } from '../../../../../operations/devices/contracts/device.js'
import { REMOTE_HEADLESS_ROLLOUT_ERROR } from '../../../../../operations/devices/src/remote-headless.js'
import { startDaemonHeartbeat } from '../../../../client/integrations/control/src/management.js'
import { createRemoteAttachedSync } from '../../../../client/daemon/src/remote-attached-sync.js'
import { startDaemon } from '../../../../client/daemon/src/runtime.js'
import { registerCoreInstance } from '../../../../client/shared/core-instance/core-instance.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

async function apiJson<T>(url: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  })
  return { status: response.status, body: await response.json() as T }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, description = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function getClosedPort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as { port: number }).port
  await closeTestServer(probe)
  return port
}

caseTest('startDaemonHeartbeat reports attachedEndpoints to real Control, persists them on NodeState, and Control rejects rollout targeting attached endpointId with 409', {
  category: 'harness',
  reason: 'Exercises unified Daemon heartbeat against an isolated in-process Control server, verifying NodeState persistence and 409 rollout exclusion for attached remote headless endpoints.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-attached-control-'))
  const enrollmentToken = 'enroll-daemon-attached-test'
  const control = await createTeamsServer({
    dataFile: join(root, 'control.json'),
    enrollmentToken,
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    initialAdmin: { username: 'admin', password: 'admin-password' },
  })
  let management: ReturnType<typeof startDaemonHeartbeat> | undefined
  try {
    const login = await apiJson<{ accessToken: string }>(`${control.url}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'admin-password' }),
    })
    checkpoint.equal(login.status, 200)
    const adminAuth = { authorization: `Bearer ${login.body.accessToken}` }

    const enrolled = await apiJson<NodeRegistration>(`${control.url}/api/nodes/enroll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${enrollmentToken}` },
      body: JSON.stringify({ hostname: 'desktop-hub-1', platform: process.platform }),
    })
    checkpoint.equal(enrolled.status, 201)
    const node = enrolled.body

    const nowIso = new Date().toISOString()
    let currentAttached: AttachedEndpointSummary[] = [
      {
        endpointId: 'linux-dev-box-1',
        name: 'Linux Dev Box',
        hostname: 'dev-box-01',
        platform: 'linux',
        runtimeMode: 'remote-headless',
        clientUpdateOwner: 'host-desktop',
        hostNodeId: 'placeholder-host',
        remoteInstanceId: 'inst-linux-01',
        version: '2.0.0',
        health: 'healthy',
        connected: true,
        lastSeenAt: nowIso,
      },
    ]

    management = startDaemonHeartbeat({
      isRemote: () => true,
      serverUrl: () => control.url,
      nodeId: () => node.nodeId,
      nodeCredential: () => node.credential,
      dataDir: root,
      heartbeatMs: 25,
      collectCoreSnapshot: async () => ({ coreReady: true, components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }] }),
      attachedEndpoints: async () => currentAttached,
      dispatchCore: async () => undefined,
      runRecoveryOperations: async () => {},
    })
    management.triggerNow()

    await waitUntil(() => management!.state().connected, 5_000, 'host heartbeat connected')

    const nodesRes = await apiJson<NodeState[]>(`${control.url}/api/nodes`, { headers: adminAuth })
    checkpoint.equal(nodesRes.status, 200)
    const hostNode = nodesRes.body.find(item => item.id === node.nodeId)
    checkpoint.ok(hostNode, 'host node must exist in Control')
    checkpoint.equal(hostNode.runtimeMode, 'standard')
    checkpoint.deepEqual(hostNode.attachedEndpoints, [
      {
        ...currentAttached[0],
        hostNodeId: node.nodeId,
        runtimeMode: 'remote-headless',
        clientUpdateOwner: 'host-desktop',
      },
    ])

    const futureExpiry = new Date(Date.now() + 3_600_000).toISOString()
    const updatePreview = await apiJson<{ error: string }>(`${control.url}/api/deployments/client-update-preview`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        requestKey: hash('client-update-attached-409'),
        requestExpiresAt: futureExpiry,
        nodeIds: ['linux-dev-box-1'],
        targets: [{ componentId: 'client-core', version: '2.0.0' }],
      }),
    })
    checkpoint.equal(updatePreview.status, 409)
    checkpoint.equal(updatePreview.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)

    const deployPreview = await apiJson<{ error: string }>(`${control.url}/api/deployments/preview`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        requestKey: hash('deploy-attached-409'),
        requestExpiresAt: futureExpiry,
        scope: 'client',
        nodeIds: ['linux-dev-box-1'],
        targets: [],
      }),
    })
    checkpoint.equal(deployPreview.status, 409)
    checkpoint.equal(deployPreview.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)

    const operationRes = await apiJson<{ error: string }>(`${control.url}/api/operations`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ nodeId: 'linux-dev-box-1', kind: 'diagnose' }),
    })
    checkpoint.equal(operationRes.status, 409)
    checkpoint.equal(operationRes.body.error, REMOTE_HEADLESS_ROLLOUT_ERROR)

    currentAttached = []
    await waitUntil(async () => {
      const updated = await apiJson<NodeState[]>(`${control.url}/api/nodes`, { headers: adminAuth })
      const host = updated.body.find(item => item.id === node.nodeId)
      return Array.isArray(host?.attachedEndpoints) && host.attachedEndpoints.length === 0
    }, 5_000, 'attachedEndpoints cleared on Control')

    await management.close()
    management = undefined
    const staleHb = await apiJson(`${control.url}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.credential}` },
      body: JSON.stringify({
        nodeId: node.nodeId,
        hostname: 'desktop-hub-1',
        platform: process.platform,
        runtimeMode: 'standard',
        components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }],
        attachedEndpoints: [{
          endpointId: 'ghost-after-restart',
          name: 'Ghost Container',
          hostname: 'ghost-c1',
          platform: 'linux',
          runtimeMode: 'remote-headless',
          clientUpdateOwner: 'host-desktop',
          hostNodeId: node.nodeId,
          version: '2.0.0',
          health: 'healthy',
          connected: true,
          lastSeenAt: new Date().toISOString(),
        }],
      }),
    })
    checkpoint.equal(staleHb.status, 200)
    management = startDaemonHeartbeat({
      isRemote: () => true,
      serverUrl: () => control.url,
      nodeId: () => node.nodeId,
      nodeCredential: () => node.credential,
      dataDir: root,
      heartbeatMs: 25,
      collectCoreSnapshot: async () => ({ coreReady: true, components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }] }),
      attachedEndpoints: async () => [],
      dispatchCore: async () => undefined,
      runRecoveryOperations: async () => {},
    })
    management.triggerNow()
    await waitUntil(async () => {
      const updated = await apiJson<NodeState[]>(`${control.url}/api/nodes`, { headers: adminAuth })
      const host = updated.body.find(item => item.id === node.nodeId)
      return Array.isArray(host?.attachedEndpoints) && host.attachedEndpoints.length === 0
    }, 5_000, 'ghost attachedEndpoints reconciled to [] on first heartbeat after Core restart')
  } finally {
    await management?.close()
    await control.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('startDaemonHeartbeat reads localGatewayUrl with Bearer auth and tolerates 404/ECONNREFUSED without blocking heartbeat', {
  category: 'harness',
  reason: 'Verifies local HTTP gateway polling for attached summaries, clean handling of unavailable gateway (404/ECONNREFUSED), and observable error reporting on unexpected 500 without blocking host heartbeats.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-management-local-gateway-'))
  const telemetry = observedTestContext('client-core')
  const heartbeats: HeartbeatRequest[] = []
  let gatewayMode: 'ok' | '404' | '500' = 'ok'
  let lastGatewayAuth: string | undefined
  const nowIso = new Date().toISOString()

  const controlMock = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (request.url === '/api/node/heartbeat') {
      heartbeats.push(JSON.parse(body) as HeartbeatRequest)
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ desired: [], operations: [] }))
  })
  const gatewayMock = createServer((request, response) => {
    lastGatewayAuth = request.headers.authorization
    response.setHeader('content-type', 'application/json')
    if (request.url !== '/api/remote-endpoints/attached-summaries') {
      response.statusCode = 404
      response.end(JSON.stringify({ error: 'not found' }))
      return
    }
    if (gatewayMode === '404') {
      response.statusCode = 404
      response.end(JSON.stringify({ error: 'not enabled' }))
      return
    }
    if (gatewayMode === '500') {
      response.statusCode = 500
      response.end(JSON.stringify({ error: 'gateway boom' }))
      return
    }
    response.end(JSON.stringify([
      {
        endpointId: 'gw-container-1',
        name: 'Gateway Container',
        hostname: 'gw-c1',
        platform: 'linux',
        runtimeMode: 'remote-headless',
        clientUpdateOwner: 'host-desktop',
        hostNodeId: 'ignored-by-host',
        version: '2.0.0',
        health: 'healthy',
        connected: true,
        lastSeenAt: nowIso,
      },
    ]))
  })

  await new Promise<void>(resolve => controlMock.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => gatewayMock.listen(0, '127.0.0.1', resolve))
  const controlUrl = `http://127.0.0.1:${(controlMock.address() as { port: number }).port}`
  const gatewayUrl = `http://127.0.0.1:${(gatewayMock.address() as { port: number }).port}`

  let management: ReturnType<typeof startDaemonHeartbeat> | undefined
  let offlineManagement: ReturnType<typeof startDaemonHeartbeat> | undefined
  try {
    management = startDaemonHeartbeat({
      isRemote: () => true,
      serverUrl: () => controlUrl,
      nodeId: () => 'host-node-1',
      nodeCredential: () => 'node-secret',
      localGatewayUrl: gatewayUrl,
      localCredential: 'local-gw-secret',
      dataDir: root,
      heartbeatMs: 25,
      observe: telemetry.context.observe,
      collectCoreSnapshot: async () => ({ coreReady: true, components: [] }),
      dispatchCore: async () => undefined,
      runRecoveryOperations: async () => {},
    })
    management.triggerNow()

    await waitUntil(() => heartbeats.length >= 1, 5_000, 'first gateway-backed heartbeat')
    checkpoint.equal(lastGatewayAuth, 'Bearer local-gw-secret')
    checkpoint.equal(heartbeats[0].runtimeMode, 'standard')
    checkpoint.equal(heartbeats[0].attachedEndpoints?.length, 1)
    checkpoint.equal(heartbeats[0].attachedEndpoints?.[0].endpointId, 'gw-container-1')
    checkpoint.equal(heartbeats[0].attachedEndpoints?.[0].hostNodeId, 'host-node-1')
    checkpoint.equal(management.state().heartbeatError, undefined)

    gatewayMode = '404'
    const countBefore404 = heartbeats.length
    await waitUntil(() => heartbeats.length > countBefore404 + 1 && management!.state().heartbeatError === undefined, 5_000, '404 heartbeat')
    checkpoint.equal(management.state().connected, true)

    gatewayMode = '500'
    const countBefore500 = heartbeats.length
    await waitUntil(() => heartbeats.length > countBefore500 && Boolean(management!.state().heartbeatError), 5_000, '500 observable error')
    checkpoint.equal(management.state().connected, true)
    checkpoint.match(management.state().heartbeatError!, /gateway attached summaries rejected \(500\)/)
    checkpoint.ok(telemetry.records.some(record => record.name === 'daemon.attached-endpoints.collect.failed'))
    await management.close()
    management = undefined

    const closedPort = await getClosedPort()
    const countBeforeOffline = heartbeats.length
    offlineManagement = startDaemonHeartbeat({
      isRemote: () => true,
      serverUrl: () => controlUrl,
      nodeId: () => 'host-node-1',
      nodeCredential: () => 'node-secret',
      localGatewayUrl: `http://127.0.0.1:${closedPort}`,
      localCredential: 'local-gw-secret',
      dataDir: root,
      heartbeatMs: 25,
      collectCoreSnapshot: async () => ({ coreReady: true, components: [] }),
      dispatchCore: async () => undefined,
      runRecoveryOperations: async () => {},
    })
    offlineManagement.triggerNow()
    await waitUntil(() => heartbeats.length > countBeforeOffline && offlineManagement!.state().connected, 5_000, 'ECONNREFUSED heartbeat')
    checkpoint.equal(offlineManagement.state().heartbeatError, undefined)
    checkpoint.equal(heartbeats.at(-1)?.attachedEndpoints, undefined)
  } finally {
    await management?.close()
    await offlineManagement?.close()
    await closeTestServer(gatewayMock)
    await closeTestServer(controlMock)
    await telemetry.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('createRemoteAttachedSync collects summaries and syncs ONLY connected endpoints with mismatched versions after upgrade', {
  category: 'harness',
  reason: 'Verifies Daemon post-upgrade remote sync selection rules, Bearer auth, structured telemetry, 404/ECONNREFUSED tolerance, and explicit failure propagation for unexpected HTTP/schema errors.',
}, async () => {
  const nowIso = new Date().toISOString()
  const syncCalls: Array<{ endpointId: string; auth?: string; body: unknown }> = []
  let summaryMode: 'normal' | '404' | '500' | 'malformed' = 'normal'
  let lastSummaryAuth: string | undefined

  const summaries: AttachedEndpointSummary[] = [
    {
      endpointId: 'dev-stale-1',
      name: 'Stale Container',
      hostname: 'stale-1',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: 'desktop-host-1',
      remoteInstanceId: 'inst-stale-1',
      version: '2.0.0',
      health: 'healthy',
      connected: true,
      lastSeenAt: nowIso,
    },
    {
      endpointId: 'dev-aligned-1',
      name: 'Aligned Container',
      hostname: 'aligned-1',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: 'desktop-host-1',
      remoteInstanceId: 'inst-aligned-1',
      version: '2.1.0',
      health: 'healthy',
      connected: true,
      lastSeenAt: nowIso,
    },
    {
      endpointId: 'dev-offline-1',
      name: 'Disconnected Container',
      hostname: 'offline-1',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: 'desktop-host-1',
      version: '1.9.0',
      health: 'offline',
      connected: false,
      lastSeenAt: nowIso,
    },
    {
      endpointId: 'dev-failing-sync',
      name: 'Failing Sync Container',
      hostname: 'failing-1',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: 'desktop-host-1',
      version: '2.0.5',
      health: 'healthy',
      connected: true,
      lastSeenAt: nowIso,
    },
    {
      endpointId: 'dev-no-version',
      name: 'Unknown Version Container',
      hostname: 'unknown-ver-1',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: 'desktop-host-1',
      health: 'healthy',
      connected: true,
      lastSeenAt: nowIso,
    },
  ]

  const gateway = createServer(async (request, response) => {
    let rawBody = ''
    for await (const chunk of request) rawBody += chunk
    response.setHeader('content-type', 'application/json')

    if (request.method === 'GET' && request.url === '/api/remote-endpoints/attached-summaries') {
      lastSummaryAuth = request.headers.authorization
      if (summaryMode === '404') {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'not found' }))
        return
      }
      if (summaryMode === '500') {
        response.statusCode = 500
        response.end(JSON.stringify({ error: 'internal error' }))
        return
      }
      if (summaryMode === 'malformed') {
        response.end(JSON.stringify([{ endpointId: 'local', runtimeMode: 'standard' }]))
        return
      }
      response.end(JSON.stringify(summaries))
      return
    }

    const syncMatch = request.method === 'POST' && /^\/api\/remote-endpoints\/([^/]+)\/sync-version$/.exec(request.url ?? '')
    if (syncMatch) {
      const endpointId = decodeURIComponent(syncMatch[1])
      syncCalls.push({
        endpointId,
        auth: request.headers.authorization,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      })
      if (endpointId === 'dev-failing-sync') {
        response.statusCode = 502
        response.end(JSON.stringify({ error: 'ssh tunnel busy' }))
        return
      }
      response.statusCode = 200
      response.end(JSON.stringify({ ok: true, endpointId }))
      return
    }

    response.statusCode = 404
    response.end(JSON.stringify({ error: 'unknown route' }))
  })

  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  const gatewayPort = (gateway.address() as { port: number }).port

  const events: Array<{ name: string; attributes?: Record<string, string | number | boolean>; hasError: boolean }> = []
  const loggedErrors: string[] = []
  const sync = createRemoteAttachedSync({
    gatewayPort,
    credential: 'daemon-local-secret',
    hostNodeId: () => 'desktop-host-1',
    recordEvent: (name, attributes, error) => {
      events.push({ name, attributes, hasError: error !== undefined })
    },
    logger: {
      error: (message) => { loggedErrors.push(message) },
    },
  })

  try {
    const collected = await sync.collectAttachedEndpoints('desktop-host-1')
    checkpoint.equal(lastSummaryAuth, 'Bearer daemon-local-secret')
    checkpoint.equal(collected.length, 5)
    checkpoint.deepEqual(collected.map(item => item.endpointId), [
      'dev-stale-1', 'dev-aligned-1', 'dev-offline-1', 'dev-failing-sync', 'dev-no-version',
    ])

    const result = await sync.triggerVersionSyncAfterUpgrade('2.1.0')
    checkpoint.equal(result.version, '2.1.0')
    checkpoint.deepEqual(result.attempted, ['dev-stale-1', 'dev-failing-sync', 'dev-no-version'])
    checkpoint.deepEqual(result.synced, ['dev-stale-1', 'dev-no-version'])
    checkpoint.deepEqual(result.skipped, [
      { endpointId: 'dev-aligned-1', reason: 'already-aligned' },
      { endpointId: 'dev-offline-1', reason: 'disconnected' },
    ])
    checkpoint.equal(result.failed.length, 1)
    checkpoint.equal(result.failed[0].endpointId, 'dev-failing-sync')
    checkpoint.match(result.failed[0].error, /502/)

    checkpoint.deepEqual(syncCalls.map(call => call.endpointId), ['dev-stale-1', 'dev-failing-sync', 'dev-no-version'])
    for (const call of syncCalls) {
      checkpoint.equal(call.auth, 'Bearer daemon-local-secret')
      checkpoint.deepEqual(call.body, { targetVersion: '2.1.0' })
    }

    checkpoint.ok(events.some(event => event.name === 'remote.upgrade-sync.started' && event.attributes?.endpointId === 'dev-stale-1'))
    checkpoint.ok(events.some(event => event.name === 'remote.upgrade-sync.completed' && event.attributes?.endpointId === 'dev-stale-1'))
    checkpoint.ok(events.some(event => event.name === 'remote.upgrade-sync.completed' && event.attributes?.endpointId === 'dev-no-version'))
    checkpoint.ok(events.some(event => event.name === 'remote.upgrade-sync.failed' && event.attributes?.endpointId === 'dev-failing-sync' && event.hasError))
    checkpoint.ok(events.some(event => event.name === 'remote.upgrade-sync.finished' && event.attributes?.synced === 2 && event.attributes?.failed === 1 && event.attributes?.skipped === 2))

    summaryMode = '404'
    checkpoint.deepEqual(await sync.collectAttachedEndpoints('desktop-host-1'), [])

    summaryMode = '500'
    const logCountBefore500 = loggedErrors.length
    await checkpoint.rejects(sync.collectAttachedEndpoints('desktop-host-1'), /500/)
    checkpoint.ok(loggedErrors.length > logCountBefore500)

    summaryMode = 'malformed'
    const logCountBeforeMalformed = loggedErrors.length
    await checkpoint.rejects(sync.collectAttachedEndpoints('desktop-host-1'), /invalid attached endpoint/)
    checkpoint.ok(loggedErrors.length > logCountBeforeMalformed)

    const closedPort = await getClosedPort()
    const offlineSync = createRemoteAttachedSync({
      gatewayPort: closedPort,
      credential: 'daemon-local-secret',
    })
    checkpoint.deepEqual(await offlineSync.collectAttachedEndpoints('desktop-host-1'), [])
  } finally {
    await closeTestServer(gateway)
  }
})

caseTest('startDaemon triggers background remote version sync on Core readiness without blocking startup', {
  category: 'harness',
  reason: 'Exercises real Daemon runtime startup with gatewayPort configured, verifying non-blocking background POST /api/remote-endpoints/:id/sync-version and structured telemetry when Core is ready.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-runtime-sync-'))
  const credential = 'daemon-runtime-secret'
  const syncTriggered: Array<{ endpointId: string; auth?: string; targetVersion?: string }> = []
  const telemetryRecords: TelemetryRecord[] = []
  let registeredInstance: Awaited<ReturnType<typeof registerCoreInstance>> | undefined

  const mockCore = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/health') {
      response.end(JSON.stringify({ status: 'healthy', pid: process.pid, businessReady: true }))
      return
    }
    if (request.url === '/api/supervision' && registeredInstance) {
      response.end(JSON.stringify(registeredInstance.identity))
      return
    }
    if (request.url?.startsWith('/api/otlp/')) {
      response.statusCode = 202
      response.end('{}')
      return
    }
    response.statusCode = 404
    response.end('{}')
  })

  const mockGateway = createServer(async (request, response) => {
    let rawBody = ''
    for await (const chunk of request) rawBody += chunk
    response.setHeader('content-type', 'application/json')
    if (request.method === 'GET' && request.url === '/api/remote-endpoints/attached-summaries') {
      response.end(JSON.stringify([
        {
          endpointId: 'outdated-remote',
          name: 'Outdated Remote',
          hostname: 'linux-remote-1',
          platform: 'linux',
          runtimeMode: 'remote-headless',
          clientUpdateOwner: 'host-desktop',
          hostNodeId: 'local',
          version: '1.9.0',
          health: 'healthy',
          connected: true,
          lastSeenAt: new Date().toISOString(),
        },
        {
          endpointId: 'aligned-remote',
          name: 'Aligned Remote',
          hostname: 'linux-remote-2',
          platform: 'linux',
          runtimeMode: 'remote-headless',
          clientUpdateOwner: 'host-desktop',
          hostNodeId: 'local',
          version: '2.4.0',
          health: 'healthy',
          connected: true,
          lastSeenAt: new Date().toISOString(),
        },
      ]))
      return
    }
    const match = request.method === 'POST' && /^\/api\/remote-endpoints\/([^/]+)\/sync-version$/.exec(request.url ?? '')
    if (match) {
      const parsed = rawBody ? JSON.parse(rawBody) as { targetVersion?: string } : {}
      syncTriggered.push({
        endpointId: decodeURIComponent(match[1]),
        auth: request.headers.authorization,
        targetVersion: parsed.targetVersion,
      })
      response.end(JSON.stringify({ ok: true }))
      return
    }
    response.statusCode = 404
    response.end('{}')
  })

  await new Promise<void>(resolve => mockCore.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => mockGateway.listen(0, '127.0.0.1', resolve))
  const corePort = (mockCore.address() as { port: number }).port
  const gatewayPort = (mockGateway.address() as { port: number }).port

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    await writeFile(join(root, 'product-release.json'), JSON.stringify({
      release: { version: '2.4.0' },
    }), 'utf8')
    registeredInstance = await registerCoreInstance(root, corePort, '2.0.0')
    daemon = await startDaemon({
      port: 0,
      corePort,
      gatewayPort,
      credential,
      dataDir: root,
      recordTelemetry: record => { telemetryRecords.push(record) },
    })

    checkpoint.equal(daemon.state().status, 'running')
    await waitUntil(() => syncTriggered.length === 1, 5_000, 'daemon background remote version sync')
    checkpoint.deepEqual(syncTriggered, [{
      endpointId: 'outdated-remote',
      auth: `Bearer ${credential}`,
      targetVersion: '2.4.0',
    }])
    await waitUntil(
      () => telemetryRecords.some(record => record.name === 'remote.upgrade-sync.finished'),
      5_000,
      'remote.upgrade-sync.finished telemetry event',
    )
  } finally {
    await daemon?.close({ preserveCore: true })
    await registeredInstance?.release()
    await closeTestServer(mockGateway)
    await closeTestServer(mockCore)
    await rm(root, { recursive: true, force: true })
  }
})
