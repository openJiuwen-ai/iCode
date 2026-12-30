// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { importAnalyticsHistory } from '../../support/data-platform/import-data-platform.js'
import { migrateDataPlatformSchema } from '../../support/data-platform/data-platform-schema.js'
import { packDatabasePlugins } from './database-plugins.js'
import type { StoredDeploymentPreview } from '../../../../operations/applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../operations/applications/deployment/contracts/deployment-records.js'
import { compatibleDependencyRange } from '../../../../framework/shared/dependencies/dependencies.js'
import { businessTest, caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { singleAccountFixture, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { execFile } from 'node:child_process'
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { createTeamsServer } from '../../../../console/src/server.js'
import { RemoteBusinessHost } from '../../../../operations/tests/support/applications/deployment/remote-business-host.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { signedArchiveUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { Session } from '../../../foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { packPlugin } from '../../../../engineering/release/build/plugin.js'
import { createArtifactArchive } from '../../../../engineering/tests/support/release/artifact-archive.js'

import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'

const exec = promisify(execFile)
async function withOwnerSource(run: (packModule: string, source: string) => Promise<void>) {
  const parent = resolve('business/foundation/agent-execution/src/coverage')
  await mkdir(parent, { recursive: true })
  const source = await mkdtemp(join(parent, 'owner-delivery-'))
  try {
    await cp(resolve('business/tests/fixtures/owner-delivery'), source, { recursive: true })
    await run(join(source, 'pack.ts'), source)
  } finally { await rm(source, { recursive: true, force: true }) }
}

flowTest('an unregistered Owner delivers actual development, build, publication and plugin execution through existing tools', { category: 'business' }, async flow => withOwnerSource(async packModule => {
  const root = await mkdtemp(join(tmpdir(), 'icode-owner-delivery-'))
  let deliveryRecords: TelemetryRecord[] = []
  const delivery = flow.operation({ name: 'owner.deliver', componentId: 'owner-delivery-client', terminal: 'ok', read: () => deliveryRecords,
    operationId: () => deliveryRecords.find(record => record.kind === 'span' && record.name === 'owner.deliver')?.operationId,
    checkpoints: { delivered: { event: 'operation.completed', attributes: { name: 'owner.deliver' } } } })
  await delivery.checkpoint('delivered', async (assert: Assertions) => {
  const checkpoint: Assertions = assert
  const archive = await createArtifactArchive(join(root, 'archive'))
  const service = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: testPgOptions() })
  const remote = new RemoteBusinessHost(service.url, 'management')
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), businessRuntime: remote, businessToken: 'management', baselineComponents: [], deploymentPrepareTimeoutMs: 0, ...archive.options })
  const post = <T>(path: string, body: unknown, credential: string) => requestJson<T>(control.url + path, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const session = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }, '')
  const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'owner-delivery', platform: process.platform }, session.accessToken)
  let core = await startCore({ credential: 'local', dataDir: join(root, 'development-core') })
  const coreCall = async (input: unknown) => (await requestJson<{ result: unknown }>(`http://127.0.0.1:${core.port}/api/bundles/owner-delivery-client/call`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify(input) })).result
  const get = <T>(path: string) => requestJson<T>(control.url + path, { headers: { authorization: `Bearer ${session.accessToken}` } })
  const waitFor = async (id: string, predicate: (change: StoredDeploymentExecution) => boolean) => {
    const deadline = Date.now() + 10000
    for (;;) {
      const release = (await get<{ execution: StoredDeploymentExecution | null }>(`/api/deployments/${id}/record`)).execution
      if (release && predicate(release)) return release
      checkpoint.ok(Date.now() < deadline, JSON.stringify(release))
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    const development = await exec(process.execPath, ['--import', 'tsx', 'engineering/development/dev-plugin.ts', '--plugin', packModule, '--export', 'packOwnerClient', '--once'], { env: { ...process.env, ICODE_LOCAL_CREDENTIAL: 'local', ICODE_CORE_URL: `http://127.0.0.1:${core.port}`, ICODE_DEV_BUNDLE_DIR: join(root, 'development') } })
    const dev = JSON.parse(development.stdout.trim()) as { version: string; componentId: string }
    checkpoint.equal(dev.componentId, 'owner-delivery-client')
    checkpoint.match(dev.version, /^1\.2\.0-dev\.hot\./)
    checkpoint.deepEqual(await coreCall({ value: 'development' }), { componentId: dev.componentId, version: dev.version, value: 'development' })
    await checkpoint.rejects(coreCall({ value: '' }), /value is required/, 'Owner business validation runs inside its actual Worker')
    await core.close()
    core = await startCore({ credential: 'local', controlUrl: control.url, businessUrl: service.url, nodeId: node.nodeId, nodeCredential: node.credential, dataDir: join(root, 'published-core'), heartbeatMs: 20, telemetryFlushMs: 20 })
    for (const version of ['1.0.0', '2.0.0']) {
      const releases: ReleaseManifest[] = []
      for (const role of ['client', 'server'] as const) {
        const componentId = role === 'client' ? 'owner-delivery-client' : 'owner-delivery-service'
        const output = join(root, componentId + '-' + version + '.json')
        const build = await exec(process.execPath, ['--import', 'tsx', 'engineering/release/build/package.ts', '--plugin', packModule, '--export', role === 'client' ? 'packOwnerClient' : 'packOwnerService', '--version', version, '--out', output])
        checkpoint.equal(JSON.parse(build.stdout.trim()).componentId, componentId)
        const env = { ...process.env, ICODE_RELEASE_PUBLISH: '0', ICODE_RELEASE_DIR: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'archive') }
        await exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', version, output, componentId], { env })
        const release = JSON.parse(await readFile(join(root, 'releases', componentId, version, 'manifest.json'), 'utf8')) as ReleaseManifest
        checkpoint.equal(release.publisher, 'Ordinary Owner')
        checkpoint.equal(release.businessScope, undefined)
        checkpoint.deepEqual(release.dependencies, [])
        checkpoint.equal(release.sha256, sha256(await readFile(output)), 'publisher preserves the actual build bytes')
        releases.push(release)
      }
      const change = await post<StoredDeploymentPreview>('/api/deployments/preview', { nodeIds: [], targets: [{ componentId: releases[1]!.componentId, version }] }, session.accessToken)
      await post(`/api/deployments/${change.id}/start`, {}, session.accessToken)
      const ready = await waitFor(change.id, change => change.hosts.every(host => host.phase === 'completed'))
      const release = { ...releases[0]!, artifact: signedArchiveUrl(archive.options.artifactArchiveOrigin, archive.options.artifactArchiveSigningKey, `/artifacts/sha256/${releases[0]!.sha256}`) }
      const apply = (input: ReleaseManifest) => requestJson(`http://127.0.0.1:${core.port}/api/bundles/release`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify(input) })
      if (version === '1.0.0') {
        await checkpoint.rejects(apply({ ...release, dependencies: [{ componentId: 'owner-delivery-service', range: compatibleDependencyRange(version), host: 'service' }] }), /dependencies do not match/)
      }
      await apply(release)
      checkpoint.deepEqual(await coreCall({ value: 'published' }), { value: 'published', version, componentId: 'owner-delivery-client' })
      checkpoint.deepEqual(await requestJson(service.url + '/components/owner-delivery-service/call', { method: 'POST', headers: { authorization: 'Bearer business', 'content-type': 'application/json' }, body: JSON.stringify({ input: { value: 'published' } }) }), { value: 'published', version, componentId: 'owner-delivery-service' })
      const observedTrace = await waitForTraceOperation(async () => (await get<TelemetryRecord[]>('/api/telemetry')).filter(record => record.attributes?.version === version), { name: 'owner.deliver', componentId: 'owner-delivery-client', status: 'ok' })
      checkpoint.equal(observedTrace.version, version)
      checkpoint.equal(observedTrace.attributes?.['release.id'], 'owner-delivery-client@' + version)
      if (version === '2.0.0') deliveryRecords = (await get<TelemetryRecord[]>('/api/telemetry')).filter(record => record.operationId === observedTrace.operationId)
      checkpoint.ok(ready.hosts.filter(host => ready.plan.hosts.find(item => item.nodeId === host.nodeId)!.components.some(item => item.change)).every(host => Object.entries(host.receipt!.installations).filter(([id]) => id.startsWith('owner-delivery-')).every(([, installation]) => installation?.version === version)))
    }
  } finally { await core.close(); await control.close(); await service.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
  })
}))

