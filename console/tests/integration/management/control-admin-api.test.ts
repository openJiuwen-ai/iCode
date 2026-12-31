// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessRuntimeIdentity } from '../../../../engineering/tests/support/release/business-runtime-identity.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { assertTraceOperation } from '../../../../engineering/testing/trace.js'
import { randomUUID } from 'node:crypto'
import { HttpResponseError, requestJson } from '../../../../framework/shared/http/http.js'
import { promotedCatalog } from '../../../../operations/tests/support/applications/deployment/promoted-catalog.js'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamsServer, type TeamsServer } from '../../../src/server.js'
import { createControlSecurityAuditLog } from '../../../src/security/audit-log.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'
import { flowTest, caseTest, checkpoint, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { CliRegistry } from '../../../../framework/client/cli/src/registry.js'
import { registerControlCommands } from '../../../src/cli/commands.js'
import { humanOutput } from '../../../src/cli/index.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createOperationBatchService } from '../../../../operations/applications/src/admin/operation-batches.js'
import { createAdminDeploymentService } from '../../../../operations/applications/deployment/src/admin/deployments.js'
import { createDeviceLifecycleRoutes } from '../../../../operations/devices/src/routes/lifecycle.js'
import { createDeploymentRoutes } from '../../../../operations/applications/deployment/src/routes/deployments.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { createProductRelease } from '../../../../engineering/release/src/product-release.js'
import { fixtureRelease } from '../../../../engineering/tests/support/release/main-candidate.js'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'

caseTest('admin deployment queries capture current history only within the existing Store queue', {
  category: 'unit', reason: 'Verifies that the admin query seam owns one queue entry and needs no HTTP state access.',
}, async () => {
  let held = false
  let entries = 0
  const state = {
    get current() { checkpoint.equal(held, true, 'query reads must remain in the queue'); return { nodes: [], deployments: [], deploymentPreviews: [] } },
    async readStore<T>(work: () => Promise<T>): Promise<T> {
      checkpoint.equal(held, false, 'queries must not enter the same queue twice')
      held = true; entries++
      try { return await work() } finally { held = false }
    },
  }
  const service = createAdminDeploymentService({ state, deployments: {} as never, managementGroups: async () => { throw new Error('queries must not read business directory') } })
  checkpoint.equal((await service.overview({ page: 1, query: '', outcome: '' })).history.total, 0)
  await checkpoint.rejects(service.detail('missing', { page: 1, status: '', query: '' }), /deployment not found/)
  await checkpoint.rejects(service.warningDevices('missing', 'warning', 1), /deployment not found/)
  checkpoint.equal(entries, 3)
})

const json = (body: unknown, bearer?: string): RequestInit => ({
  method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body),
})

caseTest('Control CLI keeps named contexts isolated and exposes stable human and JSON-ready values', { category: 'unit', reason: 'Validates the local CLI contract without exercising a business workflow.' }, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-cli-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const config = join(root, 'control.json')
  const registry = new CliRegistry()
  await registerControlCommands(registry, config)
  checkpoint.equal((await registry.run(['contexts', 'set', 'test', '--server', 'http://127.0.0.1:4000', '--environment', 'test'], 'icode-teams-control')).exitCode, 0)
  checkpoint.equal((await registry.run(['contexts', 'set', 'prod', '--server', 'https://control.example.com', '--environment', 'prod'], 'icode-teams-control')).exitCode, 0)
  checkpoint.deepEqual((await registry.run(['contexts', 'use', 'prod'], 'icode-teams-control')).value, { current: 'prod' })
  const listed = (await registry.run(['contexts', 'list', '--json'], 'icode-teams-control')).value as { contexts: Array<{ name: string; current: boolean }> }
  checkpoint.equal(listed.contexts.find(item => item.name === 'prod')?.current, true)
  checkpoint.match(humanOutput([{ id: 'one' }, { id: 'two' }]), /\{"id":"one"\}\n\{"id":"two"\}/)
  await checkpoint.rejects(registry.run(['contexts', 'set', 'bad', '--server', 'http://control.example.com', '--environment', 'test'], 'icode-teams-control'), /HTTPS/)
  await checkpoint.rejects(registry.run(['deployments', 'preview', '--context', 'prod', '--scope', 'server', '--targets', 'control-host@1.0.0', '--auto-confirm-core'], 'icode-teams-control'), /only in the test environment/)
})

function registerCleanup(t: { after(cleanup: () => Promise<void> | void): void }) {
  const cleanups: Array<() => Promise<unknown> | unknown> = []
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'control admin api cleanup failed')
  })
  return (cleanup: () => Promise<unknown> | unknown) => { cleanups.push(cleanup) }
}

