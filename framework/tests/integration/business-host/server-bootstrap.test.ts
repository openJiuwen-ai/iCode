// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeDockerImageArchive, writeServerRuntimeFixture } from '../../../../engineering/tests/support/release/docker-image-archive.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { configureGroupAdministrators, singleAccountFixture, testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { packAccountService } from '../../../../business/foundation/account-access/src/service/pack.js'
import { packAuthManagementService } from '../../../../business/foundation/auth-management/src/service/pack.js'
import { packTeamGroupsService } from '../../../../business/foundation/team-groups/src/service/pack.js'
import { packAgentResourcesService } from '../../../../business/domain/agent-resources/pack.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { setupTelemetry, traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { bootstrapComponentIds, readBootstrapCandidates, prepareBootstrapCandidates } from '../../../../operations/applications/deployment/install/server/bootstrap-candidates.js'
import { installServer } from '../../../../operations/applications/deployment/install/server/install-server.js'
import { ServerInstallationInventory } from '../../../../operations/applications/deployment/service/src/server-inventory.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { requestJson } from '../../../shared/http/http.js'

const exec = promisify(execFile)
const pluginVersion = (id: string, payloadVersion: string) => {
  const minor = Number(payloadVersion.split('.')[1])
  return id === 'account-access-server' ? `3.${minor + 1}.4` : id === 'team-groups-server' ? `2.${minor}.4` : payloadVersion
}

