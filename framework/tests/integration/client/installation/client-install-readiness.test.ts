// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { localOperation } from '../../../../../operations/tests/support/applications/deployment/local-operation-flow.js'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { verifyInstalled } from '../../../../client/installation/src/client-install.js'
import { captureRollbackBaseline, checkLegacyRollbackPlan, observeRollbackReadiness, verifyRollbackBaseline } from '../../../../client/installation/src/install-rollback.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

flowTest('install verification rejects stale or wrong independently versioned services before accepting Core readiness', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-component-readiness-'))
  const health = {
    daemon: { componentId: 'client-daemon', service: 'daemon', version: '2.1.0-test.1', status: 'healthy' },
    gateway: { componentId: 'client-web-gateway', service: 'gateway', version: '4.1.0-test.1', status: 'healthy' },
  }
  let coreCalls = 0, startupCalls = 0
  let startupHealth = 'pending'
  const received: Array<{ service: string; path: string | undefined; authorization: string | undefined }> = []
  const servers = ['daemon', 'gateway', 'core'].map(service => createServer((request, response) => {
    received.push({ service, path: request.url, authorization: request.headers.authorization })
    response.setHeader('content-type', 'application/json')
    if (service === 'core') {
      coreCalls++
      response.statusCode = 503
      response.end('{}')
    } else if (service === 'daemon' && request.url === '/api/state') {
      startupCalls++
      response.end(JSON.stringify({ components: [{ id: 'client-core', version: '3.1.0-test.1', health: startupHealth === 'pending' && startupCalls >= 3 ? 'healthy' : startupHealth }] }))
    } else {
      response.end(JSON.stringify(health[service as 'daemon' | 'gateway']))
    }
  }))
  try {
    const ports: number[] = []
    for (const server of servers) {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      ports.push((server.address() as { port: number }).port)
    }
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'state/client.env'), `ICODE_DAEMON_PORT=${ports[0]}\nICODE_UI_PORT=${ports[1]}\nICODE_CORE_PORT=${ports[2]}\nICODE_LOCAL_CREDENTIAL=local-test\n`)
    const plan = { artifacts: [{ componentId: 'client-daemon', version: '2.1.0-test.1' }, { componentId: 'client-web-gateway', version: '4.1.0-test.1' }, { componentId: 'client-core', version: '3.1.0-test.1' }] } as Parameters<typeof verifyInstalled>[0]
    const verifyRequests = (assert: Assertions, from: number) => {
      for (const item of received.slice(from)) {
        if (item.service === 'daemon' && item.path === '/api/state') assert.equal(item.authorization, 'Bearer local-test')
        else if (item.service !== 'core') assert.equal(item.path, '/health')
      }
    }
    for (const service of ['daemon', 'gateway'] as const) {
      for (const [field, bad] of [['version', '3.0.0'], ['service', 'unrelated'], ['componentId', 'client-core'], ['status', 'unhealthy']] as const) {
        const original = health[service][field]
        health[service][field] = bad
        const from = received.length
        await localOperation(flow, root, 'client.installation.verify', 'error', async (assert: Assertions) => {
          await assert.rejects(verifyInstalled(plan, root), new RegExp(`${service === 'daemon' ? 'client-daemon' : 'client-web-gateway'} ${service} version or health mismatch`))
          assert.equal(coreCalls, 0); verifyRequests(assert, from)
        }, { service, matched: false }, 'client.installation.service_checked')
        health[service][field] = original
      }
    }
    let from = received.length
    await localOperation(flow, root, 'client.installation.verify', 'error', async (assert: Assertions) => {
      await assert.rejects(verifyInstalled(plan, root), /client readiness failed \(503\)/)
      assert.equal(coreCalls, 1, 'matching independent service versions proceed to the real Core readiness request')
      assert.equal(startupCalls, 3, 'Core readiness waits for the explicit pending startup state')
      verifyRequests(assert, from)
    }, { statusCode: 503 }, 'client.installation.core_readiness')
    startupHealth = 'critical'
    from = received.length
    await localOperation(flow, root, 'client.installation.verify', 'error', async (assert: Assertions) => {
      await assert.rejects(verifyInstalled(plan, root), /Core startup failed: critical/)
      assert.equal(coreCalls, 1, 'a failed startup is not treated as pending or retried')
      verifyRequests(assert, from)
    }, { health: 'critical', 'target.version': '3.1.0-test.1' }, 'client.installation.startup_checked')
  } finally {
    for (const server of servers) await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})