caseTest('Control product previews pass the real HTTP selection contract with exact server members and installed client membership', {
  category: 'harness', reason: 'Runs the production CLI and deployment HTTP routes together so invalid server selection flags cannot be hidden by a permissive transport stub; no deployment is started.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-product-preview-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const products = {
    server: createProductRelease('server', '1.1.37', [
      fixtureRelease('control-host', '2.1.78', [], { hostApi: 'server-host-v1', type: 'platform' }),
      fixtureRelease('business-host', '2.1.49', [], { hostApi: 'server-host-v1', type: 'platform' }),
      fixtureRelease('data-access-server', '0.3.20'),
    ], '2026-11-28T00:00:00Z'),
    client: createProductRelease('client', '1.1.34', clientPlatformIds.map(id => fixtureRelease(id, '1.0.0', [], { hostApi: 'component-v1', type: 'platform' })), '2026-11-28T00:00:00Z'),
  }
  const serverSelections: unknown[] = [], clientSelections: unknown[] = []
  const routes = createDeploymentRoutes({
    deployments: { async preview(selection: unknown) {
      serverSelections.push(selection)
      return { id: 'a'.repeat(64), selection }
    } } as never,
    clientUpdates: { async preview(selection: unknown) {
      clientSelections.push(selection)
      return { id: 'b'.repeat(64), selection }
    } } as never,
    withStore: async work => work(), sessionForAdmin: () => ({ userId: 'admin', type: 'session' }),
  })
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url!, 'http://control.local')
      if (request.method === 'GET' && url.pathname === '/api/releases/products') {
        const role = url.searchParams.get('role') as keyof typeof products
        const product = products[role]
        checkpoint.ok(product, 'the CLI must explicitly select the product role')
        checkpoint.equal(url.searchParams.get('version'), product.version, 'the CLI must request the exact declared application version')
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ products: [product] }))
        return
      }
      await routes(request, response, url)
      if (!response.writableEnded) response.writeHead(404).end()
    } catch (error) {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  addCleanup(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); checkpoint.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}/`, config = join(root, 'control.json')
  await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: origin, environment: 'test' } } }))
  const cli = new CliRegistry(); await registerControlCommands(cli, config)
  const requestKey = 'a'.repeat(64), requestExpiresAt = new Date(Date.now() + 60_000).toISOString()
  const identity = ['--request-key', requestKey, '--request-expires-at', requestExpiresAt]
  const serverResult = await cli.run(['deployments', 'product-server-preview', '--version', '1.1.37', ...identity], 'icode-teams-control')
  const serverSelection = { scope: 'server', nodeIds: [], targets: [
    { componentId: 'business-host', version: '2.1.49' },
    { componentId: 'control-host', version: '2.1.78' },
    { componentId: 'data-access-server', version: '0.3.20' },
  ], requestKey, requestExpiresAt }
  checkpoint.equal(serverResult.exitCode, 0)
  checkpoint.deepEqual(serverResult.value, { id: 'a'.repeat(64), selection: serverSelection })
  checkpoint.deepEqual(serverSelections, [serverSelection])
  await checkpoint.rejects(requestJson(new URL('/api/deployments/preview', origin).href, json({ ...serverSelection, installedOnly: true })), error => error instanceof HttpResponseError && error.responseStatus === 400)
  checkpoint.equal(serverSelections.length, 1, 'removed installedOnly field must still be rejected before application dispatch')
  const clientResult = await cli.run(['deployments', 'product-client-preview', '--version', '1.1.34', '--clients', 'n1,n2', ...identity], 'icode-teams-control')
  const clientSelection = { nodeIds: ['n1', 'n2'], targets: products.client.members.map(({ componentId, version }) => ({ componentId, version })),
    productReleaseId: products.client.id, requestKey, requestExpiresAt }
  checkpoint.equal(clientResult.exitCode, 0)
  checkpoint.deepEqual(clientResult.value, { id: 'b'.repeat(64), selection: clientSelection })
  checkpoint.deepEqual(clientSelections, [clientSelection])
})

caseTest('Control CLI keeps passwords out of argv and reports partial and timeout exits with JSON stdout', { category: 'unit', reason: 'Exercises the CLI process, HTTP adapter and exit contract against a bounded fake transport.' }, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'icode-control-cli-process-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const calls: Array<{ path: string; authorization?: string; body: string }> = []
  let deferred = false
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks).toString()
    calls.push({ path: request.url!, authorization: request.headers.authorization, body })
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/auth/login') return response.end(JSON.stringify({ userId: 'admin', accessToken: 'session-access', refreshToken: 'session-refresh', accessExpiresAt: Date.now() + 1_000, refreshExpiresAt: Date.now() + 1_000 }))
    if (request.url === '/api/operation-batches') return response.end(JSON.stringify({ accepted: [{ nodeId: 'one', operationId: 'operation' }], rejected: [{ nodeId: 'gone', reason: 'client-not-found' }] }))
    if (request.url?.endsWith('/status')) return response.end(JSON.stringify(deferred
      ? { preview: { id: 'offline-plan' }, execution: { requestId: 'offline-plan', plan: { id: 'frozen-plan', hosts: [{ nodeId: 'server', role: 'server' }, { nodeId: 'offline-client', role: 'client' }] }, hosts: [{ nodeId: 'server', phase: 'completed' }, { nodeId: 'offline-client', phase: 'preparing' }] } }
      : { preview: null, execution: null }))
    if (request.url === '/api/nodes') return response.end(JSON.stringify([{ id: 'offline-client', health: 'offline' }]))
    if (request.url === '/api/server-overview?view=current') return response.end(JSON.stringify({ deploymentCapabilities: { latestTargets: true } }))
    if (request.url === '/api/config-desired/server/requirement-intake-server' && request.method === 'PUT') return response.end(JSON.stringify({ desired: { componentId: 'requirement-intake-server', revision: 1 }, report: JSON.parse(body).values.fail ? { error: 'injected sensitive detail' } : { appliedRevision: 1 } }))
    if (request.url === '/api/config-desired/server/data-access-server/disable') return response.end(JSON.stringify({ disabled: true }))
    if (request.url === '/api/deployments/preview') return response.end(JSON.stringify({ id: 'preview' }))
    if (request.url === `/api/deployments/${'a'.repeat(64)}/start`) return response.end(JSON.stringify({ id: 'started' }))
    if (request.url?.endsWith('/reconcile-error')) return response.end(body)
    if (request.url === '/api/deployments/reconcile-legacy-client') return response.end(body)
    response.writeHead(404).end(JSON.stringify({ error: 'not found' }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  addCleanup(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  checkpoint.ok(address && typeof address === 'object')
  const config = join(root, 'control.json')
  await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: `http://127.0.0.1:${address.port}/`, environment: 'test' } } }))
  const execute = promisify(execFile)
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => execute(process.execPath, ['--import', 'tsx', 'console/src/cli/index.ts', ...args], {
    cwd: join(import.meta.dirname, '../../../..'), env: { ...process.env, ICODE_TEAMS_CONTROL_CONFIG: config, ...env },
  })
  await run(['auth', 'login', '--username', 'admin', '--json'], { ICODE_TEAMS_CONTROL_PASSWORD: 'password-from-env' })
  checkpoint.deepEqual(JSON.parse(calls[0].body), { username: 'admin', password: 'password-from-env' })
  checkpoint.equal(calls[0].path.includes('password-from-env'), false)
  await checkpoint.rejects(run(['operations', 'run', '--kind', 'diagnose', '--clients', 'one,gone', '--request-id', 'stable-request', '--json'], { ICODE_TEAMS_CONTROL_TOKEN: 'automation-secret' }), error => {
    const value = error as { code: number; stdout: string; stderr: string }
    checkpoint.equal(value.code, 3)
    checkpoint.equal(JSON.parse(value.stdout).rejected[0].nodeId, 'gone')
    checkpoint.equal(value.stderr.includes('automation-secret'), false)
    return true
  })
  checkpoint.equal(calls[1].authorization, 'Bearer automation-secret')
  await run(['deployments', 'preview', '--scope', 'server', '--targets', 'control-host@1.0.0-test.1', '--auto-confirm-core', '--json'])
  checkpoint.deepEqual(JSON.parse(calls[2].body), { nodeIds: [], scope: 'server', targets: [{ componentId: 'control-host', version: '1.0.0-test.1' }], autoConfirmCore: true })
  await run(['deployments', 'preview', '--scope', 'server', '--all-latest', '--components', 'requirement-intake-server,data-access-server', '--json'])
  checkpoint.deepEqual(JSON.parse(calls.at(-1)!.body).latestTargets, ['requirement-intake-server', 'data-access-server'])
  const runtimeFile = join(root, 'domain.json')
  await writeFile(runtimeFile, JSON.stringify({ 'features.refinement': false }), { mode: 0o600 })
  const configured = await run(['config', 'apply', '--component', 'requirement-intake-server', '--file', runtimeFile, '--json'])
  checkpoint.equal(JSON.parse(configured.stdout).applied, true)
  await writeFile(runtimeFile, JSON.stringify({ fail: true }))
  await checkpoint.rejects(run(['config', 'apply', '--component', 'requirement-intake-server', '--file', runtimeFile, '--json']), error => {
    checkpoint.doesNotMatch(String((error as { stdout: string; stderr: string }).stdout) + String((error as { stderr: string }).stderr), /injected sensitive detail/)
    return true
  })
  await run(['components', 'disable', '--component', 'data-access-server', '--json'])
  await run(['deployments', 'start', '--id', 'a'.repeat(64), '--json'])
  checkpoint.deepEqual(JSON.parse(calls.at(-1)!.body), { policy: 'independent' })
  await checkpoint.rejects(run(['deployments', 'start', '--id', 'a'.repeat(64), '--policy', 'coordinated', '--json']), /independent or manual/)
  await checkpoint.rejects(run(['deployments', 'start', '--id', 'a'.repeat(64), '--policy', 'implicit-legacy', '--json']), /independent or manual/)
  const reconciled = await run(['deployments', 'reconcile-error', '--id', 'a'.repeat(64), '--target', 'server', '--preparation-id', 'b'.repeat(64),
    '--reason', 'verified receipt and healthy current versions', '--json'])
  checkpoint.deepEqual(JSON.parse(reconciled.stdout), { targetNodeId: 'server', preparationId: 'b'.repeat(64), reason: 'verified receipt and healthy current versions' })
  const legacyReconciled = await run(['deployments', 'reconcile-legacy-client', '--client', 'node-1', '--reason', 'client migrated to protocol 1', '--json'])
  checkpoint.deepEqual(JSON.parse(legacyReconciled.stdout), { nodeId: 'node-1', reason: 'client migrated to protocol 1' })
  await checkpoint.rejects(run(['deployments', 'wait', '--id', 'missing', '--timeout', '0', '--json']), error => {
    const value = error as { code: number; stdout: string }
    checkpoint.equal(value.code, 4)
    checkpoint.equal(JSON.parse(value.stdout).timeout, true)
    return true
  })
  deferred = true
  const waiting = await run(['deployments', 'wait', '--id', 'offline-plan', '--timeout', '0', '--json'])
  checkpoint.deepEqual(JSON.parse(waiting.stdout).deferredNodeIds, ['offline-client'])
  checkpoint.equal(JSON.parse(waiting.stdout).outcome, 'deferred-offline')
})

