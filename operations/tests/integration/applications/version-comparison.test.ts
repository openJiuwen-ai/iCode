// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { promotedCatalog } from '../../support/applications/deployment/promoted-catalog.js'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { flowTest, caseTest, checkpoint, type Flow, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { createVersionComparisonRoutes } from '../../../applications/src/routes/version-comparison.js'
import { checkedVersionComparisonOptions } from '../../../applications/src/version-comparison.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { SourceComparisonSnapshot, VersionComparisonOptions, VersionComparisonSnapshot } from '../../../../engineering/release/contracts/version-comparison.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { NodeState } from '../../../devices/contracts/device.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'

const collectedAt = '2026-10-13T08:51:00.000Z'
const artifact = (componentId: string, version: string, character = 'b'): ReleaseManifest => ({ componentId, version,
  hostApi: componentId.endsWith('host') ? 'server-host-v1' : 'component-v1', type: 'platform', artifact: 'component.json', publisher: 'fixture',
  sha256: character.repeat(64), source: { ref: 'main', commit: character.repeat(40), buildNumber: '123' }, builtAt: collectedAt })
const installed = (id: string, version: string, digest?: string): ComponentState => ({ id, version, type: 'platform', health: 'healthy',
  ...(digest ? { installation: { version, digest, artifactSha256: digest, enabled: true } } : {}) })
const snapshot = (releases: ReleaseManifest[]): ReleaseCatalogSnapshot => ({ schemaVersion: 2, revision: 'a'.repeat(64), platform: {}, bootstrap: {}, features: {}, combinations: {},
  releases: Object.fromEntries([...new Set(releases.map(item => item.componentId))].map(id => [id, Object.fromEntries(releases.filter(item => item.componentId === id).map(item => [item.version, item]))])) })
const sourceSnapshot = (release: ReleaseManifest): SourceComparisonSnapshot => ({ schemaVersion: 1, collectedAt, branch: 'main', commit: 'f'.repeat(40), catalogRevision: 'a'.repeat(64),
  components: [{ componentId: release.componentId, baseline: { version: release.version, sha256: release.sha256, commit: release.source!.commit },
    inputSha256: 'e'.repeat(64), baselineInputSha256: 'd'.repeat(64), status: 'changed', changedFiles: ['framework/client/core/src/runtime.ts'] }] })
const listen = async (server: Server) => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${(server.address() as { port: number }).port}` }
const close = (server: Server) => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })

async function fixture(options: VersionComparisonOptions = {}) {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'version-comparison-test', enabled: true, record: value => records.push(value) })
  const state = { catalog: snapshot([artifact('control-host', '1.0.0'), artifact('client-core', '1.0.0')]), catalogError: false, catalogReads: 0,
    servers: [installed('control-host', '1.0.0', 'b'.repeat(64))], nodes: [] as NodeState[] }
  const route = createVersionComparisonRoutes({ currentEnvironment: 'test', options, now: () => Date.parse(collectedAt), observe: telemetry.observe,
    authenticate: async request => { if (request.headers.authorization !== 'Bearer admin') throw new HttpError(403, 'administrator access required'); return { type: 'session', userId: 'admin' } },
    catalog: async () => { state.catalogReads++; if (state.catalogError) throw new Error('catalog transport unavailable'); return structuredClone(state.catalog) },
    serverComponents: async () => structuredClone(state.servers), publicNodes: async () => structuredClone(state.nodes) })
  const server = createServer((request, response) => { void route(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
    response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error.message }))
  }) })
  const url = await listen(server)
  return { state, records, async get(path = '', token = 'admin') {
    const start = records.length
    const response = await fetch(`${url}/api/version-comparison${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) })
    const body = await response.json() as VersionComparisonSnapshot
    await telemetry.flush()
    return { status: response.status, body, operationId: records.slice(start).find(record => record.kind === 'span' && record.name === 'control.version-comparison.request')?.operationId }
  }, async close() { await close(server); await telemetry.shutdown() } }
}

function checkedRequest(flow: Flow, test: Awaited<ReturnType<typeof fixture>>, result: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['get']>>, terminal: 'ok' | 'error' = 'ok') {
  return flow.operation({ name: 'control.version-comparison.request', componentId: 'version-comparison-test', terminal,
    operationId: () => result.operationId, read: () => test.records,
    checkpoints: { result: { event: terminal === 'ok' ? 'control.version-comparison.read' : 'operation.failed' } } })
}