async function rollbackFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-rollback-baseline-'))), previous = join(root, 'base-previous')
  const savedProfile = process.env.ICODE_PROFILE
  process.env.ICODE_PROFILE = 'test'
  const versions = { 'client-daemon': '2.1.0-test.1', 'client-web-gateway': '4.1.0-test.1', 'client-core': '3.1.0-test.1' }
  const runtime = { coreVersion: versions['client-core'], coreStatus: 200, malformed: false }
  const requests: Array<{ service: string; path?: string; authorization?: string }> = []
  const servers = ['daemon', 'gateway', 'core'].map(service => createServer((request, response) => {
    requests.push({ service, path: request.url, authorization: request.headers.authorization })
    response.setHeader('content-type', 'application/json')
    if (service === 'core') {
      response.statusCode = runtime.coreStatus
      response.end(runtime.malformed ? '{invalid' : JSON.stringify({ components: [
        { id: 'client-core', version: runtime.coreVersion, health: 'healthy' },
        { id: 'installed-plugin', version: '5.1.0', health: 'healthy' },
      ] }))
    } else if (request.url === '/api/state') response.end(JSON.stringify({ components: [{ id: 'client-core', version: runtime.coreVersion, health: 'healthy' }] }))
    else response.end(JSON.stringify({ componentId: service === 'daemon' ? 'client-daemon' : 'client-web-gateway', service,
      version: service === 'daemon' ? versions['client-daemon'] : versions['client-web-gateway'], status: 'healthy' }))
  }))
  for (const server of servers) await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const ports = servers.map(server => (server.address() as { port: number }).port)
  for (const name of ['app', 'runtime', 'state']) await mkdir(join(root, name))
  await mkdir(join(previous, 'management-runtime'), { recursive: true })
  await writeFile(join(root, 'app', 'entry.js'), 'original application bytes')
  await writeFile(join(root, 'runtime', 'node'), 'original installed runtime bytes')
  await writeFile(join(previous, 'rollback-install.js'), 'verified recovery helper bytes')
  await writeFile(join(previous, 'management-runtime', 'node.exe'), 'verified management runtime bytes')
  await writeFile(join(root, 'state', 'client.env'), `ICODE_DAEMON_PORT=${ports[0]}\nICODE_UI_PORT=${ports[1]}\nICODE_CORE_PORT=${ports[2]}\nICODE_LOCAL_CREDENTIAL=original-local-credential\n`)
  const native = JSON.stringify([{ enabled: true, current: { manifest: { id: 'installed-plugin', version: '5.1.0', hostApi: '6', dependencies: [] } } }])
  const platform = { schema: 1, components: clientPlatformIds.map(componentId => ({ componentId,
    version: versions[componentId as keyof typeof versions] ?? '1.0.0', sha256: 'a'.repeat(64) })) }
  await writeFile(join(root, 'state', 'native-inventory.json'), native)
  await writeFile(join(root, 'state', 'platform-components.json'), JSON.stringify(platform))
  const owner = process.platform === 'win32' ? /"(S-1-[0-9-]+)"/.exec((await promisify(execFile)('whoami.exe', ['/user', '/fo', 'csv', '/nh'])).stdout)![1]! : String(process.getuid!())
  const binding = { schemaVersion: 1, root, profile: 'test', platform: process.platform, scope: 'user', owner,
    serviceDirectory: join(root, 'services'), commandPath: join(root, 'commands', 'icode-teams') }
  await writeFile(join(root, 'state', 'client-management.json'), JSON.stringify(binding))
  await writeFile(join(root, 'state', 'platform.json'), JSON.stringify({ currentVersion: versions['client-core'], currentPath: 'original-selected-core' }))
  const failed = JSON.stringify({ current: { phase: 'failed', error: 'original failed target', target: { id: 'b'.repeat(64), revision: 7 } }, protectedComponentIds: ['client-core'] })
  await writeFile(join(root, 'state', 'client-update.json'), failed)
  await writeFile(join(root, 'state', 'install-plan.json'), 'historical bootstrap plan is not the actual installed inventory')
  const descriptor = { url: 'http://127.0.0.1:1/artifact', size: 1, sha256: 'a'.repeat(64) }
  const content = { schemaVersion: 2, catalogRevision: 'c'.repeat(64), environment: 'test', platform: `${process.platform}-${process.arch}`, version: '9.0.0',
    artifacts: clientPlatformIds.map(componentId => ({ componentId, version: '9.0.0', type: 'platform', dependencies: [], ...descriptor })),
    reinstallBaseline: sha256(Buffer.concat([Buffer.from(native), Buffer.from(JSON.stringify(platform)), Buffer.from('[]')])),
    transport: { app: { fileName: 'app.zip', ...descriptor }, node: { fileName: 'runtime.zip', version: process.versions.node, ...descriptor } } }
  const plan = { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }, planFile = join(root, 'plan.json')
  await writeFile(planFile, JSON.stringify(plan))
  await cp(join(root, 'app'), join(previous, 'app'), { recursive: true })
  await cp(join(root, 'runtime'), join(previous, 'runtime'), { recursive: true })
  const file = join(previous, 'rollback-baseline.json')
  return { root, previous, plan, planFile, file, runtime, requests, failed, binding,
    snapshot: async () => JSON.parse(await readFile(file, 'utf8')),
    backup: async () => { await cp(join(root, 'state'), join(previous, 'state'), { recursive: true }); await captureRollbackBaseline(planFile, root, previous) },
    closeServers: async () => { for (const server of servers) if (server.listening) await closeTestServer(server) },
    async close() {
      for (const server of servers) if (server.listening) await closeTestServer(server)
      if (savedProfile === undefined) delete process.env.ICODE_PROFILE; else process.env.ICODE_PROFILE = savedProfile
      await rm(root, { recursive: true, force: true })
    } }
}