caseTest('Control application services resolve groups on the server and propagate directory failures', { category: 'unit', reason: 'Exercises target-resolution policy in the shared application layer without HTTP adapters.' }, async () => {
  const active = { id: 'active', accountUserId: 'member', lifecycle: 'active', components: [] }
  const revoked = { id: 'revoked', accountUserId: 'member', lifecycle: 'revoked', components: [] }
  const current = { nodes: [active, revoked], operations: [], operationBatches: [] }
  const groups = { revision: 1, groups: [{ id: 'group', ownerUserId: 'member', name: 'Team', createdAt: new Date().toISOString() }],
    members: [{ groupId: 'group', userId: 'member', role: 'member' as const, createdAt: new Date().toISOString() }] }
  const state = { current, readStore: async <T>(work: () => Promise<T>) => work(), withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const batches = createOperationBatchService({ state: state as never, save: state.save as never, managementGroups: async () => groups,
    requestTelemetry: { observe: { event() {} } } as never })
  const batch = await batches.create({ requestId: 'group-operation', selection: { groupId: 'group' }, kind: 'diagnose' }, { userId: 'admin', type: 'session' })
  checkpoint.deepEqual(batch.accepted.map(item => item.nodeId), ['active'])
  checkpoint.deepEqual(batch.rejected, [{ nodeId: 'revoked', reason: 'client-revoked' }])

  let resolved: unknown
  const deploymentController = { preview: async (selection: unknown, _user: string, _actor: unknown, resolution: unknown) => {
    resolved = { selection, resolution }
    return { id: 'plan', rejectedTargets: [] }
  }, snapshot: () => ({ previews: [], executions: [] }), start: async () => ({}), withdraw: async () => ({}), wake: async () => {} }
  const deployments = createAdminDeploymentService({ deployments: deploymentController as never, state: state as never, managementGroups: async () => groups })
  await deployments.preview({ groupId: 'group', targets: [], scope: 'client' }, { userId: 'admin', type: 'session' })
  checkpoint.deepEqual(resolved, { selection: { targets: [], scope: 'client', nodeIds: ['active'] }, resolution: {
    requestedSelection: { groupId: 'group' }, rejectedTargets: [{ nodeId: 'revoked', reason: 'client-revoked' }],
  } })

  const unavailable = createOperationBatchService({ state: state as never, save: state.save as never, managementGroups: async () => { throw new Error('directory unavailable') },
    requestTelemetry: { observe: { event() {} } } as never })
  await checkpoint.rejects(unavailable.create({ requestId: 'group-failure', selection: { groupId: 'group' }, kind: 'diagnose' }, { userId: 'admin', type: 'session' }), /directory unavailable/)
  checkpoint.equal(current.operations.length, 1, 'directory failure cannot create another operation')
})

flowTest('production Control rejects unattended Core confirmation before creating a deployment preview', { category: 'business' }, async (flow, test) => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'icode-control-prod-confirmation-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const promoted = await promotedCatalog(root, { schemaVersion: 2, revision: '0'.repeat(64), releases: { 'client-core': { '1.0.0': { componentId: 'client-core', version: '1.0.0', hostApi: 'component-v1', type: 'platform', artifact: 'artifact.json', sha256: 'a'.repeat(64) } } }, platform: {}, bootstrap: {}, features: {}, combinations: {} }, { 'client-core': '1.0.0' })
  addCleanup(() => promoted.close())
  const app = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json'), deploymentEnvironment: 'prod', ...promoted.options })
  addCleanup(() => app.close())
  const request = controlFlow(flow, () => app)
  const session = await request.request('/api/admin/bootstrap', json({ username: 'prod-owner', password: 'correct-horse-password' }), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as Session
    assert.ok(value.accessToken)
    return value
  })
  await request.request('/api/deployments/preview', json({ nodeIds: [], targets: [], scope: 'server', autoConfirmCore: true }, session.accessToken), { status: 400 }, async (assert: Assertions, response) => {
    assert.match(String((await response.json() as { error: string }).error), /only in the test environment/)
  })
})

caseTest('Control revokes a client without changing an active deployment', { category: 'unit', reason: 'Verifies the revoke route saves the new device lifecycle while retaining the recorded upgrade state.' }, async () => {
  const node = { id: '11111111-1111-4111-8111-111111111111', lifecycle: 'active', health: 'healthy' }
  const deployments = [{ plan: { id: 'active-plan' }, hosts: [{ nodeId: node.id, phase: 'switching' }] }]
  const state = { current: { nodes: [node], deployments } }
  const originalDeployments = structuredClone(deployments)
  let saves = 0
  const route = createDeviceLifecycleRoutes({
    state: state as never,
    sessionForAdmin: () => ({ userId: 'admin', type: 'session' }),
    requestTelemetry: { observe: { event() {} } } as never,
    save: async () => {
      checkpoint.equal(node.lifecycle, 'revoked')
      checkpoint.equal(node.health, 'offline')
      saves++
    },
    nodeForCredential: () => node as never,
  })
  let status: number | undefined
  let body: unknown
  const response = {
    writeHead(code: number) { status = code },
    end(value: string) { body = JSON.parse(value) },
  }
  const revoke = route({ method: 'POST' } as never, response as never, new URL(`http://control.test/api/nodes/${node.id}/revoke`))
  checkpoint.ok(revoke)
  await revoke()
  checkpoint.equal(status, 200)
  checkpoint.deepEqual(body, { ok: true })
  checkpoint.equal(saves, 1)
  checkpoint.deepEqual(state.current.deployments, originalDeployments)
})