flowTest('version comparison reads immutable releases, complete build-input evidence and selected last-reported clients', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'version-comparison-'))
  const target = artifact('client-core', '1.1.0-test.123', 'c'), sourceFile = join(root, 'source.json')
  await writeFile(sourceFile, JSON.stringify(sourceSnapshot(target)))
  const test = await fixture({ sourceFile })
  try {
    test.state.catalog = snapshot([artifact('control-host', '1.0.0'), artifact('client-core', '1.0.0'), target, artifact('control-cli', '1.2.0')])
    test.state.nodes = [{ id: 'device', userId: 'owner', hostname: 'Test Mac', platform: 'darwin', health: 'offline', lastSeenAt: collectedAt,
      components: [installed('client-core', target.version, target.sha256), installed('client-ui', 'development'), installed('client-daemon', '2.0.0')] }]
    const result = await test.get('?branch=main&nodeId=device')
    await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => {
      check.equal(result.status, 200)
      check.equal(test.state.catalogReads, 1)
      check.equal(result.body.components.length, 9)
      check.equal(result.body.components.find(item => item.componentId === 'client-core')?.latest?.version, target.version)
      check.equal(result.body.components.find(item => item.componentId === 'client-core')?.formal, undefined, 'stable history without promotion is not a production release')
      check.equal(result.body.components.find(item => item.componentId === 'client-core')?.comparison?.status, 'changed')
      check.equal(result.body.components.find(item => item.componentId === 'control-cli')?.role, 'tool')
      check.equal(result.body.source.collectedAt, collectedAt)
      check.equal(result.body.environments.prod.status, 'unconfigured')
      const node = result.body.environments.dev.clients.selected[0]!
      check.equal(node.health, 'offline')
      check.equal(node.lastSeenAt, collectedAt)
      check.equal(node.components.find(item => item.componentId === 'client-core')?.identity, 'artifact-map')
      check.equal(node.components.find(item => item.componentId === 'client-core')?.commit, target.source!.commit)
      check.equal(node.components.find(item => item.componentId === 'client-ui')?.identity, 'development')
      check.equal(node.components.find(item => item.componentId === 'client-daemon')?.identity, 'unknown')
      check.equal(node.components.find(item => item.componentId === 'client-cli')?.identity, 'unreported')
    })
  } finally { await test.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('version comparison production discovery uses promoted releases and never stable naming alone', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'version-comparison-promoted-'))
  const target = artifact('client-core', '1.1.0', 'c')
  const admission = await promotedCatalog(root, snapshot([artifact('client-core', '1.0.0'), target, artifact('client-core', '9.0.0')]), { 'client-core': target.version })
  const test = await fixture()
  try {
    test.state.catalog = admission.catalog
    const result = await test.get()
    await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => {
      check.equal(result.body.components.find(item => item.componentId === 'client-core')?.latest?.version, '9.0.0')
      check.equal(result.body.components.find(item => item.componentId === 'client-core')?.formal?.version, target.version)
    })
    test.state.catalog.withdrawn = [{ componentId: target.componentId, version: target.version, channel: 'prod', at: collectedAt, reason: 'test withdrawal' }]
    const withdrawn = await test.get()
    await checkedRequest(flow, test, withdrawn).checkpoint('result', (check: Assertions) => {
      check.equal(withdrawn.body.components.find(item => item.componentId === 'client-core')?.formal, undefined)
      check.equal(withdrawn.body.catalog.status, 'ready')
    })
  } finally { await test.close(); await admission.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('version comparison keeps environment facts when catalog fails and refuses stale or contradictory source evidence', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'version-comparison-source-')), sourceFile = join(root, 'source.json')
  const release = artifact('client-core', '1.0.0'), valid = sourceSnapshot(release)
  await writeFile(sourceFile, JSON.stringify(valid))
  const test = await fixture({ sourceFile })
  try {
    test.state.catalogError = true
    let result = await test.get()
    await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => {
      check.equal(result.body.catalog.status, 'error')
      check.match(result.body.catalog.message!, /catalog transport/)
      check.equal(result.body.source.status, 'error')
      check.equal(result.body.environments.dev.server.status, 'ready')
      check.equal(result.body.environments.dev.server.components[0]?.version, '1.0.0')
      check.equal(result.body.environments.dev.server.components[0]?.commit, undefined)
    })
    test.state.catalogError = false
    for (const invalid of [{ ...valid, schemaVersion: 2 }, { ...valid, branch: 'another' }, { ...valid, components: [{ ...valid.components[0], status: 'same' }] },
      { ...valid, components: [{ ...valid.components[0], baseline: { ...valid.components[0]!.baseline, sha256: 'f'.repeat(64) } }] }]) {
      await writeFile(sourceFile, JSON.stringify(invalid))
      result = await test.get()
      await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => {
        check.equal(result.body.source.status, 'error')
        check.equal(result.body.source.snapshot, undefined)
        check.equal(result.body.components.every(item => !item.comparison), true)
        check.equal(result.body.catalog.status, 'ready')
      })
    }
    await writeFile(sourceFile, '{broken')
    result = await test.get()
    await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => { check.equal(result.body.source.status, 'error'); check.equal(result.body.catalog.status, 'ready') })
  } finally { await test.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('version comparison enforces administrator access and distinguishes version-only and conflicting artifact reports', { category: 'business' }, async flow => {
  const test = await fixture()
  try {
    const denied = await test.get('', 'member')
    await checkedRequest(flow, test, denied, 'error').checkpoint('result', (check: Assertions) => { check.equal(denied.status, 403); check.equal(test.state.catalogReads, 0) })
    const invalid = await test.get('?nodeId=device&nodeId=device')
    await checkedRequest(flow, test, invalid, 'error').checkpoint('result', (check: Assertions) => { check.equal(invalid.status, 400); check.equal(test.state.catalogReads, 0) })
    test.state.nodes = ['version-only', 'wrong-digest'].map((id, index) => ({ id, userId: 'owner', hostname: id, platform: 'linux', health: 'healthy', lastSeenAt: collectedAt,
      components: [installed('client-core', '1.0.0', index ? 'c'.repeat(64) : undefined)] }))
    const result = await test.get('?nodeId=version-only&nodeId=wrong-digest')
    await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => {
      const nodes = result.body.environments.dev.clients.selected
      check.equal(nodes[0]?.components.find(item => item.componentId === 'client-core')?.identity, 'version-map')
      check.equal(nodes[1]?.components.find(item => item.componentId === 'client-core')?.identity, 'unknown')
      check.equal(nodes[1]?.components.find(item => item.componentId === 'client-core')?.commit, undefined)
      check.match(nodes[1]?.components.find(item => item.componentId === 'client-core')?.message ?? '', /摘要/)
      check.equal(result.body.source.status, 'unconfigured')
    })
  } finally { await test.close() }
})