caseTest('installer rollback freezes actual installed membership instead of a stale bootstrap plan and retains failed update history', {
  category: 'unit', reason: 'Exercises the production rollback snapshot against real local HTTP readiness and immutable filesystem bytes, without installing services.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
    checkpoint.equal((await fixture.snapshot()).backedUp, false)
    await fixture.backup()
    const saved = await fixture.snapshot()
    checkpoint.equal(saved.readiness, 'ready')
    checkpoint.equal(saved.backedUp, true)
    checkpoint.equal(saved.references.find((item: { componentId: string }) => item.componentId === 'client-core').version, '3.1.0-test.1')
    checkpoint.equal(saved.references.find((item: { componentId: string }) => item.componentId === 'installed-plugin').version, '5.1.0')
    checkpoint.ok(saved.references.every((item: { version: string }) => item.version !== '9.0.0'))
    checkpoint.equal((await verifyRollbackBaseline(fixture.file, fixture.root, 'backup')).installationHealthy, false)
    checkpoint.equal((await verifyRollbackBaseline(fixture.file, fixture.root, 'files')).installationHealthy, false)
    checkpoint.equal((await verifyRollbackBaseline(fixture.file, fixture.root, 'readiness')).installationHealthy, true)
    checkpoint.equal(await readFile(join(fixture.root, 'state', 'client-update.json'), 'utf8'), fixture.failed)
    checkpoint.equal(await readFile(join(fixture.previous, 'state', 'client-update.json'), 'utf8'), fixture.failed)
    checkpoint.ok(fixture.requests.filter(item => item.path === '/api/state' || item.service === 'core').every(item => item.authorization === 'Bearer original-local-credential'))
  } finally { await fixture.close() }
})