flowTest('administrator automation tokens drive idempotent best-effort operation batches and revoke immediately', { category: 'business' }, async (flow, test) => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'icode-control-admin-api-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  let app: TeamsServer | undefined = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  addCleanup(() => app?.close())
  const request = controlFlow(flow, () => app!)

  const session = await request.request('/api/admin/bootstrap', json({ username: 'admin-owner', password: 'correct-horse-password' }), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as Session
    assert.ok(value.accessToken)
    return value
  })
  const node = await request.request('/api/nodes/register', json({ hostname: 'batch-client', platform: process.platform }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as NodeRegistration
    assert.ok(value.nodeId)
    return value
  })
  const revoked = await request.request('/api/nodes/register', json({ hostname: 'revoked-client', platform: process.platform }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as NodeRegistration
    assert.ok(value.nodeId)
    return value
  })
  await request.request(`/api/nodes/${revoked.nodeId}/revoke`, json({}, session.accessToken), { status: 200 }, async (assert: Assertions, response) => {
    assert.deepEqual(await response.json(), { ok: true })
  })
  const token = await request.request('/api/automation-tokens', json({ name: 'ci-test' }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as { id: string; token: string; tokenHash?: string }
    assert.ok(value.token)
    assert.equal(value.tokenHash, undefined)
    return value
  })
  const linked = await request.request('/api/automation-tokens', json({ name: 'account-linked' }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as { token: string }
    assert.ok(value.token)
    return value
  })
  const body = { requestId: 'ci-operation-1', selection: { nodeIds: [node.nodeId, node.nodeId, revoked.nodeId, 'missing-client'] }, kind: 'diagnose' }
  const batch = await request.request('/api/operation-batches', json(body, token.token), { status: 201 }, async (assert: Assertions, response) => {
    const value = await response.json() as { accepted: unknown[]; rejected: Array<{ nodeId: string; reason: string }>; actor: { type: string; credentialId: string } }
    assert.equal(value.accepted.length, 1)
    assert.deepEqual(value.rejected, [{ nodeId: revoked.nodeId, reason: 'client-revoked' }, { nodeId: 'missing-client', reason: 'client-not-found' }])
    assert.equal(value.actor.type, 'automation-token')
    assert.equal(value.actor.credentialId, token.id)
    return value
  })
  await request.request('/api/operation-batches', json(body, token.token), { status: 201 }, async (assert: Assertions, response) => {
    assert.deepEqual(await response.json(), batch)
  })
  await request.request('/api/operation-batches', json({ ...body, kind: 'refresh-state' }, token.token), { status: 409 }, async (assert: Assertions, response) => {
    assert.match(String((await response.json() as { error: string }).error), /conflicts/)
  })
  await request.request('/api/operation-batches', json({ requestId: 'ci-empty', selection: { nodeIds: [revoked.nodeId, 'missing-client'] }, kind: 'diagnose' }, token.token), { status: 409 }, async (assert: Assertions, response) => {
    assert.match(String((await response.json() as { error: string }).error), /no eligible clients/)
  })
  await request.request(`/api/automation-tokens/${token.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
    const value = await response.json() as { revokedAt?: string; token?: string; tokenHash?: string }
    assert.ok(value.revokedAt)
    assert.equal(value.token, undefined)
    assert.equal(value.tokenHash, undefined)
  })
  await request.request('/api/operation-batches', json({ ...body, requestId: 'ci-operation-2' }, token.token), { status: 401 }, async (assert: Assertions, response) => {
    assert.match(String((await response.json() as { error: string }).error), /unauthorized/)
  })
  await request.request('/api/operations', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
    const operations = await response.json() as unknown[]
    assert.equal(operations.length, 1, 'idempotent replay must not create another operation')
    const persisted = await readFile(join(root, 'control.json'), 'utf8')
    assert.equal(persisted.includes(token.token) || persisted.includes(linked.token), false, 'plaintext automation tokens cannot be persisted')
  })
  await app.close(); app = undefined
  const persisted = await readFile(join(root, 'control.json'), 'utf8')
  const snapshot = JSON.parse(persisted)
  snapshot.users[0].role = 'user'
  await writeFile(join(root, 'control.json'), JSON.stringify(snapshot))
  app = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  const restarted = controlFlow(flow, () => app!)
  await restarted.request('/api/operations', { headers: { authorization: `Bearer ${linked.token}` } }, { status: 401 }, async (assert: Assertions, response) => {
    assert.match(String((await response.json() as { error: string }).error), /unauthorized/)
  })
})

caseTest('Control CLI polls only the named status and fetches its full record once at completion', {
  category: 'unit', reason: 'Runs the formal command adapter against a bounded transport and asserts query frequency and exact completion output.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-cli-wait-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const id = 'a'.repeat(64), paths: string[] = []
  let polls = 0
  const full = { requestId: id, plan: { id, hosts: [{ nodeId: 'server', role: 'server', components: ['full frozen plan'] }] }, hosts: [{ nodeId: 'server', phase: 'completed', receipt: { confirmed: true } }], serverOperations: ['committed evidence'] }
  const server = createServer((request, response) => {
    paths.push(request.url!); checkpoint.equal(request.headers.authorization, 'Bearer local-test-session'); response.setHeader('content-type', 'application/json')
    if (request.url === `/api/deployments/${id}/status`) {
      polls++
      return response.end(JSON.stringify({ preview: { id }, execution: { requestId: id, plan: { id, hosts: [{ nodeId: 'server', role: 'server' }] }, hosts: [{ nodeId: 'server', phase: polls === 1 ? 'switching' : 'completed' }] } }))
    }
    if (request.url === `/api/deployments/${id}/record`) return response.end(JSON.stringify({ preview: { id }, execution: full }))
    response.writeHead(404).end(JSON.stringify({ error: 'unexpected query' }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  addCleanup(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); checkpoint.ok(address && typeof address === 'object')
  const config = join(root, 'cli.json')
  await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: `http://127.0.0.1:${address.port}/`, environment: 'test',
    accessToken: 'local-test-session', refreshToken: 'local-refresh' } } }))
  const registry = new CliRegistry(); await registerControlCommands(registry, config)
  const result = await registry.run(['deployments', 'wait', '--id', id, '--timeout', '3'], 'icode-teams-control')
  checkpoint.equal(result.exitCode, 0); checkpoint.deepEqual(result.value, full)
  checkpoint.deepEqual(paths, [`/api/deployments/${id}/status`, `/api/deployments/${id}/status`, `/api/deployments/${id}/record`])
})

caseTest('deployment wait observes the same request through a gateway switch and retains safe HTTP evidence without repeating writes', {
  category: 'harness', reason: 'Reproduces the real nginx HTML response with an actual HTTP server and the production CLI; both status and terminal-record reads can be temporarily unavailable.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-switch-wait-')), id = 'b'.repeat(64), calls: string[] = []
  addCleanup(() => rm(root, { recursive: true, force: true }))
  let statusReads = 0, recordReads = 0
  const full = { requestId: id, plan: { id, hosts: [{ nodeId: 'server', role: 'server' }] }, hosts: [{ nodeId: 'server', phase: 'completed' }] }
  const server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`)
    if (request.url?.endsWith('/status') && ++statusReads === 1 || request.url?.endsWith('/record') && ++recordReads === 1) {
      response.writeHead(502, { 'content-type': 'text/html; charset=utf-8' }).end('<html>private proxy diagnostics</html>'); return
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(request.url?.endsWith('/status') ? { preview: { id }, execution: full } : { preview: { id }, execution: full }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening'); addCleanup(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); checkpoint.ok(address && typeof address === 'object')
  const config = join(root, 'cli.json'); await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: `http://127.0.0.1:${address.port}/`, environment: 'test' } } }))
  const cli = new CliRegistry(); await registerControlCommands(cli, config)
  const result = await cli.run(['deployments', 'wait', '--id', id, '--timeout', '5'], 'icode-teams-control')
  checkpoint.equal(result.exitCode, 0)
  const value = result.value as typeof full & { waitObservation: { transientErrors: number; responseStatus: number; contentType: string; observedAt: string } }
  checkpoint.equal(value.hosts[0]!.phase, 'completed'); checkpoint.equal(value.waitObservation.transientErrors, 2)
  checkpoint.equal(value.waitObservation.responseStatus, 502); checkpoint.equal(value.waitObservation.contentType, 'text/html; charset=utf-8')
  checkpoint.ok(Number.isFinite(Date.parse(value.waitObservation.observedAt)))
  checkpoint.equal(JSON.stringify(value).includes('private proxy diagnostics'), false)
  checkpoint.ok(calls.every(call => call === `GET /api/deployments/${id}/status` || call === `GET /api/deployments/${id}/record`))
})

caseTest('HTTP errors preserve status and format while deployment waits reject authorization and malformed responses without retry', {
  category: 'harness', reason: 'Uses real HTTP responses to distinguish a switch window from malformed JSON, authentication, permissions and invalid successful status; private bodies stay out of gateway evidence.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-invalid-wait-')); addCleanup(() => rm(root, { recursive: true, force: true }))
  let mode = 'html', calls = 0
  const server = createServer((_request, response) => {
    calls++
    if (mode === 'slow') return
    const status = mode === 'auth' ? 401 : mode === 'forbidden' ? 403 : mode === 'server-error' ? 500 : mode === 'html' || mode === 'bad-error' ? 502 : 200
    response.writeHead(status, { 'content-type': mode === 'html' ? 'text/html' : 'application/json' })
    response.end(mode === 'html' ? '<html>private gateway body</html>' : mode.startsWith('bad-') ? '{broken JSON' : mode === 'invalid-status' ? '{}' : JSON.stringify({ error: mode }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening'); addCleanup(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); checkpoint.ok(address && typeof address === 'object'); const origin = `http://127.0.0.1:${address.port}/`
  await checkpoint.rejects(requestJson(origin), error => error instanceof HttpResponseError && error.responseStatus === 502 && error.responseContentType === 'text/html' && error.responseBodyKind === 'non-json' && error.body === undefined)
  const config = join(root, 'cli.json'); await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: origin, environment: 'test' } } }))
  const cli = new CliRegistry(); await registerControlCommands(cli, config)
  for (mode of ['auth', 'forbidden', 'server-error', 'bad-success', 'bad-error', 'invalid-status']) {
    calls = 0
    await checkpoint.rejects(cli.run(['deployments', 'wait', '--id', 'fixed-request', '--timeout', '3'], 'icode-teams-control'))
    checkpoint.equal(calls, 1, `invalid or unauthorized response must not be retried: ${mode}`)
  }
  mode = 'html'; calls = 0; const started = Date.now()
  const timed = await cli.run(['deployments', 'wait', '--id', 'fixed-request', '--timeout', '1'], 'icode-teams-control')
  checkpoint.equal(timed.exitCode, 4); checkpoint.equal((timed.value as { timeout: boolean }).timeout, true)
  checkpoint.ok(Date.now() - started < 2_200, 'gateway observations cannot extend the original deadline')
  checkpoint.ok(calls <= 2, 'no fresh observation starts after the deadline')
  mode = 'slow'; calls = 0
  const slow = await cli.run(['deployments', 'wait', '--id', 'fixed-request', '--timeout', '1'], 'icode-teams-control')
  checkpoint.equal(slow.exitCode, 4); checkpoint.equal(calls, 1, 'a read that never responds remains within the original budget')
})

