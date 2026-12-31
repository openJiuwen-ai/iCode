// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createControlOverview } from '../../../src/assembly/overview.js'
import type { ControlContext } from '../../../src/assembly/context.js'
import { createOverviewApplication } from '../../support/overview-application.js'
import { businessRuntimeIdentity } from '../../../../engineering/tests/support/release/business-runtime-identity.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { CatalogSelection } from '../../../../engineering/release/src/npm-release-catalog.js'
import type { DependencyGraphSnapshot } from '../../../../operations/applications/src/dependency-graph.js'
import type { VersionComparisonSnapshot } from '../../../../engineering/release/contracts/version-comparison.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { assertTraceOperation } from '../../../../engineering/testing/trace.js'

caseTest('platform overview and version comparison retain Control identity across Business failures without querying plugin inventory', {
  category: 'trace-contract', reason: 'Uses real authenticated Control HTTP routes and Trace to verify independent Host observations and the version-comparison production wiring.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-overview-')), records: TelemetryRecord[] = []
  const previousIdentity = { version: process.env.ICODE_COMPONENT_VERSION, sha256: process.env.ICODE_COMPONENT_SHA256 }
  process.env.ICODE_COMPONENT_VERSION = '1.0.0'; process.env.ICODE_COMPONENT_SHA256 = 'a'.repeat(64)
  let plugins = 0, catalogs = 0, identityFails = true
  let control: Awaited<ReturnType<typeof createOverviewApplication>> | undefined
  try {
    control = await createOverviewApplication({ host: '127.0.0.1', port: 0, dataFile: join(root, 'control.json'),
      initialAdmin: { username: 'owner', password: 'owner-password' }, observationEnabled: true, recordTelemetry: record => records.push(record),
      businessRuntime: { ...businessRuntimeIdentity('2.0.0', 'b'.repeat(64)),
        identity: async () => { if (identityFails) throw new Error('Business identity transport failed'); return { componentId: 'business-host', version: '2.0.0', sha256: 'b'.repeat(64) } },
        health: async () => { throw new Error('Business health transport failed') },
        components: async () => { plugins++; throw new Error('Business plugin inventory unavailable') },
      },
      localReleaseSource: { catalog: async () => { catalogs++; return { schemaVersion: 2, revision: 'c'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} } },
        artifact: async () => { throw new Error('read-only Host observation must not download artifacts') } },
    })
    const login = await fetch(`${control.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'owner-password' }) })
    const token = (await login.json()).accessToken as string
    const get = async (path: string) => {
      const traceId = randomUUID().replaceAll('-', '')
      const response = await fetch(control!.url + path, { signal: AbortSignal.timeout(2000),
        headers: { authorization: `Bearer ${token}`, traceparent: `00-${traceId}-${randomUUID().replaceAll('-', '').slice(0, 16)}-01` } })
      return { status: response.status, body: await response.json(), traceId }
    }
    const failedIdentity = await get('/api/server-overview?view=platform')
    assert.equal(failedIdentity.status, 200)
    const hosts = failedIdentity.body.components as ComponentState[]
    assert.deepEqual(hosts.map(item => item.id), ['control-host', 'business-host'])
    assert.equal(hosts[0]?.version, '1.0.0')
    assert.equal(hosts[0]?.installation?.artifactSha256, 'a'.repeat(64))
    assert.equal(hosts[1]?.version, 'unavailable')
    assert.equal(hosts[1]?.lastError, 'Business identity transport failed')
    assert.equal(failedIdentity.body.releaseDataReady, false)
    assert.equal(catalogs, 0)
    assert.equal(plugins, 0)
    identityFails = false
    const failedHealth = await get('/api/server-overview?view=platform')
    const business = (failedHealth.body.components as ComponentState[])[1]!
    assert.equal(business.version, '2.0.0')
    assert.equal(business.installation?.artifactSha256, 'b'.repeat(64))
    assert.equal(business.health, 'critical')
    assert.equal(business.lastError, 'Business health transport failed')
    const comparison = await get('/api/version-comparison')
    const observed = (comparison.body as VersionComparisonSnapshot).environments.dev.server
    assert.equal(comparison.status, 200)
    assert.equal(observed.status, 'ready')
    assert.equal(observed.components[0]?.version, '1.0.0')
    assert.equal(observed.components[1]?.version, '2.0.0')
    assert.equal(observed.components[1]?.health, 'critical')
    assert.match(observed.components[1]?.message ?? '', /Business health transport failed/)
    assert.equal(catalogs, 1)
    assert.equal(plugins, 0)
    const denied = await fetch(`${control.url}/api/server-overview?view=platform`)
    assert.equal(denied.status, 401)
    await control.flushTrace()
    for (const result of [failedIdentity, failedHealth, comparison]) {
      const operation = assertTraceOperation(records, { name: 'control.http.request', componentId: 'teams-server', traceId: result.traceId, status: 'ok' })
      assert.ok(records.some(record => record.parentSpanId === operation.spanId && record.name === 'http.request.result'))
    }
  } finally {
    await control?.close()
    if (previousIdentity.version === undefined) delete process.env.ICODE_COMPONENT_VERSION
    else process.env.ICODE_COMPONENT_VERSION = previousIdentity.version
    if (previousIdentity.sha256 === undefined) delete process.env.ICODE_COMPONENT_SHA256
    else process.env.ICODE_COMPONENT_SHA256 = previousIdentity.sha256
    await rm(root, { recursive: true, force: true })
  }
})

const fixtureRelease = (
  componentId: string,
  version: string,
  hostApi: string,
  dependencies: ReleaseManifest['dependencies'] = [],
  type: ReleaseManifest['type'] = 'feature',
): ReleaseManifest => ({
  componentId, version, hostApi, dependencies, type,
  artifact: `${componentId}-${version}.tgz`,
  sha256: componentId.replace(/[^a-f0-9]/g, 'a').padEnd(64, '0').slice(0, 64),
  publisher: 'icode-teams-official',
})

caseTest('dependency graph HTTP routes exclude declared retired plugins from catalog panorama without touching Business Host', {
  category: 'trace-contract', reason: 'Verifies real authenticated Control HTTP routes and overview assembly with plugin-retirements.json, client installation views and historical catalog views.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-dep-overview-'))
  const dataFile = join(root, 'control.json')
  const catalogReleases = [
    fixtureRelease('chrys-release-catalog-server', '3.0.13', 'server-v2'),
    fixtureRelease('agent-adapter-chrys', '1.0.14', '5', [{ componentId: 'chrys-release-catalog-server', host: 'service', range: '>=1.0.0-0 <2.0.0-0' }]),
    fixtureRelease('agent-adapter-icode', '2.0.7', '5', [{ componentId: 'chrys-release-catalog-server', host: 'service', range: '>=3.0.0-0 <4.0.0-0' }]),
    fixtureRelease('client-core', '1.0.50', 'component-v1', [], 'platform'),
    fixtureRelease('client-core', '1.0.72', 'component-v1', [], 'platform'),
    fixtureRelease('client-ui', '1.0.50', 'component-v1', [{ componentId: 'client-core', range: '>=1.0.0-0 <2.0.0-0' }], 'platform'),
    fixtureRelease('client-ui', '1.0.55', 'component-v1', [], 'platform'),
  ]
  const snapshot: ReleaseCatalogSnapshot = {
    schemaVersion: 2, revision: 'd'.repeat(64),
    releases: Object.fromEntries([...new Set(catalogReleases.map(item => item.componentId))].map(id => [
      id, Object.fromEntries(catalogReleases.filter(item => item.componentId === id).map(item => [item.version, item])),
    ])),
    platform: {}, bootstrap: {}, features: {}, combinations: {},
  }
  let businessIdentityCalls = 0, businessComponentCalls = 0
  let control: Awaited<ReturnType<typeof createOverviewApplication>> | undefined
  try {
    await mkdir(join(root, 'archive'))
    await writeFile(dataFile, JSON.stringify({
      users: [],
      sessions: [],
      nodes: [{
        id: 'node-b', userId: 'admin', hostname: 'product-client-b', platform: 'linux', health: 'healthy',
        lastSeenAt: new Date().toISOString(), credentialHash: 'e'.repeat(64),
        components: [
          { id: 'client-core', type: 'platform', version: '1.0.50', health: 'healthy' },
          { id: 'client-ui', type: 'platform', version: '1.0.50', health: 'healthy' },
          { id: 'agent-adapter-chrys', type: 'feature', version: '1.0.14', health: 'healthy',
            installation: { version: '1.0.14', digest: 'c'.repeat(64), artifactSha256: 'c'.repeat(64), enabled: false },
            dependencies: [{ componentId: 'chrys-release-catalog-server', host: 'service', range: '>=1.0.0-0 <2.0.0-0' }] },
        ],
      }],
    }))
    control = await createOverviewApplication({
      host: '127.0.0.1', port: 0, dataFile,
      artifactArchiveDir: join(root, 'archive'),
      artifactArchiveOrigin: 'http://127.0.0.1:18089',
      artifactArchiveSigningKey: 'a'.repeat(43),
      initialAdmin: { username: 'admin', password: 'admin-password' },
      localReleaseSource: {
        catalog: async () => structuredClone(snapshot),
        artifact: async () => { throw new Error('read-only dependency graph must not download artifacts') },
      },
      businessRuntime: {
        ...businessRuntimeIdentity('2.1.62', 'b'.repeat(64)),
        identity: async () => { businessIdentityCalls++; return { componentId: 'business-host', version: '2.1.62', sha256: 'b'.repeat(64) } },
        components: async () => { businessComponentCalls++; return [] },
      },
    })
    const loginResponse = await fetch(`${control.url}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password' }),
    })
    assert.equal(loginResponse.status, 200)
    const token = (await loginResponse.json()).accessToken as string

    const get = async (path: string) => {
      const response = await fetch(control!.url + path, { headers: { authorization: `Bearer ${token}` } })
      return { status: response.status, body: await response.json() }
    }
    businessIdentityCalls = 0
    businessComponentCalls = 0
    const sources = await get('/api/dependency-graph?view=sources')
    assert.equal(sources.status, 200)
    assert.equal(businessIdentityCalls, 0)
    assert.equal(businessComponentCalls, 0)
    const panorama = sources.body.catalogGraph as DependencyGraphSnapshot
    assert.equal(panorama.nodes.some(item => item.componentId === 'agent-adapter-chrys'), false)
    assert.equal(panorama.nodes.some(item => item.componentId === 'agent-adapter-icode'), true)
    assert.equal(panorama.edges.some(edge => edge.satisfied === false), false)

    const client = await get('/api/dependency-graph?view=client&nodeId=node-b')
    assert.equal(client.status, 200)
    assert.equal(businessIdentityCalls, 0)
    const clientGraph = client.body as DependencyGraphSnapshot
    assert.equal(clientGraph.nodes.find(item => item.id === 'core:client-core')?.dependencyMetadata, 'catalog')
    assert.equal(clientGraph.nodes.find(item => item.id === 'core:client-ui')?.dependencyMetadata, 'catalog')
    assert.equal(clientGraph.nodes.find(item => item.id === 'core:agent-adapter-chrys')?.status, 'disabled')
    assert.equal(clientGraph.edges.find(edge => edge.source === 'core:client-ui' && edge.target === 'core:client-core')?.satisfied, true)

    const historical = await get('/api/dependency-graph?view=catalog&componentId=client-ui&version=1.0.50')
    assert.equal(historical.status, 200)
    assert.equal((historical.body as DependencyGraphSnapshot).title, 'client-ui@1.0.50')
  } finally {
    await control?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control overview assembly forwards bounded-catalog exact release selections per dependency graph view', {
  category: 'unit', reason: 'Verifies overview.ts passes exact release selections to remoteCatalog so non-latest client, server and catalog views resolve under bounded catalog projections.',
}, async () => {
  const selections: Array<CatalogSelection | undefined> = []
  let platformReads = 0
  const all = [
    fixtureRelease('control-host', '2.1.91-test.1', 'server-host-v1', [], 'platform'),
    fixtureRelease('business-host', '2.1.62-test.1', 'server-host-v1', [], 'platform'),
    fixtureRelease('control-host', '2.1.91', 'server-host-v1', [], 'platform'),
    fixtureRelease('business-host', '2.1.62', 'server-host-v1', [], 'platform'),
    fixtureRelease('chrys-release-catalog-server', '3.0.13', 'server-v2'),
    fixtureRelease('agent-adapter-chrys', '1.0.14', '5', [{ componentId: 'chrys-release-catalog-server', host: 'service', range: '>=1.0.0-0 <2.0.0-0' }]),
    fixtureRelease('agent-adapter-icode', '2.0.7', '5', [{ componentId: 'chrys-release-catalog-server', host: 'service', range: '>=3.0.0-0 <4.0.0-0' }]),
    fixtureRelease('client-core', '1.0.50', 'component-v1', [], 'platform'),
    fixtureRelease('client-core', '1.0.72', 'component-v1', [], 'platform'),
    fixtureRelease('client-ui', '1.0.50', 'component-v1', [{ componentId: 'client-core', range: '>=1.0.0-0 <2.0.0-0' }], 'platform'),
    fixtureRelease('client-ui', '1.0.55', 'component-v1', [], 'platform'),
    fixtureRelease('legacy-service', '1.0.0', 'server-v2', [{ componentId: 'chrys-release-catalog-server', host: 'service', range: '>=3.0.0-0 <4.0.0-0' }]),
    fixtureRelease('legacy-service', '2.0.0', 'server-v2'),
  ]
  const currentVersions = new Map([
    ['control-host', '2.1.91'], ['business-host', '2.1.62'],
    ['chrys-release-catalog-server', '3.0.13'], ['agent-adapter-chrys', '1.0.14'], ['agent-adapter-icode', '2.0.7'],
    ['client-core', '1.0.72'], ['client-ui', '1.0.55'], ['legacy-service', '2.0.0'],
  ])
  const project = (selection?: CatalogSelection): ReleaseCatalogSnapshot => {
    selections.push(selection)
    const releases: Record<string, Record<string, ReleaseManifest>> = {}
    const include = (item: ReleaseManifest) => { (releases[item.componentId] ??= {})[item.version] = item }
    if (selection?.includeCurrent !== false) {
      for (const item of all) if (currentVersions.get(item.componentId) === item.version) include(item)
    }
    for (const ref of selection?.releases ?? []) {
      const match = all.find(item => item.componentId === ref.componentId && item.version === ref.version)
      if (match) include(match)
    }
    return { schemaVersion: 2, revision: 'e'.repeat(64), releases, platform: {}, bootstrap: {}, features: {}, combinations: {} }
  }
  const overview = createControlOverview({
    options: {},
    dataFile: join(tmpdir(), 'unused-overview-test.json'),
    deploymentEnvironment: 'test',
    deploymentPolicy: { purpose: 'dev', allowPrerelease: true },
    remoteCatalog: async (selection?: CatalogSelection) => project(selection),
    listReleases: async (_ids?: ReadonlySet<string>, captured?: ReleaseCatalogSnapshot, refs?: ReadonlyArray<Pick<ReleaseManifest, 'componentId' | 'version'>>) => {
      const list = Object.values(captured?.releases ?? {}).flatMap(versions => Object.values(versions as Record<string, ReleaseManifest>))
      if (!refs) return list
      const wanted = new Set(refs.map(ref => `${ref.componentId}@${ref.version}`))
      return list.filter(item => wanted.has(`${item.componentId}@${item.version}`))
    },
    localCatalogRevision: () => 'f'.repeat(64),
    sessionForAdmin: () => ({ userId: 'admin', type: 'session' }),
    authorizeAdmin: () => ({ userId: 'admin', type: 'session' }),
    readStore: async <T>(work: () => Promise<T>) => work(),
    publicNodes: () => [{
      id: 'node-b', userId: 'admin', hostname: 'product-client-b', platform: 'linux', health: 'healthy', lastSeenAt: '2026-12-13T00:00:00.000Z',
      components: [
        { id: 'client-core', type: 'platform', version: '1.0.50', health: 'healthy' },
        { id: 'client-ui', type: 'platform', version: '1.0.50', health: 'healthy' },
      ],
    }],
    platformComponentStates: async () => {
      platformReads++
      return [
        { id: 'control-host', type: 'platform', version: '2.1.91-test.1', health: 'healthy', installation: { version: '2.1.91-test.1', digest: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), enabled: true } },
        { id: 'business-host', type: 'platform', version: '2.1.62-test.1', health: 'healthy', installation: { version: '2.1.62-test.1', digest: 'b'.repeat(64), artifactSha256: 'b'.repeat(64), enabled: true } },
      ]
    },
    serverComponentSnapshot: () => ({ hostDeployments: [], serverDeployments: [], hostDeploymentOwners: [] }),
    serverComponentStates: async (_snapshot: unknown, releases: ReleaseManifest[]) => [
      ...(['control-host', 'business-host'] as const).map(id => {
        const match = releases.find((item: ReleaseManifest) => item.componentId === id)
        return { id, type: 'platform' as const, version: match?.version ?? 'unavailable', health: match ? 'healthy' as const : 'critical' as const, scope: 'server' as const, dependents: [], deployments: [] }
      }),
      { id: 'chrys-release-catalog-server', type: 'feature' as const, version: '3.0.13', health: 'healthy' as const, dependencies: [], scope: 'server' as const, dependents: [], deployments: [] },
      { id: 'legacy-service', type: 'feature' as const, version: '1.0.0', health: 'healthy' as const, scope: 'server' as const, dependents: [], deployments: [] },
    ],
    requestTelemetry: { observe: {} },
    context: { logger: () => ({ error() {} }) },
    requestJournals: { run: async (_journal: unknown, work: () => Promise<unknown>) => work() },
    state: { current: {} },
    now: () => Date.parse('2026-12-13T00:00:00.000Z'),
  } as unknown as ControlContext)

  const invoke = async (path: string) => {
    let status = 0, payload = ''
    const response = { writeHead(code: number) { status = code; return this }, end(body?: string) { payload = body ?? ''; return this } } as unknown as ServerResponse
    await overview.routes.dependencyGraph({ method: 'GET' } as IncomingMessage, response, new URL(`http://127.0.0.1${path}`))
    return { status, body: JSON.parse(payload) }
  }

  const sources = await invoke('/api/dependency-graph?view=sources')
  assert.equal(sources.status, 200)
  assert.equal(platformReads, 0)
  assert.equal(selections.at(-1), undefined)
  assert.equal((sources.body.catalogGraph as DependencyGraphSnapshot).nodes.some(item => item.componentId === 'agent-adapter-chrys'), false)

  const client = await invoke('/api/dependency-graph?view=client&nodeId=node-b')
  assert.equal(client.status, 200)
  assert.equal(platformReads, 0)
  assert.deepEqual(selections.at(-1), {
    includeCurrent: false,
    releases: [{ componentId: 'client-core', version: '1.0.50' }, { componentId: 'client-ui', version: '1.0.50' }],
  })
  const clientGraph = client.body as DependencyGraphSnapshot
  assert.equal(clientGraph.nodes.find(item => item.id === 'core:client-core')?.dependencyMetadata, 'catalog')
  assert.equal(clientGraph.nodes.find(item => item.id === 'core:client-ui')?.dependencyMetadata, 'catalog')

  const historical = await invoke('/api/dependency-graph?view=catalog&componentId=client-ui&version=1.0.50')
  assert.equal(historical.status, 200)
  assert.deepEqual(selections.at(-1), { releases: [{ componentId: 'client-ui', version: '1.0.50' }] })
  assert.equal((historical.body as DependencyGraphSnapshot).title, 'client-ui@1.0.50')

  const server = await invoke('/api/dependency-graph?view=server')
  assert.equal(server.status, 200)
  assert.equal(platformReads, 1)
  const serverGraph = server.body as DependencyGraphSnapshot
  assert.equal(serverGraph.nodes.find(item => item.id === 'service:control-host')?.dependencyMetadata, 'catalog')
  assert.equal(serverGraph.nodes.find(item => item.id === 'service:business-host')?.dependencyMetadata, 'catalog')
  assert.equal(serverGraph.nodes.find(item => item.id === 'service:legacy-service')?.dependencyMetadata, 'catalog')
  assert.equal(serverGraph.edges.find(edge => edge.source === 'service:legacy-service')?.satisfied, true)
})