caseTest('installer rollback preserves an independently selected Core and records the original inventory mismatch as not ready', {
  category: 'unit', reason: 'The real Core selector can differ from the platform inventory after a failed switch; backup must preserve both facts without claiming healthy installation.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    const selection = JSON.stringify({ currentVersion: '3.2.0-test.9', currentPath: 'independently-selected-core', selectionPending: true })
    await writeFile(join(fixture.root, 'state', 'platform.json'), selection)
    fixture.runtime.coreVersion = '3.2.0-test.9'
    await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
    await fixture.backup()
    checkpoint.equal((await fixture.snapshot()).readiness, 'not-ready')
    checkpoint.equal((await verifyRollbackBaseline(fixture.file, fixture.root, 'readiness')).installationHealthy, false)
    checkpoint.equal(await readFile(join(fixture.previous, 'state', 'platform.json'), 'utf8'), selection)
    await verifyRollbackBaseline(fixture.file, fixture.root, 'files')
    await writeFile(join(fixture.root, 'state', 'platform.json'), JSON.stringify({ currentVersion: '3.1.0-test.1' }))
    await checkpoint.rejects(verifyRollbackBaseline(fixture.file, fixture.root, 'files'), /restored state differs/)
  } finally { await fixture.close() }
})

caseTest('installer rollback rejects damaged backup bytes before restoration and leaves the live installation untouched', {
  category: 'unit', reason: 'Calls the production pre-restore backup verifier with genuine module corruption and proves no live byte is replaced.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
    await fixture.backup()
    await writeFile(join(fixture.previous, 'app', 'entry.js'), 'corrupted backup module')
    const live = await readFile(join(fixture.root, 'app', 'entry.js'))
    await checkpoint.rejects(verifyRollbackBaseline(fixture.file, fixture.root, 'backup'), /original app backup differs/)
    checkpoint.deepEqual(await readFile(join(fixture.root, 'app', 'entry.js')), live)
    checkpoint.equal(await readFile(join(fixture.root, 'state', 'client-update.json'), 'utf8'), fixture.failed)
  } finally { await fixture.close() }
})

caseTest('installer rollback preserves ready baseline requirements and refuses a later unhealthy or unauthorized response', {
  category: 'unit', reason: 'The restored ready baseline must still pass real authenticated HTTP readiness; neither an HTTP error nor malformed metadata can become success.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
    await fixture.backup()
    const frozen = await readFile(fixture.file)
    for (const status of [503, 401]) {
      fixture.runtime.coreStatus = status
      await checkpoint.rejects(verifyRollbackBaseline(fixture.file, fixture.root, 'readiness'), new RegExp(`client readiness failed \\(${status}\\)`))
      checkpoint.deepEqual(await readFile(fixture.file), frozen)
    }
    fixture.runtime.coreStatus = 200; fixture.runtime.malformed = true
    await checkpoint.rejects(verifyRollbackBaseline(fixture.file, fixture.root, 'readiness'), SyntaxError)
    fixture.runtime.malformed = false
    checkpoint.equal((await verifyRollbackBaseline(fixture.file, fixture.root, 'readiness')).installationHealthy, true)
  } finally { await fixture.close() }
})