caseTest('delivery waiting reports real per-device acknowledgement separately from failed upgrades and offline pending targets', {
  category: 'harness', reason: 'Exercises the actual CLI over HTTP with mixed target results; repeats only reads under the same frozen request and does not confuse server acceptance, delivery and completion.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-client-delivery-')), id = 'c'.repeat(64), calls: string[] = []
  addCleanup(() => rm(root, { recursive: true, force: true }))
  let reads = 0, acknowledge = true
  const receivedAt = new Date().toISOString()
  const server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`); response.setHeader('content-type', 'application/json')
    if (request.url === '/api/nodes') return response.end(JSON.stringify([{ id: 'online', health: 'healthy' }, { id: 'offline', health: 'offline' }, { id: 'failed', health: 'critical' }]))
    if (request.url === `/api/deployments/${id}/status`) {
      reads++
      return response.end(JSON.stringify({ preview: { id }, execution: { requestId: id, plan: { id, hosts: [
        { nodeId: 'server', role: 'server' }, ...['online', 'offline', 'failed'].map(nodeId => ({ nodeId, role: 'client', deliveryRequired: true }))] },
      hosts: [{ nodeId: 'server', phase: 'completed' }, { nodeId: 'online', phase: 'preparing', ...(acknowledge && reads > 1 ? { receivedAt } : {}) },
        { nodeId: 'offline', phase: 'preparing' }, { nodeId: 'failed', phase: 'failed', receivedAt, error: 'download failed' }] } }))
    }
    response.writeHead(404).end(JSON.stringify({ error: 'unexpected read' }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening'); addCleanup(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); checkpoint.ok(address && typeof address === 'object')
  const config = join(root, 'cli.json'); await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: `http://127.0.0.1:${address.port}/`, environment: 'test' } } }))
  const cli = new CliRegistry(); await registerControlCommands(cli, config)
  const args = ['deployments', 'wait', '--id', id, '--until', 'received', '--timeout', '3']
  const first = await cli.run(args, 'icode-teams-control'), repeat = await cli.run(args, 'icode-teams-control')
  checkpoint.equal(first.exitCode, 0); checkpoint.deepEqual(first.value, repeat.value)
  const result = first.value as { deploymentId: string; outcome: string; delivery: Array<{ nodeId: string; outcome: string; phase: string; receivedAt?: string }> }
  checkpoint.equal(result.deploymentId, id); checkpoint.equal(result.outcome, 'deferred-offline')
  checkpoint.deepEqual(result.delivery.map(item => [item.nodeId, item.outcome, item.phase]), [['online', 'received', 'preparing'], ['offline', 'pending-offline', 'preparing'], ['failed', 'received', 'failed']])
  checkpoint.equal(result.delivery[1]!.receivedAt, undefined)
  acknowledge = false
  const timed = await cli.run([...args.slice(0, -1), '1'], 'icode-teams-control')
  checkpoint.equal(timed.exitCode, 4, 'a later upgrade failure on an acknowledged peer does not become a delivery failure for the pending online device')
  checkpoint.ok(calls.every(call => call === `GET /api/deployments/${id}/status` || call === 'GET /api/nodes'))
})

caseTest('MAIN publication queries preserve explicit candidate admission and allow archived manifests', {
  category: 'trace-contract', reason: 'Exercises production Control assembly, authenticated publication queries and client installation rejection with an isolated trusted registry; no real deployment is executed.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-main-publication-'))
  const controlSha = 'a'.repeat(64), businessSha = 'b'.repeat(64)
  const previous = { version: process.env.ICODE_COMPONENT_VERSION, sha256: process.env.ICODE_COMPONENT_SHA256 }
  const promoted = await promotedCatalog(root, { schemaVersion: 2, revision: '0'.repeat(64), releases: {
    'control-host': { '1.0.0': { componentId: 'control-host', version: '1.0.0', hostApi: 'server-host-v1', type: 'platform', artifact: 'control.json', sha256: controlSha } },
    'business-host': { '1.0.0': { componentId: 'business-host', version: '1.0.0', hostApi: 'server-host-v1', type: 'platform', artifact: 'business.json', sha256: businessSha } },
    'client-core': { '1.0.0': { componentId: 'client-core', version: '1.0.0', hostApi: 'component-v1', type: 'platform', artifact: 'core.json', sha256: 'c'.repeat(64) } },
  }, platform: {}, bootstrap: {}, features: {}, combinations: {} }, { 'control-host': '1.0.0', 'business-host': '1.0.0', 'client-core': '1.0.0' }, undefined, 'catalog')
  process.env.ICODE_COMPONENT_VERSION = '1.0.0'; process.env.ICODE_COMPONENT_SHA256 = controlSha
  try {
    for (const candidateFile of [undefined, promoted.candidateFile]) {
      const records: TelemetryRecord[] = [], results: Array<{ traceId: string; status: number }> = []
      const dataFile = join(root, candidateFile ? 'bound.json' : 'unbound.json')
      const app = await createTeamsServer({ ...promoted.options, deploymentEnvironment: 'test',
        deploymentPolicy: { purpose: 'main', ...(candidateFile ? { candidateFile } : {}) },
        dataFile, environmentPlugins: { disabled: [], config: {} },
        initialAdmin: { username: 'owner', password: 'fixture-owner-password' }, observationEnabled: true, recordTelemetry: record => records.push(record),
        artifactArchiveDir: join(root, 'archive'), artifactArchiveOrigin: 'http://127.0.0.1:45912', artifactArchiveSigningKey: 'a'.repeat(43),
        businessRuntime: { ...businessRuntimeIdentity('1.0.0', businessSha), health: async () => ({ ok: true, pg: { reachable: true } }) },
      })
      try {
        const login = await fetch(app.url + '/api/auth/login', json({ username: 'owner', password: 'fixture-owner-password' }))
        checkpoint.equal(login.status, 200)
        const { accessToken } = await login.json() as Session
        const get = async (path: string, authenticated = true) => {
          const traceId = randomUUID().replaceAll('-', '')
          const response = await fetch(app.url + path, { signal: AbortSignal.timeout(5000), headers: {
            ...(authenticated ? { authorization: `Bearer ${accessToken}` } : {}),
            traceparent: `00-${traceId}-${randomUUID().replaceAll('-', '').slice(0, 16)}-01`,
          } })
          results.push({ traceId, status: response.status })
          return { status: response.status, body: await response.json() }
        }
        for (const path of ['/api/releases/catalog', '/api/releases', '/api/platform-releases', '/api/feature-releases', '/api/release-components', '/api/server-overview']) {
          checkpoint.equal((await get(path, false)).status, 401, `publication queries still require an administrator: ${path}`)
          const result = await get(path)
          checkpoint.equal(result.status, 200, `${candidateFile ? 'unaccepted candidate' : 'no candidate'}: ${path}`)
          if (path === '/api/releases/catalog') {
            checkpoint.match(result.body.revision, /^[a-f0-9]{64}$/)
            checkpoint.ok(result.body.releases.some((item: { componentId: string }) => item.componentId === 'client-core'))
          }
          if (path === '/api/server-overview') {
            checkpoint.equal(result.body.releaseDataReady, true)
            checkpoint.deepEqual(result.body.components.slice(0, 2).map((item: { health: string }) => item.health), ['healthy', 'healthy'])
          }
        }
        for (const path of ['/api/bootstrap/install-plan.json?platform=linux-x64', '/api/bootstrap/release.json', '/api/releases/client-core/1.0.0/manifest']) {
          const result = await get(path)
          if (candidateFile) {
            checkpoint.equal(result.status, 409, `an explicit candidate still requires acceptance: ${path}`)
            checkpoint.match(result.body.error, /missing acceptance evidence/)
          } else {
            checkpoint.equal(result.status, path.includes('install-plan') ? 503 : path.includes('bootstrap') ? 404 : 200, path)
          }
        }
        await app.flushTrace()
        for (const result of results) assertTraceOperation(records, { name: 'control.http.request', componentId: 'teams-server', traceId: result.traceId, status: result.status >= 400 ? 'error' : 'ok' })
      } finally { await app.close() }
      const persisted = JSON.parse(await readFile(dataFile, 'utf8'))
      checkpoint.equal(persisted.mainAcceptances?.length ?? 0, 0)
      checkpoint.equal(persisted.deploymentPreviews?.length ?? 0, 0)
    }
  } finally {
    if (previous.version === undefined) delete process.env.ICODE_COMPONENT_VERSION; else process.env.ICODE_COMPONENT_VERSION = previous.version
    if (previous.sha256 === undefined) delete process.env.ICODE_COMPONENT_SHA256; else process.env.ICODE_COMPONENT_SHA256 = previous.sha256
    await promoted.close(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control CLI telemetry list routes windowed/status queries to /api/telemetry/query and /health exposes observationArchive', {
  category: 'unit', reason: 'Verifies backwards-compatible CLI routing for legacy vs windowed telemetry queries and live Control /health archive state.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-cli-telemetry-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(request.url?.startsWith('/api/telemetry/query') ? { records: [], limit: 50, truncated: false, observedAt: '2026-10-10T00:00:00.000Z', completeness: 'unknown' } : []))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  addCleanup(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  checkpoint.ok(address && typeof address === 'object')
  const config = join(root, 'cli.json')
  await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: `http://127.0.0.1:${address.port}/`, environment: 'test' } } }))
  const cli = new CliRegistry()
  await registerControlCommands(cli, config)

  await cli.run(['telemetry', 'list', '--node-id', 'node-1'], 'icode-teams-control')
  await cli.run(['telemetry', 'list', '--since', '2026-10-08T00:00:00Z', '--until', '2026-10-10T00:00:00Z', '--status', 'error', '--limit', '50'], 'icode-teams-control')
  checkpoint.equal(requests[0], 'GET /api/telemetry?nodeId=node-1')
  checkpoint.equal(requests[1], 'GET /api/telemetry/query?since=2026-10-08T00%3A00%3A00Z&until=2026-10-10T00%3A00%3A00Z&status=error&limit=50')

  const app = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  try {
    const health = await (await fetch(`${app.url}/health`)).json() as { ok: boolean; observationArchive?: { enabled: boolean; maxBytes: number; retentionHours: number; errorsRetentionHours: number } }
    checkpoint.equal(health.ok, true)
    checkpoint.equal(health.observationArchive?.enabled, true)
    checkpoint.equal(health.observationArchive?.maxBytes, 2 * 1024 * 1024 * 1024)
    checkpoint.equal(health.observationArchive?.retentionHours, 72)
    checkpoint.equal(health.observationArchive?.errorsRetentionHours, 168)
  } finally { await app.close() }
})

