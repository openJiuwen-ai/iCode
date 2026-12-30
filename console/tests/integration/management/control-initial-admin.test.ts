// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { promotedCatalog } from '../../../../operations/tests/support/applications/deployment/promoted-catalog.js'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { flowTest, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { publishedOperation } from '../../../../operations/tests/support/applications/deployment/published-operation.js'

async function productionFixture(root: string) {
  const fixture = await promotedCatalog(root, { schemaVersion: 2, revision: '0'.repeat(64), releases: { 'client-core': { '1.0.0': { componentId: 'client-core', version: '1.0.0', hostApi: 'component-v1', type: 'platform', artifact: 'artifact.json', sha256: 'a'.repeat(64) } } }, platform: {}, bootstrap: {}, features: {}, combinations: {} }, { 'client-core': '1.0.0' })
  return { ...fixture, env: { ICODE_NPM_REGISTRY: fixture.config.registry, ICODE_MAIN_CANDIDATE_FILE: fixture.candidateFile, ICODE_INSTANCE_PURPOSE: 'prod' } }
}

async function start(flow: Flow, dataFile: string, environment: 'test' | 'prod', credentials: NodeJS.ProcessEnv, event: string, verify: (assert: Assertions, result: { url: string; error: string; code: number | null; records: TelemetryRecord[] }) => Promise<void>, policy: { defaults: string[]; disabled: string[]; config: Record<string, Record<string, string | number | boolean>> } = { defaults: [], disabled: [], config: {} }) {
  const directory = join(dirname(dataFile), 'logs/control-startup')
  await mkdir(directory, { recursive: true })
  const existing = new Set(await readdir(directory))
  const listener = createServer()
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening')
  const port = (listener.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  let records: TelemetryRecord[] = []
  const terminal = event === 'operation.failed' ? 'error' : 'ok'
  const operation = flow.operation({ name: 'control.start', componentId: 'teams-server', terminal,
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'control.start')?.operationId,
    read: () => records, checkpoints: { result: { event } } })
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env)) if (name.startsWith('ICODE_')) delete env[name]
  Object.assign(env, { ICODE_SERVER_DATA: dataFile, ICODE_SERVER_HOST: '127.0.0.1', ICODE_SERVER_PORT: String(port),
    ICODE_PLUGIN_POLICY: JSON.stringify(policy),
    ICODE_DEPLOYMENT_ENVIRONMENT: environment, ICODE_NPM_REGISTRY: 'https://registry.example.invalid/' }, credentials)
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('console/src/index.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let error = ''
  child.stderr.on('data', chunk => { error += String(chunk) })
  const exited = once(child, 'exit')
  try {
    const deadline = Date.now() + 15_000
    while (!records.some(record => record.kind === 'span' && record.name === 'control.start')) {
      const files = (await readdir(directory)).filter(file => file.endsWith('.ndjson') && !existing.has(file))
      records = (await Promise.all(files.map(async file => (await readFile(join(directory, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
      if (Date.now() >= deadline) throw new Error(`Control did not publish startup evidence: ${error}`)
      await delay(20)
    }
    if (terminal === 'error') await exited
    await operation.checkpoint('result', (assert: Assertions) => verify(assert, { url: `http://127.0.0.1:${port}`, error, code: child.exitCode, records }))
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  }
}

flowTest('Control entry requires deployment credentials for an empty account store in both environments', { category: 'business', timeout: 60_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'control-initial-config-'))
  const fixture = await productionFixture(root)
  try {
    for (const environment of ['test', 'prod'] as const) for (const credentials of [{}, { ICODE_ADMIN_USERNAME: 'owner' }, { ICODE_ADMIN_PASSWORD: 'owner-password' }]) {
      const dataFile = join(root, environment, String(Object.keys(credentials).join('-') || 'missing'), 'server.json')
      await start(flow, dataFile, environment, { ...credentials, ...(environment === 'prod' ? fixture.env : {}) }, 'operation.failed', async (assert: Assertions, result) => {
        assert.notEqual(result.code, 0)
        assert.match(result.error, /empty account store requires ICODE_ADMIN_USERNAME and ICODE_ADMIN_PASSWORD/)
        await assert.rejects(readFile(dataFile), { code: 'ENOENT' })
      })
    }
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Control entry initializes from deployment configuration and preserves persisted accounts without credentials', { category: 'business', timeout: 60_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'control-initial-retain-'))
  const fixture = await productionFixture(root)
  const dataFile = join(root, 'server.json')
  let identity: unknown
  try {
    await start(flow, dataFile, 'test', { ICODE_ADMIN_USERNAME: 'deployment-owner', ICODE_ADMIN_PASSWORD: 'deployment-password' }, 'control.identity.initialized', async (assert: Assertions, result) => {
      assert.equal(result.code, null)
      const store = JSON.parse(await readFile(dataFile, 'utf8'))
      assert.equal(store.users.length, 1); assert.equal(store.users[0].username, 'deployment-owner')
      assert.doesNotMatch(JSON.stringify(store), /deployment-password/)
      identity = store.users
    })
    for (const credentials of [{}, { ICODE_ADMIN_USERNAME: 'ignored-incomplete-config' }, { ICODE_ADMIN_USERNAME: 'replacement', ICODE_ADMIN_PASSWORD: 'replacement-password' }]) {
      await start(flow, dataFile, 'prod', { ...credentials, ...fixture.env }, 'control.started', async (assert: Assertions, result) => {
        assert.equal(result.code, null)
        assert.deepEqual(JSON.parse(await readFile(dataFile, 'utf8')).users, identity)
        const traceId = randomBytes(16).toString('hex'), spanId = randomBytes(8).toString('hex')
        let records: TelemetryRecord[] = []
        const login = flow.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', parent: () => ({ traceId, spanId }),
          operationId: () => records.find(record => record.kind === 'span' && record.name === 'control.http.request')?.operationId,
          read: () => records, checkpoints: { authenticated: { event: 'control.session.committed', attributes: { action: 'login' } } } })
        const response = await fetch(`${result.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', traceparent: `00-${traceId}-${spanId}-01` }, body: JSON.stringify({ username: 'deployment-owner', password: 'deployment-password' }) })
        records = await publishedOperation(join(root, 'logs/control-operations'), { traceId, name: 'control.http.request', componentId: 'teams-server' })
        await login.checkpoint('authenticated', async (assert: Assertions) => {
          assert.equal(response.status, 200)
          assert.ok((await response.json()).accessToken)
        })
      })
    }
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Control entry keeps starting an existing environment whose plugin policy still names retired plugins', { category: 'business', timeout: 60_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'control-retired-plugins-'))
  const fixture = await productionFixture(root)
  try {
    await start(flow, join(root, 'server.json'), 'test', { ICODE_ADMIN_USERNAME: 'deployment-owner', ICODE_ADMIN_PASSWORD: 'deployment-password' }, 'control.started', async (assert: Assertions, result) => {
      assert.equal(result.code, null)
      assert.ok(result.records.some(record => record.kind === 'event' && record.name === 'control.environment-plugins.retired' && record.attributes?.plugins === 'agent-adapter-chrys,agent-adapter-gemini'))
    }, { defaults: ['account-access', 'agent-adapter-gemini'], disabled: ['agent-adapter-chrys'], config: {} })
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }) }
})