caseTest('installer rollback classifies only measured unready or refused endpoints and rejects authorization or malformed preflight', {
  category: 'unit', reason: 'Exercises the production observation error boundary using real HTTP failures and an actually closed listener, without a catch-all retry or substitute source.',
}, async () => {
  for (const mode of ['unready', 'refused', 'unauthorized', 'malformed'] as const) {
    const fixture = await rollbackFixture()
    try {
      if (mode === 'refused') await fixture.closeServers()
      else if (mode === 'unready') fixture.runtime.coreStatus = 503
      else if (mode === 'unauthorized') fixture.runtime.coreStatus = 401
      else fixture.runtime.malformed = true
      if (mode === 'unready' || mode === 'refused') {
        await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
        checkpoint.equal((await fixture.snapshot()).readiness, 'not-ready')
      } else {
        await checkpoint.rejects(observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous), mode === 'unauthorized' ? /client readiness failed \(401\)/ : SyntaxError)
        await checkpoint.rejects(readFile(fixture.file), { code: 'ENOENT' })
      }
    } finally { await fixture.close() }
  }
})

caseTest('installer rollback resumes an untouched prepared snapshot while switched files remain explicitly ineligible', {
  category: 'unit', reason: 'An interruption before state backup must retain the original prepared record and may only recover while no live tree has been switched.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
    const prepared = await readFile(fixture.file)
    checkpoint.deepEqual((await fixture.snapshot()).ownerBinding, fixture.binding)
    await checkpoint.rejects(captureRollbackBaseline(fixture.planFile, fixture.root, fixture.previous), { code: 'ENOENT' })
    checkpoint.deepEqual(await readFile(fixture.file), prepared, 'an incomplete state backup never replaces the durable prepared record')
    await verifyRollbackBaseline(fixture.file, fixture.root, 'backup')
    await verifyRollbackBaseline(fixture.file, fixture.root, 'files')
    await writeFile(join(fixture.previous, '.data-touched'), '')
    await checkpoint.rejects(verifyRollbackBaseline(fixture.file, fixture.root, 'backup'), /uncommitted rollback snapshot cannot restore switched files/)
    await rm(join(fixture.previous, '.data-touched'))
    await fixture.backup()
    checkpoint.equal((await fixture.snapshot()).backedUp, true)
    checkpoint.equal((await fixture.snapshot()).planId, fixture.plan.planId)
    checkpoint.equal((await fixture.snapshot()).readiness, 'ready')
    checkpoint.deepEqual((await readdir(fixture.previous)).filter(name => name.startsWith('rollback-')), ['rollback-baseline.json', 'rollback-install.js'])
  } finally { await fixture.close() }
})

caseTest('explicit legacy rollback binds one original diagnostic attempt and atomically records unknown readiness without changing failure history', {
  category: 'unit', reason: 'Exercises the production legacy recovery identity checks against an actual pending marker, frozen inventory and original diagnostic plan.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    const diagnostic = join(fixture.root, 'logs', 'client-install', 'attempt-original')
    await mkdir(diagnostic, { recursive: true })
    const planFile = join(diagnostic, 'install-plan.json')
    await writeFile(planFile, JSON.stringify(fixture.plan))
    await writeFile(join(fixture.root, 'base-install.pending'), '')
    await writeFile(join(fixture.previous, '.data-backed-up'), '')
    await cp(join(fixture.root, 'state'), join(fixture.previous, 'state'), { recursive: true })
    checkpoint.equal((await checkLegacyRollbackPlan(planFile, fixture.root, fixture.previous)).valid, true)
    await checkpoint.rejects(checkLegacyRollbackPlan(fixture.planFile, fixture.root, fixture.previous), /original diagnostic attempt plan/)
    const competing = join(fixture.root, 'logs', 'client-install', 'attempt-competing')
    await mkdir(competing)
    await writeFile(join(competing, 'install-plan.json'), JSON.stringify({ ...fixture.plan, planId: 'd'.repeat(64) }))
    await checkpoint.rejects(checkLegacyRollbackPlan(planFile, fixture.root, fixture.previous), /original recovery attempt is ambiguous/)
    await rm(competing, { recursive: true })
    await captureRollbackBaseline(planFile, fixture.root, fixture.previous, true)
    const record = await readFile(fixture.file)
    checkpoint.equal((await fixture.snapshot()).readiness, 'not-recorded')
    checkpoint.equal((await fixture.snapshot()).legacy, true)
    checkpoint.equal((await verifyRollbackBaseline(fixture.file, fixture.root, 'readiness')).installationHealthy, false)
    await verifyRollbackBaseline(fixture.file, fixture.root, 'backup')
    await verifyRollbackBaseline(fixture.file, fixture.root, 'files')
    await checkpoint.rejects(captureRollbackBaseline(planFile, fixture.root, fixture.previous, true), /rollback record already exists/)
    checkpoint.deepEqual(await readFile(fixture.file), record)
    checkpoint.equal(await readFile(join(fixture.root, 'state', 'client-update.json'), 'utf8'), fixture.failed)
    checkpoint.equal((await readdir(fixture.previous)).some(name => name === 'rollback-plan.json'), false, 'plan and baseline are committed as one record')
  } finally { await fixture.close() }
})