caseTest('Control /api/server-diagnostics reports unconfigured vs proxied Business Host diagnostics', {
  category: 'unit',
  reason: 'Verifies /api/server-diagnostics returns configured=false without businessRuntime and proxies /diagnostics/logging when configured.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-server-diag-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const app = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  try {
    const session = await (await fetch(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'diag-admin', password: 'correct-horse-password' }),
    })).json() as { accessToken: string }
    const res = await fetch(`${app.url}/api/server-diagnostics`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(res.status, 200)
    const body = await res.json() as { configured: boolean }
    checkpoint.equal(body.configured, false)
  } finally { await app.close() }

  const mockBiz = createServer((req, res) => {
    if (req.url === '/diagnostics/logging') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        dropped: 0, writeFailures: 0, lastError: null,
        pluginDatabase: { pools: 2, total: 6, idle: 4, waiting: 1, sessions: 2, inFlight: 1, maxConnectionsPerPool: 10, maxInFlightPerSession: 4 },
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('[]')
  }).listen(0, '127.0.0.1')
  await once(mockBiz, 'listening')
  addCleanup(() => new Promise<void>(resolve => mockBiz.close(() => resolve())))
  const bizPort = (mockBiz.address() as { port: number }).port
  const appWithBiz = await createTeamsServer({
    environmentPlugins: { disabled: [], config: {} },
    dataFile: join(root, 'control-biz.json'),
    businessUrl: `http://127.0.0.1:${bizPort}`,
    businessToken: 'biz-token',
  })
  try {
    const session = await (await fetch(`${appWithBiz.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'diag-admin2', password: 'correct-horse-password' }),
    })).json() as { accessToken: string }
    const res = await fetch(`${appWithBiz.url}/api/server-diagnostics`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(res.status, 200)
    const body = await res.json() as { configured: boolean; diagnostics?: { pluginDatabase?: { pools: number; waiting: number } } }
    checkpoint.equal(body.configured, true)
    checkpoint.equal(body.diagnostics?.pluginDatabase?.pools, 2)
    checkpoint.equal(body.diagnostics?.pluginDatabase?.waiting, 1)
  } finally { await appWithBiz.close() }
})

caseTest('Control P1 CLI diagnostics commands, runtime health, and operation-id propagation work end to end', {
  category: 'unit',
  reason: 'Verifies new Control CLI observability subcommands, /health ProcessRuntimeHealth exposure, and x-icode-operation-id propagation from Control to Business Host.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-p1-cli-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const requests: string[] = []
  const mockControl = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  }).listen(0, '127.0.0.1')
  await once(mockControl, 'listening')
  addCleanup(() => new Promise<void>(resolve => mockControl.close(() => resolve())))
  const port = (mockControl.address() as { port: number }).port
  const config = join(root, 'cli.json')
  await writeFile(config, JSON.stringify({ current: 'test', contexts: { test: { server: `http://127.0.0.1:${port}/`, environment: 'test' } } }))
  const cli = new CliRegistry()
  await registerControlCommands(cli, config)

  await cli.run(['server', 'health'], 'icode-teams-control')
  await cli.run(['server', 'diagnostics'], 'icode-teams-control')
  await cli.run(['server', 'logs', '--process', 'service', '--level', 'error', '--operation-id', 'op-42', '--limit', '20'], 'icode-teams-control')
  await cli.run(['telemetry', 'aggregate', '--node-id', 'server', '--since', '2026-10-08T00:00:00Z', '--until', '2026-10-08T01:00:00Z', '--denominator', 'spans'], 'icode-teams-control')
  await cli.run(['evidence', 'problem-report', '--since', '2026-10-08T00:00:00Z', '--until', '2026-10-08T01:00:00Z', '--node-id', 'server', '--component-id', 'control-host'], 'icode-teams-control')
  await cli.run(['evidence', 'problems', '--node-ids', 'server,n1'], 'icode-teams-control')
  await cli.run(['telemetry', 'list', '--node-ids', 'server,n1', '--limit', '10'], 'icode-teams-control')
  await cli.run(['agents', 'list'], 'icode-teams-control')

  checkpoint.deepEqual(requests, [
    'GET /health',
    'GET /api/server-diagnostics',
    'GET /api/server-logs/query?level=error&process=service&operationId=op-42&limit=20',
    'GET /api/telemetry/aggregate?nodeId=server&since=2026-10-08T00%3A00%3A00Z&until=2026-10-08T01%3A00%3A00Z&denominator=spans',
    'GET /api/evidence/problem-report?since=2026-10-08T00%3A00%3A00Z&until=2026-10-08T01%3A00%3A00Z&nodeId=server&componentId=control-host',
    'GET /api/evidence/problems?nodeIds=server%2Cn1',
    'GET /api/telemetry/query?nodeIds=server%2Cn1&limit=10',
    'GET /api/agents',
  ])

  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []
  const mockBiz = createServer((req, res) => {
    receivedHeaders.push(req.headers)
    if (req.url === '/diagnostics/logging') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        dropped: 0, writeFailures: 0, lastError: null,
        runtime: { uptimeSec: 12, rssBytes: 1000, heapUsedBytes: 500, heapTotalBytes: 800, eventLoopP99Ms: 2.4 },
        pluginDatabase: { pools: 1, total: 2, idle: 1, waiting: 0, sessions: 1, inFlight: 0, maxConnectionsPerPool: 2, maxInFlightPerSession: 16, slowQueries: 3, queryErrors: 1, slotRejections: 2, maxQueryMs: 850 },
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('[]')
  }).listen(0, '127.0.0.1')
  await once(mockBiz, 'listening')
  addCleanup(() => new Promise<void>(resolve => mockBiz.close(() => resolve())))
  const bizPort = (mockBiz.address() as { port: number }).port
  const app = await createTeamsServer({
    environmentPlugins: { disabled: [], config: {} },
    dataFile: join(root, 'control-p1.json'),
    businessUrl: `http://127.0.0.1:${bizPort}`,
    businessToken: 'biz-token',
  })
  try {
    const health = await (await fetch(`${app.url}/health`)).json() as { ok: boolean; runtime?: { uptimeSec: number; eventLoopP99Ms: number; rssBytes: number } }
    checkpoint.equal(health.ok, true)
    checkpoint.ok(typeof health.runtime?.uptimeSec === 'number' && health.runtime.uptimeSec >= 0)
    checkpoint.ok(typeof health.runtime?.eventLoopP99Ms === 'number' && health.runtime.eventLoopP99Ms >= 0)
    checkpoint.ok(typeof health.runtime?.rssBytes === 'number' && health.runtime.rssBytes > 0)

    const session = await (await fetch(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'p1-admin', password: 'correct-horse-password' }),
    })).json() as { accessToken: string }
    const diagRes = await fetch(`${app.url}/api/server-diagnostics`, {
      headers: { authorization: `Bearer ${session.accessToken}`, 'x-icode-operation-id': 'op-p1-propagate-1' },
    })
    checkpoint.equal(diagRes.status, 200)
    const diag = await diagRes.json() as { configured: boolean; diagnostics?: { runtime?: { uptimeSec: number }; pluginDatabase?: { slowQueries?: number; slotRejections?: number } } }
    checkpoint.equal(diag.configured, true)
    checkpoint.equal(diag.diagnostics?.runtime?.uptimeSec, 12)
    checkpoint.equal(diag.diagnostics?.pluginDatabase?.slowQueries, 3)
    checkpoint.equal(diag.diagnostics?.pluginDatabase?.slotRejections, 2)
    checkpoint.ok(receivedHeaders.some(hdrs => hdrs['x-icode-operation-id'] === 'op-p1-propagate-1'),
      'Control must propagate incoming x-icode-operation-id across RemoteBusinessHost requests')
  } finally { await app.close() }
})