flowTest('Owner pack inputs reject invalid exports, renamed builds and unsafe files before development extraction', { category: 'business' }, async flow => withOwnerSource(async (packModule, source) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-owner-pack-validation-'))
  const traced = processTrace(flow, root, { name: 'release.publish.component', terminal: 'error', checkpoints: {
    rejected: { event: 'operation.failed', attributes: { name: 'release.publish.component' } },
  } })
  await traced.operation.checkpoint('rejected', async (assert: Assertions) => {
  const checkpoint: Assertions = assert
  try {
    await checkpoint.rejects(packPlugin({ module: resolve('business/tests/fixtures/owner-delivery/pack.ts'), exportName: 'packOwnerClient' }, '1.0.0', join(root, 'unregistered.json')), /outside a registered source root/)
    await checkpoint.rejects(packPlugin({ module: packModule, exportName: 'missing' }, '1.0.0', join(root, 'missing.json')), /export is not a function/)
    await mkdir(join(source, 'src'))
    const module = join(source, 'src/invalid.mjs')
    const fixture = (manifest: unknown, files: unknown) => writeFile(module, `import {writeFile} from 'node:fs/promises'; export async function pack(version, file) {await writeFile(file, ${JSON.stringify(JSON.stringify({ manifest, files }))})}`)
    const base = { id: 'independent-owner', version: '1.0.0', hostApi: '4', business: 'business.js', contract: 'contract.js' }
    await fixture({ ...base, version: '2.0.0' }, { 'business.js': '', 'contract.js': '' })
    await checkpoint.rejects(packPlugin({ module, exportName: 'pack' }, '1.0.0', join(root, 'wrong.json')), /identity/)
    await fixture(base, { 'business.js': '', 'contract.js': '', '../escaped': 'outside' })
    await checkpoint.rejects(packPlugin({ module, exportName: 'pack' }, '1.0.0', join(root, 'unsafe.json')), /files must be/)
    const packed = await packPlugin({ module: packModule, exportName: 'packOwnerClient' }, '1.0.0', join(root, 'valid.json'))
    checkpoint.equal(JSON.parse(await readFile(packed.file, 'utf8')).manifest.sourceKind, 'teams')
    await checkpoint.rejects(exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', '2.0.0', packed.file, 'owner-delivery-client'], { env: { ...traced.env, ICODE_RELEASE_PUBLISH: '0', ICODE_RELEASE_DIR: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'archive') } }), /publication identity must match/)
    await traced.collect()
    await checkpoint.rejects(access(join(root, 'releases')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', 'rejected identity does not publish a catalog entry')
  } finally { await rm(root, { recursive: true, force: true }) }
  })
}))

caseTest('component publisher rejects obsolete business scope input before touching artifacts', { category: 'unit', reason: 'Checks the real CLI argument boundary without publishing.' }, async () => {
  await checkpoint.rejects(exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only'], { env: { ...process.env, ICODE_RELEASE_BUSINESS_SCOPE: '{}' } }), /no longer supported/)
})

caseTest('all database plugins install and restore together on a single Service host', {
  category: 'unit', reason: 'Verifies packaging, provisioning and host lifecycle, without invoking business operations.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'database-plugins-'))
  const previous = process.env.ICODE_BUSINESS_CALL_TOKEN
  process.env.ICODE_BUSINESS_CALL_TOKEN = 'test-business-call'
  try {
    const { plugins, publicKey } = await packDatabasePlugins(root)
    const postgres = await singleAccountFixture()
    try {
      const legacy = await singleAccountFixture()
      try {
        const source = new URL(testPgOptions().url)
        source.pathname = '/' + legacy.name
        await migrateDataPlatformSchema(source.href)
        await legacy.admin.query(`insert into sessions (tenant, external_session_id, user_id, content_hash)
          values ('default', 'before-upgrade', 'owner', 'content')`)
        await legacy.admin.query(`grant usage on schema public to "${legacy.name}"`)
        await legacy.admin.query(`grant select on all tables in schema public to "${legacy.name}"`)
        const imported = await importAnalyticsHistory({ sourceUrl: legacy.pg.url, targetUrl: postgres.pg.url })
        checkpoint.equal(imported.counts.sessions, 1)
      } finally { await legacy.close() }
      const mysql = process.env.ICODE_TEST_ALL_PLUGINS_MYSQL_URL
      const databases = { postgres: postgres.pg.url, sqlite: 'sqlite://' + join(root, 'teams.db'), ...(mysql ? { mysql } : {}) }
      for (const [dialect, url] of Object.entries(databases)) {
        for (const phase of ['install', 'restore']) {
          const app = await createBusinessHost({
            dataDir: join(root, dialect), token: 'management', callToken: 'test-business-call', authorizerComponentId: 'account-access-server',
            publicKey, githubApp: { tokenEncryptionKey: 'a'.repeat(64) }, pg: { url },
          })
          try {
            const headers = { 'content-type': 'application/json', authorization: 'Bearer management' }
            if (phase === 'install') {
              for (const plugin of plugins) {
                const response = await fetch(app.url + '/components/apply', { method: 'POST', headers, body: JSON.stringify(plugin) })
                checkpoint.equal(response.status, 200, dialect + ' ' + plugin.release.componentId + ' ' + await response.text())
              }
            }
            const health = await (await fetch(app.url + '/health', { headers })).json()
            checkpoint.equal(health.database.dialect, dialect)
            checkpoint.equal(health.database.reachable, true)
            checkpoint.equal(health.hostLock.held, true)
            const installed: { id: string; health: string; version: string }[] = await (await fetch(app.url + '/components', { headers })).json()
            checkpoint.equal(installed.length, plugins.length)
            const snapshot = await (await fetch(app.url + '/components/data-platform-server/snapshot', { headers })).json()
            checkpoint.equal(snapshot.analytics.state, 'configured')
            checkpoint.equal(snapshot.sharedSessions.state, 'ready')
            checkpoint.equal(snapshot.counts.sessions, dialect === 'postgres' ? 1 : 0)
            for (const { release } of plugins) {
              const component = installed.find(item => item.id === release.componentId)
              checkpoint.equal(component?.health, 'healthy', dialect + ' ' + phase + ' ' + release.componentId)
              checkpoint.equal(component?.version, release.version)
            }
          } finally { await app.close() }
        }
      }
    } finally { await postgres.close() }
  } finally {
    if (previous === undefined) delete process.env.ICODE_BUSINESS_CALL_TOKEN
    else process.env.ICODE_BUSINESS_CALL_TOKEN = previous
    await rm(root, { recursive: true, force: true })
  }
})
