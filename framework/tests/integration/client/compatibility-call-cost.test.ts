// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { startCore, type CoreRuntime } from '../../../client/core/src/runtime.js'
import { startDaemon, type DaemonRuntime } from '../../../client/daemon/src/runtime.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

const probeManifest = (id: string, version: string, dependencies: FeatureBundleManifest['dependencies']): FeatureBundleManifest =>
  ({ id, version, hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', ...(dependencies ? { dependencies } : {}) })

const writePlugin = async (root: string, origin: string, manifest: FeatureBundleManifest): Promise<{ release: ReleaseManifest; artifact: Buffer }> => {
  const business = `export const version='${manifest.version}';export default ctx=>ctx.provide('${manifest.id}',{version,health:()=>true,call:()=>({ok:true})})`
  const directory = join(root, 'sources', manifest.id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'business.mjs'), business)
  await writeFile(join(directory, 'contract.mjs'), 'export {}')
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  const artifact = Buffer.from(JSON.stringify({ manifest, files: { 'business.mjs': business, 'contract.mjs': 'export {}' } }))
  return { release: { componentId: manifest.id, version: manifest.version, hostApi: manifest.hostApi, dependencies: manifest.dependencies, artifact: `${origin}/plugins/${manifest.id}`, sha256: sha256(artifact), publisher: 'test' }, artifact }
}

caseTest('installedManifest reads the live installed manifest without cloning and tracks inventory updates', { category: 'unit', reason: 'The per-call compatibility check reads one manifest per lookup; its accessor must track inventory commits without paying the full installed() clone.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-installed-manifest-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'installed-manifest', emit: () => {} })
  telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5_000)
  const install = async (manifest: FeatureBundleManifest) => {
    const directory = join(root, 'apply', manifest.id)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'business.mjs'), `export const version='${manifest.version}';export default ctx=>ctx.provide('${manifest.id}',{version,health:()=>true,call:()=>({ok:true})})`)
    await writeFile(join(directory, 'contract.mjs'), 'export {}')
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await host.apply(manifest, directory)
  }
  try {
    await host.restore()
    await install(probeManifest('cost-probe', '1.0.0', [{ componentId: 'needs-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }]))
    const installed = host.installed()
    checkpoint.equal(installed.length, 1)
    checkpoint.deepEqual(host.installedManifest('cost-probe'), installed[0]!.current.manifest)
    checkpoint.equal(host.installedManifest('cost-probe')?.dependencies?.length, 1, 'the compatibility check needs the declared service dependencies')
    checkpoint.equal(host.installedManifest('missing-probe'), undefined)
    await install(probeManifest('cost-probe', '2.0.0', undefined))
    checkpoint.equal(host.installedManifest('cost-probe')?.version, '2.0.0', 'the accessor follows inventory commits instead of caching stale manifests')
    checkpoint.deepEqual(host.installedManifest('cost-probe')?.dependencies ?? [], [], 'the compatibility loop sees no service dependencies after the upgrade')
  } finally {
    await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('installed-layout business calls keep compatibility enforcement without touching the cloning inventory accessor', { category: 'unit', reason: 'Every business call previously cloned the whole plugin inventory once per component (per-call full clones behind the measured main-thread stall); the guard pins the cloning accessor out of the per-call compatibility path while the 503/200 enforcement contract stays intact.', timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-compat-cost-'))
  const dataDir = join(root, 'state')
  const artifacts = new Map<string, Buffer>()
  const control = createServer((req, res) => {
    if (req.url?.startsWith('/plugins/') && artifacts.has(req.url)) { res.end(artifacts.get(req.url)); return }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ operations: [], serviceInstallations: {}, desired: [] }))
  })
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(control.address() as { port: number }).port}`
  const envKeys = ['ICODE_INSTALL_ROOT', 'ICODE_DATA_DIR', 'ICODE_COMPONENT_VERSION']
  const before = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  let core: CoreRuntime | undefined
  let daemon: DaemonRuntime | undefined
  const call = async (id: string) => {
    const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${id}/call`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify({}) })
    return { status: response.status, body: await response.json() as { error?: string; result?: unknown } }
  }
  try {
    await installClientPlatformFixture(dataDir)
    core = await startCore({ credential: 'local', dataDir, recordTelemetry: () => {} })
    for (const manifest of [
      probeManifest('compat-gated', '1.0.0', [{ componentId: 'needs-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }]),
      probeManifest('compat-bridge', '1.0.0', [{ componentId: 'compat-gated', range: '>=1.0.0 <2.0.0-0', optional: true }]),
      probeManifest('compat-consumer', '1.0.0', [{ componentId: 'compat-bridge', range: '>=1.0.0 <2.0.0-0' }]),
      probeManifest('compat-free', '1.0.0', []),
    ]) {
      const { release, artifact } = await writePlugin(root, origin, manifest)
      artifacts.set(`/plugins/${manifest.id}`, artifact)
      const applied: Response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/release`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify(release) })
      checkpoint.equal(applied.status, 200, await applied.text())
    }
    await core.close()
    core = undefined
    Object.assign(process.env, { ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: dataDir, ICODE_COMPONENT_VERSION: '2.0.0' })
    core = await startCore({ credential: 'local', dataDir, supervised: true, controlUrl: origin, nodeId: 'cost-client', nodeCredential: 'node', heartbeatMs: 60_000, recordTelemetry: () => {} })
    daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'local', dataDir, serverUrl: origin, nodeId: 'cost-client', nodeCredential: 'node', heartbeatMs: 60_000 })

    checkpoint.equal((await call('compat-free')).status, 200, 'unaffected plugins stay callable in the installed layout')
    const gated = await call('compat-gated')
    checkpoint.equal(gated.status, 503)
    checkpoint.match(gated.body.error ?? '', /needs-server/, 'an unsatisfied required service dependency still blocks the call')

    const originalInstalled = BundleHost.prototype.installed
    let clones = 0
    BundleHost.prototype.installed = function countInstalled() { clones++; return originalInstalled.call(this) }
    try {
      for (let index = 0; index < 8; index++) checkpoint.equal((await call('compat-free')).status, 200)
      for (let index = 0; index < 4; index++) checkpoint.equal((await call('compat-gated')).status, 503)
    } finally { BundleHost.prototype.installed = originalInstalled }
    checkpoint.equal(clones, 0, 'business calls must read manifests directly; the whole-inventory clone stays off the per-call path')
    const blocked = await call('compat-consumer')
    checkpoint.equal(blocked.status, 503)
    checkpoint.match(blocked.body.error ?? '', /compat-gated requires running service needs-server/)
    const disabled = await fetch(`http://127.0.0.1:${core.port}/api/bundles/compat-gated/disable`, { method: 'POST', headers: { authorization: 'Bearer local' } })
    checkpoint.equal(disabled.status, 200)
    const { components } = await disabled.json() as { components: Array<{ id: string; health: string }> }
    checkpoint.equal(components.find(item => item.id === 'compat-gated')?.health, 'offline')
    for (const id of ['compat-bridge', 'compat-consumer']) {
      checkpoint.equal(components.find(item => item.id === id)?.health, 'healthy')
      checkpoint.equal((await call(id)).status, 200)
    }
  } finally {
    await daemon?.close({ preserveCore: true })
    await core?.close()
    await closeTestServer(control)
    for (const key of envKeys) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key] }
    await rm(root, { recursive: true, force: true })
  }
})