caseTest('scoped automation tokens enforce permissions/environments/groups/expiry and bounded segmented security audit logs cover mutations and exports', {
  category: 'unit',
  reason: 'Verifies R08 fail-closed automation token scoping (including startup validation and single-node write routes) and R31/R32 bounded segmented security audit logging.',
}, async test => {
  const addCleanup = registerCleanup(test)
  const root = await mkdtemp(join(tmpdir(), 'control-scoped-audit-'))
  addCleanup(() => rm(root, { recursive: true, force: true }))
  const dataFile = join(root, 'control.json')
  let app: TeamsServer | undefined = await createTeamsServer({
    environmentPlugins: { disabled: [], config: {} },
    deploymentEnvironment: 'test',
    dataFile,
  })
  addCleanup(async () => { if (app) await app.close() })

  const session = await (await fetch(`${app.url}/api/admin/bootstrap`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'sec-admin', password: 'correct-horse-password' }),
  })).json() as { accessToken: string }

  const authHeaders = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })

  checkpoint.equal((await fetch(`${app.url}/api/automation-tokens`, {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ name: 'bad-empty-perms', scope: { permissions: [] } }),
  })).status, 400)
  checkpoint.equal((await fetch(`${app.url}/api/automation-tokens`, {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ name: 'bad-expired', expiresAt: '2020-01-01T00:00:00Z' }),
  })).status, 400)

  const prodOnlyRes = await fetch(`${app.url}/api/automation-tokens`, {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ name: 'prod-only', scope: { permissions: ['fleet:read'], environments: ['prod'] } }),
  })
  checkpoint.equal(prodOnlyRes.status, 201)
  const prodOnly = await prodOnlyRes.json() as { id: string; token: string }
  checkpoint.equal((await fetch(`${app.url}/api/nodes`, { headers: { authorization: `Bearer ${prodOnly.token}` } })).status, 403)

  const opsScopedRes = await fetch(`${app.url}/api/automation-tokens`, {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({
      name: 'ops-group-a',
      scope: { permissions: ['operations:write'], environments: ['test'], groupIds: ['group-a'] },
      expiresAt: '2099-01-01T00:00:00Z',
    }),
  })
  checkpoint.equal(opsScopedRes.status, 201)
  const opsScoped = await opsScopedRes.json() as { id: string; token: string }

  checkpoint.equal((await fetch(`${app.url}/api/admin/users`, {
    method: 'POST', headers: authHeaders(opsScoped.token),
    body: JSON.stringify({ username: 'escalated', password: 'password-123' }),
  })).status, 403)
  const windowQuery = 'since=2026-01-01T00:00:00Z&until=2026-01-02T00:00:00Z'
  checkpoint.equal((await fetch(`${app.url}/api/telemetry/export?${windowQuery}`, { headers: { authorization: `Bearer ${opsScoped.token}` } })).status, 403)
  checkpoint.equal((await fetch(`${app.url}/api/server-logs/export?format=json`, { headers: { authorization: `Bearer ${opsScoped.token}` } })).status, 403)
  checkpoint.equal((await fetch(`${app.url}/api/audit/events`, { headers: { authorization: `Bearer ${opsScoped.token}` } })).status, 403)
  checkpoint.equal((await fetch(`${app.url}/api/operation-batches`, {
    method: 'POST', headers: authHeaders(opsScoped.token),
    body: JSON.stringify({ requestId: 'op-foreign-group', selection: { groupId: 'group-b' }, kind: 'diagnose' }),
  })).status, 403)
  checkpoint.equal((await fetch(`${app.url}/api/operation-batches`, {
    method: 'POST', headers: authHeaders(opsScoped.token),
    body: JSON.stringify({ requestId: 'op-raw-nodes', selection: { nodeIds: ['node-1'] }, kind: 'diagnose' }),
  })).status, 403)
  checkpoint.equal((await fetch(`${app.url}/api/operations`, {
    method: 'POST', headers: authHeaders(opsScoped.token),
    body: JSON.stringify({ nodeId: 'node-1', kind: 'diagnose' }),
  })).status, 403)
  checkpoint.equal((await fetch(`${app.url}/api/nodes/00000000-0000-0000-0000-000000000001/revoke`, {
    method: 'POST', headers: { authorization: `Bearer ${opsScoped.token}` },
  })).status, 403)
  checkpoint.equal((await fetch(`${app.url}/api/nodes/register`, {
    method: 'POST', headers: authHeaders(opsScoped.token),
    body: JSON.stringify({ hostname: 'rogue-host', platform: 'linux' }),
  })).status, 403)

  const cfgScopedRes = await fetch(`${app.url}/api/automation-tokens`, {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ name: 'cfg-group-a', scope: { permissions: ['config:write'], groupIds: ['group-a'] } }),
  })
  checkpoint.equal(cfgScopedRes.status, 201)
  const cfgScoped = await cfgScopedRes.json() as { id: string; token: string }
  checkpoint.equal((await fetch(`${app.url}/api/config-desired/client/demo`, {
    method: 'PUT', headers: authHeaders(cfgScoped.token),
    body: JSON.stringify({ values: { enabled: true } }),
  })).status, 403)

  checkpoint.equal((await fetch(`${app.url}/api/config-desired/client/demo`, {
    method: 'PUT', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ values: { enabled: true } }),
  })).status, 202)
  checkpoint.equal((await fetch(`${app.url}/api/nodes/register`, {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ hostname: 'audited-host', platform: 'linux' }),
  })).status, 201)

  const diagExportTokenRes = await fetch(`${app.url}/api/automation-tokens`, {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ name: 'diag-exporter', scope: { permissions: ['diagnostics:export', 'diagnostics:read'] } }),
  })
  checkpoint.equal(diagExportTokenRes.status, 201)
  const diagExporter = await diagExportTokenRes.json() as { id: string; token: string }
  checkpoint.equal((await fetch(`${app.url}/api/telemetry/query?limit=10`, { headers: { authorization: `Bearer ${diagExporter.token}` } })).status, 200)
  checkpoint.equal((await fetch(`${app.url}/api/server-logs/query?limit=10`, { headers: { authorization: `Bearer ${diagExporter.token}` } })).status, 200)
  checkpoint.equal((await fetch(`${app.url}/api/telemetry/export?${windowQuery}`, { headers: { authorization: `Bearer ${diagExporter.token}` } })).status, 200)
  checkpoint.equal((await fetch(`${app.url}/api/server-logs/export?format=json`, { headers: { authorization: `Bearer ${diagExporter.token}` } })).status, 200)

  const readOnlyRes = await fetch(app.url + '/api/automation-tokens', {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ name: 'diag-reader', scope: { permissions: ['diagnostics:read'] } }),
  })
  checkpoint.equal(readOnlyRes.status, 201)
  const reader = await readOnlyRes.json() as { token: string }
  const scopedRes = await fetch(app.url + '/api/automation-tokens', {
    method: 'POST', headers: authHeaders(session.accessToken),
    body: JSON.stringify({ name: 'scoped-reader', scope: { permissions: ['diagnostics:read'], groupIds: ['group-a'] } }),
  })
  checkpoint.equal(scopedRes.status, 201)
  const scoped = await scopedRes.json() as { token: string }
  checkpoint.equal((await fetch(app.url + '/api/automation-tokens/' + diagExporter.id, {
    method: 'DELETE', headers: authHeaders(session.accessToken),
  })).status, 200)
  for (const path of ['/api/telemetry/query?limit=10', '/api/server-logs/query?limit=10', '/api/telemetry/export?' + windowQuery, '/api/server-logs/export?format=json']) {
    checkpoint.equal((await fetch(app.url + path, { headers: authHeaders(scoped.token) })).status, 403)
    checkpoint.equal((await fetch(app.url + path, { headers: authHeaders(reader.token) })).status, path.includes('/export') ? 403 : 200)
    checkpoint.equal((await fetch(app.url + path, { headers: authHeaders(diagExporter.token) })).status, 401)
  }

  const auditRes = await fetch(`${app.url}/api/audit/events?limit=50`, { headers: { authorization: `Bearer ${session.accessToken}` } })
  checkpoint.equal(auditRes.status, 200)
  const auditBody = await auditRes.json() as { truncated: boolean; items: Array<{ category: string; action: string; actor: { credentialId?: string } }> }
  checkpoint.ok(auditBody.items.some(item => item.category === 'identity' && item.action === 'admin.bootstrap'))
  checkpoint.ok(auditBody.items.some(item => item.category === 'automation-token' && item.action === 'automation_token.create'))
  checkpoint.ok(auditBody.items.some(item => item.category === 'config' && item.action === 'PUT /api/config-desired/client/demo'))
  checkpoint.ok(auditBody.items.some(item => item.category === 'operation' && item.action === 'POST /api/nodes/register'))
  checkpoint.ok(auditBody.items.some(item => item.category === 'diagnostics-export' && item.action === 'telemetry.export' && item.actor.credentialId === diagExporter.id))
  checkpoint.ok(auditBody.items.some(item => item.category === 'diagnostics-export' && item.action === 'server_logs.export' && item.actor.credentialId === diagExporter.id))
  checkpoint.equal(auditBody.items.some(item => item.action.includes('query')), false)

  await app.close(); app = undefined
  const persisted = JSON.parse(await readFile(dataFile, 'utf8')) as { automationTokens: Array<{ scope?: unknown }> }
  persisted.automationTokens[0]!.scope = { permissions: [] }
  await writeFile(dataFile, JSON.stringify(persisted))
  await checkpoint.rejects(
    createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, deploymentEnvironment: 'test', dataFile }),
    /automation token scope permissions/,
  )

  const segDir = join(root, 'segmented-audit')
  const segLog = await createControlSecurityAuditLog(segDir, () => Date.parse('2026-12-14T00:00:00Z'), {
    maxSegmentBytes: 420,
    maxSegments: 2,
  })
  for (let i = 1; i <= 8; i += 1) {
    await segLog.append({
      actor: { userId: 'u1', type: 'session' },
      category: 'operation',
      action: `POST /api/op/${i}`,
      method: 'POST',
      path: `/api/op/${i}`,
      outcome: 'allowed',
    })
  }
  await segLog.close()
  const files = (await readdir(segDir)).sort()
  checkpoint.equal(files.length, 2)
  const queried = await segLog.query({ limit: 3 })
  checkpoint.equal(queried.items.length, 3)
  checkpoint.equal(queried.truncated, true)
  checkpoint.equal(queried.items[0]!.action, 'POST /api/op/8')

  await writeFile(join(segDir, files.at(-1)!), '{"broken": true}\n')
  await checkpoint.rejects(
    createControlSecurityAuditLog(segDir),
    /invalid record schema/,
  )

  const deployId = 'a'.repeat(64)
  const foreignDeployId = 'b'.repeat(64)
  const serverScopeDeployId = 'c'.repeat(64)
  const storedPreviews = new Map<string, { id: string; requestedSelection: { groupId: string } | { nodeIds: string[] }; selection: { scope?: 'client' | 'server' | 'all'; nodeIds: string[]; targets: [] } }>([
    [foreignDeployId, { id: foreignDeployId, requestedSelection: { groupId: 'group-b' }, selection: { scope: 'client', nodeIds: ['n2'], targets: [] } }],
    [serverScopeDeployId, { id: serverScopeDeployId, requestedSelection: { groupId: 'group-a' }, selection: { scope: 'server', nodeIds: ['n1'], targets: [] } }],
  ])
  let activeActorHeader = 'group-a'
  const deployRoutes = createDeploymentRoutes({
    withStore: async work => work(),
    sessionForAdmin: () => ({
      userId: 'u1',
      type: 'automation-token',
      credentialId: 'tok-deploy',
      credentialName: 'deploy-group-a',
      scope: { permissions: ['deployments:write'], groupIds: [activeActorHeader] },
    }),
    deployments: {
      async preview(selection: { groupId?: string; scope?: 'client' | 'server' | 'all'; targets: [] }) {
        const { groupId: _stripped, ...rest } = selection
        const record = {
          id: deployId,
          requestedSelection: selection.groupId ? { groupId: selection.groupId } : { nodeIds: [] },
          selection: { ...rest, nodeIds: ['n1'] },
        }
        storedPreviews.set(deployId, record)
        return { ...record, rejectedTargets: [] } as never
      },
      async record(id: string) {
        const preview = storedPreviews.get(id)
        if (!preview) throw new HttpError(404, 'deployment not found')
        return { preview, execution: null } as never
      },
      async start(id: string) { return { id, phase: 'running' } as never },
      async authorizeSwitch(id: string) { return { id, switched: true } as never },
      async withdraw(id: string) { return { id, withdrawn: true } as never },
      schedule() {},
    } as never,
  })
  const deployServer = createServer((req, res) => {
    void deployRoutes(req, res, new URL(req.url!, 'http://127.0.0.1')).catch(err => {
      res.writeHead(err instanceof HttpError ? err.status : 500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: (err as Error).message }))
    })
  }).listen(0, '127.0.0.1')
  await once(deployServer, 'listening')
  addCleanup(() => new Promise<void>(resolve => deployServer.close(() => resolve())))
  const deployBase = `http://127.0.0.1:${(deployServer.address() as { port: number }).port}`

  checkpoint.equal((await fetch(`${deployBase}/api/deployments/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: 'group-a', targets: [] }),
  })).status, 403)
  checkpoint.equal((await fetch(`${deployBase}/api/deployments/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: 'group-a', scope: 'server', targets: [] }),
  })).status, 403)
  checkpoint.equal((await fetch(`${deployBase}/api/deployments/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: 'group-b', scope: 'client', targets: [] }),
  })).status, 403)
  checkpoint.equal((await fetch(`${deployBase}/api/deployments/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId: 'group-a', scope: 'client', targets: [] }),
  })).status, 201)

  for (const op of ['start', 'switch', 'withdraw']) {
    checkpoint.equal((await fetch(`${deployBase}/api/deployments/${deployId}/${op}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).status, 200)
  }
  checkpoint.equal((await fetch(`${deployBase}/api/deployments/${foreignDeployId}/withdraw`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })).status, 403)
  checkpoint.equal((await fetch(`${deployBase}/api/deployments/${serverScopeDeployId}/withdraw`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })).status, 403)
})