flowTest('version comparison reads only configured remote endpoints and exposes remote errors without hiding local versions', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'version-comparison-remote-')), tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'fixture-read-token', { mode: 0o600 })
  let redirect = false
  const paths: string[] = []
  const remote = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer fixture-read-token') return response.writeHead(401).end('{}')
    paths.push(request.url!)
    if (redirect) return response.writeHead(302, { location: '/forbidden' }).end()
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/instance') return response.end(JSON.stringify({ purpose: 'prod', channel: 'prod' }))
    if (request.url === '/api/nodes') return response.end('[]')
    if (request.url === '/api/server-overview?view=platform') return response.end(JSON.stringify({ components: [installed('control-host', '1.0.0'),
      { id: 'business-host', version: 'unavailable', type: 'platform', health: 'critical', lastError: 'Business identity endpoint unavailable' }], observedAt: collectedAt, releaseDataReady: false }))
    response.writeHead(404).end('{}')
  })
  const url = await listen(remote), test = await fixture({ otherEnvironment: { purpose: 'prod', url, tokenFile } })
  try {
    const result = await test.get()
    await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => {
      check.equal(result.body.environments.prod.status, 'ready')
      check.equal(result.body.environments.prod.server.components[0]?.identity, 'version-map')
      check.equal(result.body.environments.prod.server.components[1]?.health, 'critical')
      check.match(result.body.environments.prod.server.components[1]?.message ?? '', /Business identity endpoint unavailable/)
      check.deepEqual(paths.sort(), ['/api/instance', '/api/nodes', '/api/server-overview?view=platform'].sort())
    })
    redirect = true
    const failed = await test.get()
    await checkedRequest(flow, test, failed).checkpoint('result', (check: Assertions) => {
      check.equal(failed.body.environments.prod.status, 'error')
      check.equal(failed.body.environments.prod.server.components.length, 0)
      check.equal(failed.body.environments.dev.server.components[0]?.version, '1.0.0')
      check.equal(paths.includes('/forbidden'), false)
    })
  } finally { await test.close(); await close(remote); await rm(root, { recursive: true, force: true }) }
})