async function buildBootstrap(outfile: string) {
  await build({ entryPoints: ['operations/applications/deployment/install/server/bootstrap-business-plugins.ts'], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
}

flowTest('server bootstrap validates the complete dependency set before installing all four real base plugins in dependency order', { category: 'business' }, async flow => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-server-bootstrap-')))
  const receiver = await telemetryReceiver()
  const environment = {
    ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: 'false', ICODE_CHRYS_ARCHIVE_ORIGIN: 'https://archive.example.invalid',
    ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: join(root, 'chrys-key'), ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: join(root, 'chrys-token'),
  }
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]))
  Object.assign(process.env, environment)
  await resetPluginStores()
  const app = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management', callToken: 'calls', authorizerComponentId: 'account-access-server', controlUrl: receiver.url, pg: testPgOptions() })
  const observed = bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: {
    installed: { event: 'service.components.listed', attributes: { count: bootstrapComponentIds.length } },
  } })
  try {
    await observed.checkpoint('installed', async (assert: Assertions) => {
      await mkdir(join(root, 'bootstrap'))
      await writeFile(join(root, 'server-install.json'), JSON.stringify({ schemaVersion: 2, initialization: ['control-host', 'business-host', ...bootstrapComponentIds] }))
      await writeFile(environment.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE, randomBytes(32).toString('base64url'))
      await writeFile(environment.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE, 'chrys-token')
      for (const [id, pack] of [
        ['account-access-server', packAccountService], ['auth-management-server', packAuthManagementService],
        ['team-groups-server', packTeamGroupsService], ['agent-resources-server', packAgentResourcesService],
      ] as const) await pack(pluginVersion(id, '1.1.0'), join(root, 'bootstrap', `${id}.json`))
      for (const id of bootstrapComponentIds) {
        const file = join(root, 'bootstrap', `${id}.json`)
        const artifact = JSON.parse(await readFile(file, 'utf8'))
        await writeFile(file, JSON.stringify({ ...artifact, sourceKind: 'teams', runtimePlatform: `${process.platform}-${process.arch}` }))
      }
      const writeDescriptions = async () => {
        for (const id of bootstrapComponentIds) {
          const bytes = await readFile(join(root, 'bootstrap', id + '.json'))
          await writeFile(join(root, 'bootstrap', id + '.release.json'), JSON.stringify(describePlugin(bytes, { artifact: id + '.json', publisher: 'icode-teams-official' })))
        }
      }
      const authFile = join(root, 'bootstrap/auth-management-server.json')
      const auth = JSON.parse(await readFile(authFile, 'utf8'))
      auth.dependencies = [{ componentId: 'team-groups-server', range: '>=3.0.0 <4.0.0-0', host: 'service', initializationActions: [] }]
      await writeFile(authFile, JSON.stringify(auth))
      const executable = join(root, 'bootstrap-business-plugins.mjs')
      await buildBootstrap(executable)
      const bootstrap = async (...args: string[]) => { await writeDescriptions(); return exec(process.execPath, [executable, ...args], {
        cwd: root, env: { ...process.env, ICODE_PLUGIN_POLICY: JSON.stringify({ defaults: [], disabled: [], config: {} }), ICODE_BUSINESS_MANAGEMENT_URL: app.url, ICODE_BUSINESS_TOKEN: 'management' },
      }) }
      const management = { authorization: 'Bearer management' }
      await assert.rejects(bootstrap(), /requires team-groups-server/)
      assert.deepEqual(await requestJson(`${app.url}/components`, { headers: management }), [], 'incompatible complete package must fail before applying even an independent plugin')
      auth.dependencies[0].range = '>=2.0.0-0 <3.0.0-0'
      await writeFile(authFile, JSON.stringify(auth))
      await assert.rejects(bootstrap('--verify-only'), /not healthy after bootstrap/)
      assert.deepEqual(await requestJson(`${app.url}/components`, { headers: management }), [], 'a health check cannot install missing services')
      await bootstrap()
      const headers = { ...management }
      const components = await observed.run(() => { traceHeaders(headers); return requestJson<Array<{ id: string; health: string; installation: { artifactSha256: string } }>>(`${app.url}/components`, { headers }) })
      assert.deepEqual(components.map(item => item.id).sort(), [...bootstrapComponentIds].sort())
      assert.ok(components.every(item => item.health === 'healthy'))
      for (const component of components) {
        const source = await readFile(join(root, 'bootstrap', `${component.id}.json`))
        const persisted = JSON.parse(await readFile(join(root, 'service/server-components', component.id, pluginVersion(component.id, '1.1.0'), '.host/release.json'), 'utf8'))
        assert.equal(persisted.sourceKind, 'teams')
        assert.equal(persisted.runtimePlatform, `${process.platform}-${process.arch}`)
        assert.deepEqual(persisted.dependencies, JSON.parse(source.toString()).dependencies)
        assert.equal(component.installation.artifactSha256, createHash('sha256').update(source).digest('hex'))
      }
      const active = JSON.parse(await readFile(join(root, 'service/server-components/active.json'), 'utf8')) as Array<{ componentId: string }>
      const order = active.map(item => item.componentId)
      assert.ok(order.indexOf('account-access-server') < order.indexOf('team-groups-server'))
      assert.ok(order.indexOf('team-groups-server') < order.indexOf('auth-management-server'))
      assert.ok(order.indexOf('account-access-server') < order.indexOf('agent-resources-server'))
      assert.ok(order.indexOf('team-groups-server') < order.indexOf('agent-resources-server'))
      const business = <T>(id: string, input: unknown, token?: string) => requestJson<T>(`${app.url}/business/${id}/call`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ input }),
      })
      const owner = await business<{ accessToken: string; userId: string }>('account-access-server', { action: 'register', username: 'bootstrap-owner', password: 'bootstrap-password' })
      await configureGroupAdministrators(app.url, 'management', [owner.userId])
      const group = await business<{ id: string }>('team-groups-server', { action: 'create', name: 'First deployment' }, owner.accessToken)
      const users = await business<Array<{ username: string }>>('team-groups-server', { action: 'users', query: 'bootstrap-owner' }, owner.accessToken)
      assert.ok(group.id)
      assert.deepEqual(users.map(user => user.username), ['bootstrap-owner'], 'the freshly installed Team service can call its declared Account provider')
    })
  } finally {
    await app.close(); await receiver.close()
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('full server reinstall replaces obsolete default declarations and restores protected metadata while retaining business data after a failed candidate', { category: 'business', timeout: 120_000 }, async flow => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-server-reinstall-')))
  const compose = await readFile('operations/applications/deployment/install/server/compose.yaml', 'utf8')
  const deploymentRoot = join(root, 'deployment'), state = join(root, 'state'), businessData = join(state, 'business'), controlData = join(state, 'control')
  const config = join(root, 'stack.env'), systemdDir = join(root, 'systemd'), key = join(root, 'key'), token = join(root, 'token')
  const operationFile = join(businessData, 'server-components/operations/reinstall-retained-custom.json')
  const net = createServer(); await new Promise<void>(ready => net.listen(0, '127.0.0.1', ready))
  const port = (net.address() as { port: number }).port; await new Promise<void>(ready => net.close(() => ready()))
  const url = `http://127.0.0.1:${port}`, management = { authorization: 'Bearer management' }
  const receiver = await telemetryReceiver()
  const telemetry = setupTelemetry({ serviceName: 'server-reinstall-fixture' })
  const fixture = await singleAccountFixture()
  const env = { ...process.env, ICODE_BUSINESS_DATA: businessData, ICODE_BUSINESS_PORT: String(port), ICODE_BUSINESS_TOKEN: 'management',
    ICODE_BUSINESS_CALL_TOKEN: 'calls', ICODE_BUSINESS_AUTHORIZER: 'account-access-server', ICODE_CONTROL_URL: receiver.url,
    ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: 'false', ICODE_CHRYS_ARCHIVE_ORIGIN: 'https://archive.example.invalid',
    ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: key, ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: token, ICODE_PG_URL: fixture.pg.url }
  let service: ChildProcess | undefined, serviceExit: Promise<unknown> | undefined, childLog = ''
  const stop = async () => { if (service) { service.kill('SIGTERM'); await serviceExit; service = undefined } }
  const start = async () => {
    childLog = ''
    service = spawn(process.execPath, ['--import', 'tsx', 'framework/service/business-host/src/runtime/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    serviceExit = once(service, 'exit'); service.stdout!.on('data', value => { childLog += value }); service.stderr!.on('data', value => { childLog += value })
    for (let attempt = 0; attempt < 600; attempt++) {
      if (service.exitCode !== null) throw new Error(`Service process failed before HTTP startup: ${childLog}`)
      try { if ((await fetch(url + '/health')).ok) return } catch { }
      await new Promise(ready => setTimeout(ready, 25))
    }
    throw new Error('Service process readiness timed out: ' + childLog)
  }
  const payload = async (version: string) => {
    const folder = join(root, 'payload-' + version); await mkdir(join(folder, 'bootstrap'), { recursive: true })
    for (const [id, pack] of [['account-access-server', packAccountService], ['auth-management-server', packAuthManagementService],
      ['team-groups-server', packTeamGroupsService], ['agent-resources-server', packAgentResourcesService]] as const) await pack(pluginVersion(id, version), join(folder, 'bootstrap', id + '.json'))
    for (const id of bootstrapComponentIds) {
      const bytes = await readFile(join(folder, 'bootstrap', id + '.json'))
      await writeFile(join(folder, 'bootstrap', id + '.release.json'), JSON.stringify(describePlugin(bytes, { artifact: id + '.json', publisher: 'icode-teams-official' })))
    }
    const hosts: Record<string, { version: string; sha256: string }> = {}
    for (const role of ['control', 'business']) {
      const bytes = Buffer.from(JSON.stringify({ componentId: role + '-host', version, files: { 'index.js': Buffer.from('isolated Docker transport adapter').toString('base64') } }))
      await writeFile(join(folder, 'bootstrap', role + '-host.json'), bytes)
      hosts[role] = { version, sha256: createHash('sha256').update(bytes).digest('hex') }
    }
    await writeDockerImageArchive(join(folder, 'image-arm64.tar'), 'arm64')
    await Promise.all([writeFile(join(folder, 'compose.yaml'), compose), writeFile(join(folder, 'icode-teams-updater@.service'), '[Service]'),
      writeFile(join(folder, 'server-updater.js'), ''), buildBootstrap(join(folder, 'bootstrap-business-plugins.js')),
      writeFile(join(folder, 'server-install.json'), JSON.stringify({ schemaVersion: 1, version, image: 'example/teams@sha256:' + 'a'.repeat(64), arm64Image: { image: 'example/teams@sha256:' + 'b'.repeat(64), imageArchive: 'image-arm64.tar', imagePlatform: 'linux-arm64' }, hosts }))])
    await writeServerRuntimeFixture(folder, JSON.parse(await readFile(join(folder, 'server-install.json'), 'utf8')))
    const installDescriptor = JSON.parse(await readFile(join(folder, 'server-install.json'), 'utf8'))
    await writeFile(join(folder, 'server-install.json'), JSON.stringify({ ...installDescriptor, initialization: ['control-host', 'business-host', ...bootstrapComponentIds] }))
    return folder
  }
  let failControl = false
  const execute = async (command: string, args: string[], cwd?: string, environment?: NodeJS.ProcessEnv) => {
    if (command === process.execPath) { await exec(command, args, { cwd, env: environment }); return }
    if (command === 'docker' && args.includes('ps')) return service ? 'business\ncontrol\n' : ''
    if (command === 'systemctl' && args.includes('show')) return 'inactive\n'
    if (command === 'docker' && args.includes('stop')) return stop()
    if (command === 'docker' && args.includes('up')) return start()
    if (command === 'curl') {
      if (args[1] === url + '/health') { await requestJson(url + '/health'); return }
      if (failControl) {
        await writeFile(join(controlData, 'identity.json'), 'candidate identity mutation')
        await mkdir(join(businessData, 'plugins/account-access-server/data'), { recursive: true }); await writeFile(join(businessData, 'plugins/account-access-server/data/rollback-marker'), 'candidate business mutation')
        await writeFile(join(businessData, 'server-components/active.json'), '[]')
        const operation = JSON.parse(await readFile(operationFile, 'utf8'))
        await writeFile(operationFile, JSON.stringify({ ...operation, updatedAt: '2026-11-10T00:00:00.000Z' }, null, 2))
        failControl = false
        throw new Error('injected new Control startup failure')
      }
    }
  }
  const install = async (version: string, folder: string, terminal: 'ok' | 'error', body: (assert: Assertions, run: () => Promise<void>) => Promise<void>) => {
    const journalDirectory = join(root, 'journal-' + version); let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'server.install', componentId: 'server-installer', terminal, checkpoints: {
      result: terminal === 'ok' ? { event: 'server.install.committed', attributes: { version } } : { event: 'operation.failed', attributes: { name: 'server.install' } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      try { await body(assert, () => installServer({ environment: 'test', release: version, payload: folder, root: deploymentRoot, state, systemdDir, config, skipPull: true, journalDirectory }, execute)) }
      finally { records = (await Promise.all((await readdir(journalDirectory)).map(async file => (await readFile(join(journalDirectory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat() }
    }))
  }
  const admin = fixture.admin
  try {
    await mkdir(join(businessData, 'server-components'), { recursive: true }); await mkdir(controlData); await mkdir(deploymentRoot)
    await writeFile(key, randomBytes(32).toString('base64url'), { mode: 0o600 }); await writeFile(token, 'private-token', { mode: 0o600 })
    await writeFile(join(controlData, 'identity.json'), 'original identity')
    const initial = await payload('1.0.0')
    await prepareBootstrapCandidates(initial, businessData, { defaults: [], disabled: [], config: {} }); await start()
    const originalOwner = await requestJson<{ accessToken: string }>(url + '/business/account-access-server/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'register', username: 'retained-owner', password: 'retained-password' } }) })
    await writeFile(join(root, 'session'), originalOwner.accessToken)
    await stop()
    const readAccounts = async () => JSON.stringify({
      users: (await admin.query('SELECT id, username, password_salt, password_hash, external_id, created_at FROM account_access.users ORDER BY created_at, id')).rows,
      sessions: (await admin.query('SELECT access_hash, refresh_hash, user_id, access_expires_at, refresh_expires_at FROM account_access.sessions')).rows,
    })
    const originalAccounts = await readAccounts()
    const oldIds = ['account-access-server', 'auth-management-server', 'team-groups-server']
    const archiveInventory = new ServerInstallationInventory(businessData)
    for (const id of oldIds) {
      const version = '0.0.3-test.3', directory = join(businessData, 'server-components', id, version)
      const dependencies = id === 'auth-management-server' ? [{ componentId: 'account-access-server', version }] : []
      const artifact = { componentId: id, featureId: id, hostApi: 'server-v2', version, dependencies, entry: 'server.js', contract: 'contract.js',
        files: { 'server.js': 'throw new Error("obsolete selected code must never run")', 'contract.js': 'export {}' } }
      const bytes = Buffer.from(JSON.stringify(artifact))
      const release = JSON.parse(JSON.stringify({ componentId: id, version, hostApi: 'server-v2', dependencies, sha256: createHash('sha256').update(bytes).digest('hex') }))
      await archiveInventory.prepareFiles(directory, release, artifact.files, bytes)
    }
    await writeFile(join(businessData, 'server-components/active.json'), JSON.stringify(oldIds.map(componentId => ({ componentId, version: '0.0.3-test.3', previousVersion: '0.0.3-test.3' }))))
    await writeFile(join(root, 'old-compose.yaml'), compose)
    await writeFile(config, [`ICODE_PLUGIN_POLICY={"defaults":[],"disabled":[],"config":{}}`, `ICODE_DEPLOYMENT_ENVIRONMENT=test`, `ICODE_STATE_ROOT=${state}`, `ICODE_COMPOSE_FILE=${join(root, 'old-compose.yaml')}`,
      `ICODE_DEPLOYMENT_ROOT=${deploymentRoot}`, `ICODE_TEAMS_IMAGE=example/teams@sha256:${'a'.repeat(64)}`,
      `ICODE_CONTROL_BIND_PORT=46830`, `ICODE_BUSINESS_BIND_PORT=${port}`, `ICODE_CONTROL_MEMORY_LIMIT=256m`, `ICODE_BUSINESS_MEMORY_LIMIT=320m`,
      `ICODE_ARTIFACT_ARCHIVE_ORIGIN=https://archive.example.invalid`, `ICODE_CHRYS_ARCHIVE_ORIGIN=https://archive.example.invalid`,
      `ICODE_BUSINESS_TOKEN=management`, `ICODE_BUSINESS_CALL_TOKEN=calls`, `ICODE_BUSINESS_AUTHORIZER=account-access-server`,
      `ICODE_HOST_TOKEN=fixture-host-token`, `ICODE_ENROLLMENT_TOKEN=fixture-enrollment-token`, `ICODE_CHRYS_ARCHIVE_SYNC_ENABLED=false`, `ICODE_CHRYS_SYNC_INTERVAL_MS=900000`,
      `ICODE_BUSINESS_HEALTH_URL=${url}/health`, `ICODE_BUSINESS_MANAGEMENT_URL=${url}`, `ICODE_CONTROL_URL=http://127.0.0.1:1`, `ICODE_RELEASE_ROOT=${join(root, 'releases')}`,
      `ICODE_ARTIFACT_ARCHIVE_ROOT_HOST=${join(root, 'archives')}`, `ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE=${key}`, `ICODE_NPM_REGISTRY=http://127.0.0.1:1/`,
      `ICODE_NPM_TOKEN_FILE=${token}`, `ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE=${key}`, `ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE=${token}`,
      `ICODE_PG_URL=${fixture.pg.url}`, '# ICODE_EXAMPLE_CONNECTION=postgresql://replace-with-password@replace-with-host/db'].join('\n'))
    await writeFile(join(deploymentRoot, 'stack.env'), await readFile(config))
    const first = await payload('1.1.0')
    const validConfig = await readFile(config, 'utf8')
    await writeFile(config, validConfig + '\nICODE_ADMIN_PASSWORD=replace-with-private-password\n')
    await install('1.1.0', first, 'error', async (assert: Assertions, run) => {
      const before = await readFile(join(deploymentRoot, 'stack.env'))
      await assert.rejects(run(), /stack environment contains placeholder values/)
      assert.deepEqual(await readFile(join(deploymentRoot, 'stack.env')), before, 'an active placeholder is rejected before switching the installation')
    })
    await writeFile(config, validConfig)
    await install('1.1.0', first, 'ok', async (assert: Assertions, run) => {
      await assert.rejects(start(), /INVALID_DEPENDENCY|invalid, duplicate or self dependency/)
      await stop()
      await run()
      assert.match(await readFile(join(deploymentRoot, 'stack.env'), 'utf8'), /# ICODE_EXAMPLE_CONNECTION=postgresql:\/\/replace-with-password@replace-with-host\/db/, 'example comments survive a real installation')
      const components = await requestJson<Array<{ id: string; version: string; health: string }>>(url + '/components', { headers: management })
      assert.equal(components.length, bootstrapComponentIds.length); assert.ok(components.every(item => item.version === pluginVersion(item.id, '1.1.0') && item.health === 'healthy'))
      assert.equal(await readFile(join(controlData, 'identity.json'), 'utf8'), 'original identity')
      assert.equal(await readAccounts(), originalAccounts, 'replacing obsolete declarations preserves the existing accounts and live session bytes')
      const users = await requestJson<Array<{ username: string }>>(url + '/business/account-access-server/call', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + originalOwner.accessToken }, body: JSON.stringify({ input: { action: 'users' } }) })
      assert.deepEqual(users.map(item => item.username), ['retained-owner'])
      const artifact = { componentId: 'custom-service', featureId: 'custom-service', version: '1.1.0', hostApi: 'server-v2', dependencies: [{ componentId: 'account-access-server', range: '>=3.1.0-0 <4.0.0-0' }], entry: 'server.js', contract: 'contract.js',
        files: { 'server.js': 'export const version="1.1.0"; export default ctx => ctx.provide("custom-service", { version, health() {}, call() { return "custom-service" } })', 'contract.js': 'export {}' } }
      const bytes = Buffer.from(JSON.stringify(artifact))
      const result = await requestJson<{ status: string }>(url + '/components/operations', { method: 'POST', headers: { ...management, 'content-type': 'application/json' }, body: JSON.stringify({
        operation: { id: 'reinstall-retained-custom', componentId: artifact.componentId, action: 'upgrade', version: artifact.version, sha256: createHash('sha256').update(bytes).digest('hex') },
        release: { ...artifact, artifact: 'artifact.json', publisher: 'fixture', sha256: createHash('sha256').update(bytes).digest('hex') }, artifact: bytes.toString('base64'),
      }) })
      assert.equal(result.status, 'completed')
    })
    const inventory = await readFile(join(businessData, 'server-components/active.json'))
    const operation = await readFile(operationFile), originalStack = await readFile(join(deploymentRoot, 'stack.env'))
    const originalHosts = await Promise.all(['control', 'business'].map(async role => ({
      current: await readlink(join(deploymentRoot, 'components', role + '-host', 'current')),
      identity: await readFile(join(deploymentRoot, 'components', role + '-host', 'identity.env')),
      selection: await readFile(join(deploymentRoot, 'components', role + '-host', 'program-selection.json')),
    })))
    await mkdir(join(businessData, 'plugins/account-access-server/data'), { recursive: true }); await writeFile(join(businessData, 'plugins/account-access-server/data/rollback-marker'), 'original business data')
    const dataIdentity = await lstat(join(businessData, 'plugins/account-access-server/data/rollback-marker'))
    const second = await payload('1.2.0')
    await writeFile(config, (await readFile(config, 'utf8')).replace('ICODE_CONTROL_MEMORY_LIMIT=256m', 'ICODE_CONTROL_MEMORY_LIMIT=320m'))
    await install('1.2.0', second, 'error', async (assert: Assertions, run) => {
      failControl = true
      await assert.rejects(run(), /injected new Control startup failure/)
      assert.equal(await readlink(join(deploymentRoot, 'current')), 'deployments/1.1.0')
      assert.deepEqual(await readFile(join(businessData, 'server-components/active.json')), inventory)
      assert.deepEqual(await readFile(operationFile), operation, 'rollback restores the exact original production operation proof')
      assert.deepEqual(await readFile(join(deploymentRoot, 'stack.env')), originalStack)
      for (const [index, role] of ['control', 'business'].entries()) {
        assert.equal(await readlink(join(deploymentRoot, 'components', role + '-host', 'current')), originalHosts[index]!.current)
        assert.deepEqual(await readFile(join(deploymentRoot, 'components', role + '-host', 'identity.env')), originalHosts[index]!.identity)
        assert.deepEqual(await readFile(join(deploymentRoot, 'components', role + '-host', 'program-selection.json')), originalHosts[index]!.selection, 'current and previous Host program selections remain bound to the original installation')
      }
      assert.equal(await readFile(join(controlData, 'identity.json'), 'utf8'), 'original identity')
      assert.equal(await readFile(join(businessData, 'plugins/account-access-server/data/rollback-marker'), 'utf8'), 'candidate business mutation', 'program rollback preserves Business writes outside the metadata snapshot')
      assert.equal((await lstat(join(businessData, 'plugins/account-access-server/data/rollback-marker'))).ino, dataIdentity.ino)
      const components = await requestJson<Array<{ id: string; version: string; health: string }>>(url + '/components', { headers: management })
      assert.equal(components.length, bootstrapComponentIds.length + 1, 'nondefault plugin remains installed through candidate and rollback')
      assert.ok(components.every(item => item.version === pluginVersion(item.id, '1.1.0') && item.health === 'healthy'))
      const users = await requestJson<Array<{ username: string }>>(url + '/business/account-access-server/call', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + await readFile(join(root, 'session'), 'utf8') }, body: JSON.stringify({ input: { action: 'users' } }) })
      assert.deepEqual(users.map(item => item.username), ['retained-owner'], 'existing session and account data survive failed candidate startup and a fresh rollback process')
      assert.equal(await readAccounts(), originalAccounts, 'rollback preserves the original PostgreSQL account and session rows')
    })
    await install('1.2.0', second, 'ok', async (assert: Assertions, run) => {
      await run()
      assert.equal(await readlink(join(deploymentRoot, 'current')), 'deployments/1.2.0')
      assert.deepEqual(await readFile(join(businessData, 'server-components/active.json')), inventory)
      assert.deepEqual(await readFile(operationFile), operation)
      const components = await requestJson<Array<{ id: string; version: string; health: string }>>(url + '/components', { headers: management })
      assert.equal(components.length, bootstrapComponentIds.length + 1)
      assert.ok(components.every(item => item.version === pluginVersion(item.id, '1.1.0') && item.health === 'healthy'))
      assert.equal(await readAccounts(), originalAccounts)
    })
  } finally { await stop(); await fixture.close(); await receiver.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('server bootstrap rejects missing descriptions, corrupted bytes and independent source or platform disagreement', { category: 'unit', reason: 'Validates candidate admission without starting any host or plugin.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-bootstrap-description-')))
  try {
    await mkdir(join(root, 'bootstrap'))
    for (const componentId of bootstrapComponentIds) {
      const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', hostApi: 'server-v2', sourceKind: 'teams', runtimePlatform: 'linux-x64', featureId: componentId,
        entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export {}', 'contract.js': 'export {}' } }))
      await writeFile(join(root, 'bootstrap', componentId + '.json'), bytes)
      await writeFile(join(root, 'bootstrap', componentId + '.release.json'), JSON.stringify(describePlugin(bytes, { artifact: componentId + '.json', publisher: 'icode-teams-official' })))
    }
    await writeFile(join(root, 'server-install.json'), JSON.stringify({ schemaVersion: 2, initialization: ['control-host', 'business-host', ...bootstrapComponentIds] }))
    checkpoint.equal((await readBootstrapCandidates(root)).length, bootstrapComponentIds.length)
    const descriptionFile = join(root, 'bootstrap/account-access-server.release.json')
    const description = JSON.parse(await readFile(descriptionFile, 'utf8'))
    for (const patch of [{ sourceKind: 'third-party' }, { runtimePlatform: 'darwin-arm64' }]) {
      await writeFile(descriptionFile, JSON.stringify({ ...description, ...patch }))
      await checkpoint.rejects(readBootstrapCandidates(root), /release (source kind|runtime platform) differs/)
    }
    await writeFile(descriptionFile, JSON.stringify(description))
    const originalBytes = await readFile(join(root, 'bootstrap/account-access-server.json'))
    await writeFile(join(root, 'bootstrap/account-access-server.json'), '{}')
    await checkpoint.rejects(readBootstrapCandidates(root), /invalid server artifact|integrity mismatch/)
    await writeFile(join(root, 'bootstrap/account-access-server.json'), originalBytes)
    await rm(descriptionFile)
    await checkpoint.rejects(readBootstrapCandidates(root), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})
