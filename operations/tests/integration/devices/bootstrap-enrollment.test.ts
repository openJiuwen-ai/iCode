// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { processTrace } from '../../support/applications/deployment/process-trace-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { controlFlow, controlInvocation } from '../../support/applications/deployment/control-flow.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createTeamsServer } from '../../../../console/src/server.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { requestJson } from '../../../../framework/shared/http/http.js'
import type { HeartbeatResponse, NodeRegistration } from '../../../devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import { createArtifactArchive } from '../../../../engineering/tests/support/release/artifact-archive.js'

flowTest('explicit unattended enrollment installs an administrator-frozen official baseline and keeps bootstrap downloads available', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bootstrap-'))
  const releaseDir = join(root, 'releases')
  const installerDir = join(root, 'installers')
  const artifact = Buffer.from('core bundle')
  await mkdir(join(releaseDir, 'client-core', '3.0.0'), { recursive: true })
  for (const platform of ['darwin-arm64', 'linux-x64', 'win32-x64']) await mkdir(join(releaseDir, 'bootstrap', '3.0.0', platform), { recursive: true })
  await mkdir(installerDir, { recursive: true })
  await writeFile(join(releaseDir, 'client-core', '3.0.0', 'artifact.json'), artifact)
  await writeFile(join(releaseDir, 'client-core', '3.0.0', 'manifest.json'), JSON.stringify({
    componentId: 'client-core', version: '3.0.0', type: 'platform', artifact: 'artifact.json',
    sha256: createHash('sha256').update(artifact).digest('hex'), publisher: 'icode-teams-official', hostApi: 'component-v1',
  }))
  const bootstrapPlatforms: Record<string, { files: Record<string, { sha256: string }> }> = {}
  for (const [platform, runtime] of Object.entries({ 'darwin-arm64': 'runtime.tar.gz', 'linux-x64': 'runtime.tar.gz', 'win32-x64': 'runtime.zip' })) {
    const values = { 'app.zip': platform === 'linux-x64' ? 'bootstrap' : `app-${platform}`, [runtime]: `runtime-${platform}`, 'SHA256SUMS.txt': `sums-${platform}` }
    bootstrapPlatforms[platform] = { files: {} }
    for (const [name, value] of Object.entries(values)) {
      await writeFile(join(releaseDir, 'bootstrap', '3.0.0', platform, name), value)
      bootstrapPlatforms[platform].files[name] = { sha256: createHash('sha256').update(value).digest('hex') }
    }
  }
  await writeFile(join(releaseDir, 'bootstrap', '3.0.0', 'manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '3.0.0', maturity: 'stable', source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-09-08T00:00:00.000Z', platforms: bootstrapPlatforms,
  }))
  await writeFile(join(installerDir, 'install.sh'), '#!/bin/sh\n')
  await writeFile(join(installerDir, 'install.ps1'), 'Write-Host install\n')
  await writeFile(join(installerDir, 'uninstall.sh'), '#!/bin/sh\necho uninstall\n')
  await writeFile(join(installerDir, 'uninstall.ps1'), 'Write-Host uninstall\n')

  const archive = await createArtifactArchive(join(root, 'archive'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir, installerDir, deploymentPrepareTimeoutMs: 0, enrollmentToken: 'enroll-once', ...archive.options })
  const http = controlFlow(flow, () => app)
  const check = <T>(path: string, status: number, event: string | undefined, attributes: Record<string, string | number | boolean>, invoke: (assert: Assertions, headers: Record<string, string>) => Promise<T>) => controlInvocation(flow, app, path, 'POST', { status, event, attributes }, invoke)
  const post = <T>(path: string, body: unknown, token?: string, trace?: Record<string, string>) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...trace }
    if (!trace?.traceparent) traceHeaders(headers)
    return requestJson<T>(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  try {
    const admin = await check('/api/admin/bootstrap', 201, 'control.identity.committed', { bootstrap: true, users: 1 }, async (assert: Assertions, headers) => {
      const session = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }, undefined, headers); assert.ok(session.accessToken); return session
    })
    await check('/api/nodes/enroll', 401, undefined, {}, async (assert: Assertions, headers) => {
      await assert.rejects(post('/api/nodes/enroll', { hostname: 'new-node', platform: 'linux' }, 'wrong', headers), /invalid enrollment token/)
    })
    const node = await check('/api/nodes/enroll', 201, 'control.node.enrolled', { replay: false, nodes: 1 }, async (assert: Assertions, headers) => {
      const value = await post<NodeRegistration>('/api/nodes/enroll', { hostname: 'new-node', platform: 'linux' }, 'enroll-once', headers); assert.ok(value.nodeId); return value
    })
    const heartbeat = (components: unknown[], deploymentReceipts: unknown[] = []) => post<HeartbeatResponse>('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'new-node', platform: 'linux', components, deploymentReceipts }, node.credential)
    await check('/api/node/heartbeat', 200, 'control.heartbeat.selection', { desired: 0 }, async (assert: Assertions, headers) => {
      const first = await post<HeartbeatResponse>('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'new-node', platform: 'linux', components: [] }, node.credential, headers)
      assert.deepEqual(first.desired, []); assert.equal(first.deploymentInstructions, undefined)
    })
    const adminHeaders = { authorization: `Bearer ${admin.accessToken}`, 'content-type': 'application/json' }
    const preview = await http.request('/api/deployments/preview', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ nodeIds: [node.nodeId], targets: [{ componentId: 'client-core', version: '3.0.0' }] }) }, { status: 201 }, async (assert: Assertions, response) => {
      const value = await response.json(); assert.equal(value.plan.hosts.find((host: { nodeId: string }) => host.nodeId === node.nodeId).components[0].release.version, '3.0.0'); return value
    })
    await http.request(`/api/deployments/${preview.id}/start`, { method: 'POST', headers: adminHeaders }, { status: 200 }, async (assert: Assertions, response) => assert.equal((await response.json()).id, preview.id))
    let prepare: NonNullable<HeartbeatResponse['deploymentInstructions']>[number]
    await check('/api/node/heartbeat', 200, 'control.heartbeat.selection', { desired: 0 }, async (assert: Assertions) => {
      const result = await heartbeat([]); prepare = result.deploymentInstructions![0]!
      assert.equal(prepare.action, 'prepare'); assert.equal(prepare.planId, preview.plan.id)
      assert.equal(prepare.host.components[0]!.release.sha256, createHash('sha256').update(artifact).digest('hex'))
      assert.deepEqual(result.desired, [])
    })
    const identity = { planId: prepare!.planId, preparationId: prepare!.preparationId, nodeId: node.nodeId, confirmed: true }
    await check('/api/node/heartbeat', 200, 'control.heartbeat.selection', { desired: 0 }, async (assert: Assertions) => {
      const ready = await heartbeat([], [{ ...identity, phase: 'ready', installations: { 'client-core': null } }])
      assert.equal(ready.deploymentInstructions![0]!.action, 'execute')
      assert.equal(ready.deploymentInstructions![0]!.preparationId, prepare!.preparationId)
    })
    const installation = { version: '3.0.0', digest: createHash('sha256').update(artifact).digest('hex'), artifactSha256: createHash('sha256').update(artifact).digest('hex'), enabled: true }
    await check('/api/node/heartbeat', 200, 'control.heartbeat.selection', { desired: 0 }, async (assert: Assertions) => {
      const completed = await heartbeat([{ id: 'client-core', type: 'platform', version: '3.0.0', health: 'healthy', installation }], [{ ...identity, phase: 'completed', installations: { 'client-core': installation } }])
      assert.deepEqual(completed.desired, [])
      assert.equal(completed.deploymentInstructions, undefined, 'the completed frozen baseline must not authorize another deployment instruction')
    })
    await http.request('/api/bootstrap/release.json', {}, { status: 200 }, async (assert: Assertions, response) => { assert.equal((await response.json() as { version: string }).version, '3.0.0') })
    await http.request('/api/bootstrap/3.0.0/linux-x64/app.zip', {}, { status: 200, observedStatus: 307 }, async (assert: Assertions, response) => {
      assert.equal(response.status, 200, 'the client follows Control redirect to Archive')
      assert.equal(await response.text(), 'bootstrap')
    })
    await http.request('/install.sh', {}, { status: 200 }, async (assert: Assertions, response) => { assert.match(await response.text(), /bin\/sh/) })
    await http.request('/uninstall.sh', {}, { status: 200 }, async (assert: Assertions, response) => { assert.match(await response.text(), /echo uninstall/) })
    await http.request('/uninstall.ps1', {}, { status: 200 }, async (assert: Assertions, response) => { assert.match(await response.text(), /Write-Host uninstall/) })
  } finally {
    await app.close()
    await archive.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('explicit unattended enrollment remains idempotent across Control restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-enrollment-'))
  const dataFile = join(root, 'control.json')
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, enrollmentToken: 'enroll' })
  const http = controlFlow(flow, () => app)
  const post = (path: string, body: unknown, status: number, token = 'enroll', event?: string, attributes?: Record<string, string | number | boolean>, verify?: (assert: Assertions, value: any) => Promise<void> | void) =>
    http.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }, { status, event, attributes }, async (assert: Assertions, response) => {
      const result = { status: response.status, body: await response.json() }; assert.equal(result.status, status); await verify?.(assert, result); return result
    })
  try {
    const admin = await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }, 201, 'enroll', 'control.identity.committed', { bootstrap: true, users: 1 })
    const input = { hostname: 'unattended-node', platform: 'linux', requestId: randomUUID(), credential: randomBytes(32).toString('base64url') }
    const enrolled = await post('/api/nodes/enroll', input, 201, 'enroll', 'control.node.enrolled', { replay: false, nodes: 1, platform: 'linux' }, async (assert: Assertions, result) => {
      const before = JSON.parse(await readFile(dataFile, 'utf8'))
      assert.equal(before.nodes.length, 1)
      assert.equal(result.body.nodeId, before.nodes[0].id)
      assert.equal((await readFile(dataFile, 'utf8')).includes(input.credential), false, 'Control must not persist plaintext device credentials')
    })
    const nodeId = enrolled.body.nodeId
    const port = Number(new URL(app.url).port)
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, enrollmentToken: 'enroll', port })
    const committed = await readFile(dataFile, 'utf8')
    await Promise.all([input, { ...input, requestId: input.requestId.toUpperCase() }].map(body => post('/api/nodes/enroll', body, 200, 'enroll', 'control.node.enrolled', { replay: true, nodes: 1, 'target.nodeId': nodeId }, async (assert: Assertions, result) => {
      assert.deepEqual(result, { status: 200, body: { nodeId, credential: input.credential } })
      assert.equal(await readFile(dataFile, 'utf8'), committed, 'replay must not mutate persisted state')
    })))
    await post('/api/nodes/enroll', input, 401, 'wrong')
    await post('/api/nodes/enroll', { ...input, hostname: 'changed' }, 409)
    await post('/api/nodes/enroll', { ...input, credential: 'x'.repeat(43) }, 409)
    await post('/api/nodes/enroll', { ...input, requestId: '00000000-0000-0000-0000-000000000000' }, 409)
    await post('/api/nodes/enroll', { ...input, credential: undefined }, 400)
    await http.request('/api/nodes', { headers: { authorization: `Bearer ${admin.body.accessToken}` } }, { status: 200, event: 'control.nodes.read', attributes: { nodes: 1 } }, async (assert: Assertions, response) => {
      const nodes = await response.json() as Array<Record<string, unknown>>
      assert.equal(nodes.length, 1)
      for (const key of ['credentialHash', 'enrollmentRequestId', 'enrollmentRequestHash']) assert.equal(Object.hasOwn(nodes[0], key), false)
    })
    await post(`/api/nodes/${nodeId}/revoke`, {}, 200, admin.body.accessToken, 'control.node.lifecycle', { 'target.nodeId': nodeId, lifecycle: 'revoked' })
    await post('/api/nodes/enroll', input, 409, 'enroll', undefined, undefined, async (assert: Assertions, result) => {
      assert.equal(result.status, 409, 'replay cannot revive a revoked device')
      assert.equal(JSON.parse(await readFile(dataFile, 'utf8')).nodes.length, 1)
    })
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('installer does not require or create a management identity', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-management-install-'))
  const dataDir = join(root, 'state')
  await mkdir(dataDir)
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  const initialState = await readFile(app.dataFile, 'utf8')
  const output = join(dataDir, 'client.env')
  const trace = processTrace(flow, root, { name: 'client.bootstrap.configuration', terminal: 'ok', checkpoints: { configuration: { event: 'client.bootstrap.configuration.committed', attributes: { registered: false, reused: false } } } })
  const run = () => promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('framework/client/installation/src/bootstrap-client.ts'), '--output', output], {
    env: { ...trace.env, ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: dataDir, ICODE_SERVER_URL: app.url, ICODE_NODE_HOSTNAME: 'isolated-installer' }, timeout: 5_000,
  })
  try {
    try {
      await trace.operation.checkpoint('configuration', async (assert: Assertions) => {
        await run()
        const environment = await readFile(output, 'utf8')
        assert.match(environment, /ICODE_PENDING_NODE_ID=/)
        assert.doesNotMatch(environment, /ICODE_NODE_CREDENTIAL=/)
        assert.equal(await readFile(app.dataFile, 'utf8'), initialState, 'installer cannot change the empty Control state prepared by startup')
        assert.deepEqual(JSON.parse(initialState).users, [])
        assert.deepEqual(JSON.parse(initialState).nodes, [])
      })
    } finally { await trace.collect() }
    await controlFlow(flow, () => app).request('/api/admin/bootstrap', {}, { status: 200, event: 'control.identity.read', attributes: { initialized: false, users: 0 } }, async (assert: Assertions, response) => {
      assert.deepEqual(await response.json(), { initialized: false })
    })
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