flowTest('version comparison preserves runtime failures alongside mapped, conflicting, development and unavailable identities', { category: 'business' }, async flow => {
  const test = await fixture()
  try {
    const examples = [
      { id: 'artifact', version: '1.0.0', digest: 'b'.repeat(64), identity: 'artifact-map', detail: /版本和制品摘要映射/ },
      { id: 'version', version: '1.0.0', digest: undefined, identity: 'version-map', detail: /仅按上报版本映射/ },
      { id: 'conflict', version: '1.0.0', digest: 'c'.repeat(64), identity: 'unknown', detail: /摘要与发布目录不一致/ },
      { id: 'development', version: 'development', digest: undefined, identity: 'development', detail: /开发版本/ },
    ]
    test.state.nodes = examples.map(item => ({ id: item.id, userId: 'owner', hostname: item.id, platform: 'linux', health: 'critical', lastSeenAt: collectedAt,
      components: [{ ...installed('client-core', item.version, item.digest), health: 'critical', lastError: `Core process failed on ${item.id}` }] }))
    test.state.servers[0] = { ...test.state.servers[0]!, health: 'critical', lastError: 'Control runtime failed' }
    const query = '?' + examples.map(item => `nodeId=${item.id}`).join('&')
    const result = await test.get(query)
    await checkedRequest(flow, test, result).checkpoint('result', (check: Assertions) => {
      for (const example of examples) {
        const component = result.body.environments.dev.clients.selected.find(node => node.id === example.id)!.components.find(item => item.componentId === 'client-core')!
        check.equal(component.identity, example.identity)
        check.equal(component.health, 'critical')
        check.ok(component.message!.includes(`Core process failed on ${example.id}`))
        check.match(component.message!, example.detail)
      }
      check.match(result.body.environments.dev.server.components[0]!.message!, /Control runtime failed/)
      check.equal(result.body.environments.dev.server.components[0]!.identity, 'artifact-map')
    })
    test.state.catalogError = true
    const failed = await test.get(query)
    await checkedRequest(flow, test, failed).checkpoint('result', (check: Assertions) => {
      const component = failed.body.environments.dev.server.components[0]!
      check.match(component.message!, /Control runtime failed/)
      check.match(component.message!, /制品目录不可用/)
      check.equal(component.health, 'critical')
      check.equal(component.commit, undefined)
    })
  } finally { await test.close() }
})

caseTest('version comparison rejects incomplete remote configuration and non-origin URLs', { category: 'unit', reason: 'Pure configuration validation without network or filesystem operations.' }, () => {
  checkpoint.doesNotThrow(() => checkedVersionComparisonOptions({ sourceFile: '/private/source.json',
    collector: { url: 'https://collector.example', tokenFile: '/private/collector-token', branch: 'main', intervalMs: 300_000 },
    otherEnvironment: { purpose: 'main', url: 'https://main.example', tokenFile: '/private/main-token' } }))
  for (const value of [{ otherEnvironment: { url: 'https://control.example' } }, { otherEnvironment: { url: 'http://control.example', tokenFile: '/private/token' } },
    { otherEnvironment: { url: 'https://control.example/path', tokenFile: '/private/token' } }, { otherEnvironment: { url: 'https://user:password@control.example', tokenFile: '/private/token' } },
    { sourceFile: 'relative.json' }, { unknownOption: true }]) checkpoint.throws(() => checkedVersionComparisonOptions(value as VersionComparisonOptions))
})