for (const outcome of ['ready', 'missing', 'failed', 'omitted', 'timeout'] as const) {
caseTest(`initial shared service discovery preserves explicit failures: ${outcome}`, {
  category: 'unit', reason: 'Real installed Core holds its first Control heartbeat while compatibility-gated and independent calls run; confirmed absence, rejected discovery, omitted facts and a stalled response must not remain startup-pending.', timeout: 35_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-service-discovery-'))
  const dataDir = join(root, 'state')
  let release!: () => void, heartbeatSeen!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const observed = new Promise<void>(resolve => { heartbeatSeen = resolve })
  const artifacts = new Map<string, Buffer>()
  const control = createServer((request, response) => {
    if (request.url?.startsWith('/plugins/') && artifacts.has(request.url)) { response.end(artifacts.get(request.url)); return }
    request.resume()
    response.setHeader('content-type', 'application/json')
    if (request.url !== '/api/node/heartbeat') { response.end('{}'); return }
    heartbeatSeen()
    void held.then(() => {
      if (response.destroyed) return
      if (outcome === 'failed') { response.writeHead(503).end('{"error":"discovery rejected"}'); return }
      response.end(JSON.stringify({ desired: [], operations: [], ...(outcome === 'omitted' ? {} : { serviceInstallations: outcome === 'ready'
        ? { 'needs-server': { version: '1.0.0', digest: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), enabled: true } } : {} }) }))
    })
  })
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(control.address() as { port: number }).port}`
  const keys = ['ICODE_INSTALL_ROOT', 'ICODE_DATA_DIR', 'ICODE_COMPONENT_VERSION']
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  let core: CoreRuntime | undefined
  let daemon: DaemonRuntime | undefined
  const eventAbort = new AbortController()
  let failureNotice: Promise<string> | undefined
  const call = async (id: string, credential = 'local') => {
    const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${id}/call`, {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: '{}',
    })
    return { status: response.status, body: await response.json() as { code?: string; error?: string; result?: unknown } }
  }
  try {
    await installClientPlatformFixture(dataDir)
    core = await startCore({ credential: 'local', dataDir, recordTelemetry: () => {} })
    for (const manifest of [probeManifest('discovery-gated', '1.0.0', [{ componentId: 'needs-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }]), probeManifest('discovery-free', '1.0.0', [])]) {
      const { release: selected, artifact } = await writePlugin(root, origin, manifest)
      artifacts.set(`/plugins/${manifest.id}`, artifact)
      const applied: Response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/release`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify(selected) })
      checkpoint.equal(applied.status, 200, await applied.text())
    }
    await core.close(); core = undefined
    Object.assign(process.env, { ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: dataDir, ICODE_COMPONENT_VERSION: '2.0.0' })
    core = await startCore({ credential: 'local', dataDir, supervised: true, controlUrl: origin, nodeId: 'discovery-client', nodeCredential: 'node', heartbeatMs: 60_000, recordTelemetry: () => {} })
    daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'local', dataDir, serverUrl: origin, nodeId: 'discovery-client', nodeCredential: 'node', heartbeatMs: 60_000 })
    await observed
    if (outcome === 'failed' || outcome === 'timeout') {
      const events = await fetch(`http://127.0.0.1:${core.port}/api/bundles/events`, { headers: { authorization: 'Bearer local' }, signal: AbortSignal.any([eventAbort.signal, AbortSignal.timeout(25_000)]) })
      failureNotice = (async () => {
        let text = ''
        for await (const bytes of events.body!) { text += Buffer.from(bytes).toString(); if (text.includes('event: platform')) return text }
        throw new Error('Core closed without publishing the discovery failure')
      })()
      void failureNotice.catch(() => {})
    }
    const pending = await call('discovery-gated')
    checkpoint.equal(pending.status, 503)
    checkpoint.equal(pending.body.code, 'core-starting')
    checkpoint.equal((await call('discovery-free')).status, 200, 'discovery does not pause independent calls')
    checkpoint.equal((await call('discovery-gated', 'wrong')).status, 401)
    if (outcome !== 'timeout') release()
    const deadline = Date.now() + 20_000
    let settled: Awaited<ReturnType<typeof call>>
    for (;;) {
      settled = await call('discovery-gated')
      if (settled.body.code !== 'core-starting') break
      checkpoint.ok(Date.now() < deadline, 'initial discovery must finish or fail within its request budget')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    checkpoint.equal(settled.status, outcome === 'ready' ? 200 : 503)
    if (outcome === 'ready') checkpoint.deepEqual(settled.body.result, { ok: true })
    else checkpoint.match(settled.body.error ?? '', /requires running service needs-server/)
    if (failureNotice) checkpoint.match(await failureNotice, /event: platform/, 'initial connection failures must wake waiting browser identity')
  } finally {
    release()
    eventAbort.abort()
    await failureNotice?.catch(() => {})
    await daemon?.close({ preserveCore: true })
    await core?.close()
    await closeTestServer(control)
    for (const key of keys) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key] }
    await rm(root, { recursive: true, force: true })
  }
})
}