caseTest('first installation rollback freezes its prepared management owner without inventing an installed readiness baseline', {
  category: 'unit', reason: 'The interrupted first-install path has no live owner file or inventory and must use the original prepared management transaction binding.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    for (const name of ['app', 'runtime', 'state']) {
      await rm(join(fixture.root, name), { recursive: true })
      await rm(join(fixture.previous, name), { recursive: true, force: true })
    }
    await mkdir(join(fixture.root, 'state'))
    await mkdir(join(fixture.previous, 'management'))
    await writeFile(join(fixture.previous, 'management', 'transaction.json'), JSON.stringify({ binding: fixture.binding }))
    const { planId: _planId, reinstallBaseline: _baseline, ...content } = fixture.plan
    await writeFile(fixture.planFile, JSON.stringify({ ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }))
    await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
    checkpoint.deepEqual((await fixture.snapshot()).ownerBinding, fixture.binding)
    checkpoint.equal((await fixture.snapshot()).readiness, 'not-recorded')
    checkpoint.equal((await fixture.snapshot()).reinstallBaseline, null)
    await verifyRollbackBaseline(fixture.file, fixture.root, 'backup')
    await verifyRollbackBaseline(fixture.file, fixture.root, 'files')
    await fixture.backup()
    checkpoint.deepEqual((await fixture.snapshot()).ownerBinding, fixture.binding)
    checkpoint.equal((await verifyRollbackBaseline(fixture.file, fixture.root, 'readiness')).installationHealthy, false)
    checkpoint.equal(fixture.requests.length, 0, 'a fresh root has no original installation whose health could be claimed')
  } finally { await fixture.close() }
})

caseTest('installer rollback refuses an owner change during backup and preserves the original prepared record', {
  category: 'unit', reason: 'An interrupted snapshot cannot acquire a different installation owner from mutable backup metadata.',
}, async () => {
  const fixture = await rollbackFixture()
  try {
    await observeRollbackReadiness(fixture.planFile, fixture.root, fixture.previous)
    const prepared = await readFile(fixture.file)
    await cp(join(fixture.root, 'state'), join(fixture.previous, 'state'), { recursive: true })
    await writeFile(join(fixture.previous, 'state', 'client-management.json'), JSON.stringify({ ...fixture.binding,
      owner: process.platform === 'win32' ? 'S-1-5-21-1-2-3-1001' : String(Number(fixture.binding.owner) + 1) }))
    await checkpoint.rejects(captureRollbackBaseline(fixture.planFile, fixture.root, fixture.previous), /original rollback owner changed during backup/)
    checkpoint.deepEqual(await readFile(fixture.file), prepared)
    checkpoint.deepEqual((await fixture.snapshot()).ownerBinding, fixture.binding)
    await verifyRollbackBaseline(fixture.file, fixture.root, 'backup')
    checkpoint.deepEqual(JSON.parse(await readFile(join(fixture.root, 'state', 'client-management.json'), 'utf8')), fixture.binding)
  } finally { await fixture.close() }
})
