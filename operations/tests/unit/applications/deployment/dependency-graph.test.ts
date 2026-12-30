// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  catalogDependencyGraph, catalogOverviewGraph, catalogRefsFor, createDependencyGraphRoutes, installedDependencyGraph,
  type DependencyCatalogQuery, type DependencyGraphSnapshot,
} from '../../../../applications/src/dependency-graph.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { PluginRetirement } from '../../../../../engineering/release/contracts/plugin-retirement.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'

const release = (componentId: string, version: string, hostApi: string, dependencies: ReleaseManifest['dependencies'] = []): ReleaseManifest => ({
  componentId, version, hostApi, dependencies, artifact: `${componentId}.tgz`, sha256: componentId.padEnd(64, '0').slice(0, 64), publisher: 'fixture', type: 'feature',
})

caseTest('client graph represents one reported installation set without inventing remote installations', { category: 'unit', reason: 'Pure projection of one immutable component snapshot into graph nodes and edges.' }, () => {
  const components: ComponentState[] = [
    { id: 'editor', type: 'feature', version: '2.0.0', health: 'healthy', dependencies: [
      { componentId: 'runtime', range: '>=1.0.0 <2.0.0-0' }, { componentId: 'accounts', range: '>=3.0.0 <4.0.0-0', host: 'service' },
    ] },
    { id: 'runtime', type: 'platform', version: '1.2.0', health: 'healthy', dependencies: [] },
  ]
  const graph = installedDependencyGraph('client', 'workstation', components, [], '2026-09-21T00:00:00.000Z')
  assert.deepEqual(graph.nodes.filter(node => node.installed).map(node => node.id), ['core:editor', 'core:runtime'])
  assert.equal(graph.nodes.find(node => node.id === 'service:accounts')?.status, '未采集')
  assert.deepEqual(graph.edges.map(edge => [edge.source, edge.target, edge.satisfied, edge.sourceKind]), [
    ['core:editor', 'core:runtime', true, 'reported'], ['core:editor', 'service:accounts', undefined, 'reported'],
  ])
  assert.match(graph.scopeNote, /所选客户端/)
})

caseTest('installed graph uses exact catalog metadata only when runtime declarations are absent', { category: 'unit', reason: 'Pure dependency metadata precedence and compatibility calculation.' }, () => {
  const releases = [release('editor', '2.0.0', 'client-v2', [{ componentId: 'runtime', range: '>=1.0.0 <2.0.0-0' }])]
  const graph = installedDependencyGraph('client', 'workstation', [
    { id: 'editor', type: 'feature', version: '2.0.0', health: 'healthy' },
    { id: 'runtime', type: 'platform', version: '2.0.0', health: 'healthy', dependencies: [] },
  ], releases, '2026-09-21T00:00:00.000Z')
  assert.equal(graph.nodes.find(node => node.id === 'core:editor')?.dependencyMetadata, 'catalog')
  assert.deepEqual(graph.edges.map(edge => [edge.range, edge.satisfied, edge.sourceKind]), [['>=1.0.0 <2.0.0-0', false, 'catalog']])
})

caseTest('catalog graph keeps one exact release and models dependency ranges as references', { category: 'unit', reason: 'Pure projection of one exact release declaration without runtime lifecycle effects.' }, () => {
  const selected = release('editor', '2.0.0', 'client-v2', [{ componentId: 'runtime', range: '>=1.0.0 <2.0.0-0' }])
  const graph = catalogDependencyGraph(selected, [selected, release('runtime', '1.4.0', 'client-v2'), release('runtime', '2.0.0', 'client-v2')], '2026-09-21T00:00:00.000Z')
  assert.equal(graph.title, 'editor@2.0.0')
  assert.deepEqual(graph.nodes.map(node => [node.id, node.version, node.installed]), [
    ['core:editor@2.0.0', '2.0.0', false], ['core:runtime@>=1.0.0 <2.0.0-0', '>=1.0.0 <2.0.0-0', false],
  ])
  assert.equal(graph.edges[0].satisfied, true)
  assert.match(graph.scopeNote, /不是已安装版本/)
})

caseTest('catalog overview selects one latest declaration per component and keeps incompatible ranges visible', { category: 'unit', reason: 'Pure version selection and dependency projection without deployment effects.' }, () => {
  const releases = [
    release('editor', '1.0.0', 'client-v2', [{ componentId: 'legacy', range: '>=1.0.0 <2.0.0-0' }]),
    release('editor', '2.0.0', 'client-v2', [{ componentId: 'runtime', range: '>=1.0.0 <2.0.0-0' }, { componentId: 'missing', range: '>=1.0.0 <2.0.0-0' }]),
    release('runtime', '1.5.0', 'client-v2'), release('runtime', '2.0.0', 'client-v2'),
    release('legacy', '1.0.0', 'client-v2'),
  ]
  const graph = catalogOverviewGraph(releases, '2026-09-21T00:00:00.000Z')
  assert.equal(graph.nodes.find(node => node.id === 'core:editor')?.version, '2.0.0')
  assert.equal(graph.nodes.find(node => node.id === 'core:runtime')?.version, '2.0.0')
  assert.deepEqual(graph.edges.map(edge => [edge.source, edge.target, edge.satisfied]), [
    ['core:editor', 'core:runtime', false], ['core:editor', 'core:missing', false],
  ])
  assert.equal(graph.nodes.find(node => node.id === 'core:missing')?.type, 'reference')
  assert.equal(graph.nodes.find(node => node.id === 'core:legacy')?.version, '1.0.0')
  assert.match(graph.scopeNote, /不是经过组合校验/)
})

caseTest('catalog overview projects a multi-version component catalog once per component', { category: 'unit', reason: 'Pure representative catalog projection and graph size checks.' }, () => {
  const releases: ReleaseManifest[] = []
  for (let component = 0; component < 80; component++) for (let version = 1; version <= 5; version++) {
    releases.push(release(`component-${component}`, `${version}.0.0`, 'client-v2', component === 0 ? [] : [
      { componentId: `component-${component - 1}`, range: '>=1.0.0 <6.0.0-0' },
    ]))
  }
  const graph = catalogOverviewGraph(releases, '2026-09-21T00:00:00.000Z')
  assert.equal(graph.nodes.length, 80)
  assert.equal(graph.edges.length, 79)
  assert.equal(graph.nodes.find(node => node.id === 'core:component-35')?.version, '5.0.0')
  assert.equal(graph.edges.every(edge => edge.satisfied), true)
})

caseTest('catalog overview excludes declared retired components by host while still flagging active dangling dependencies', {
  category: 'unit', reason: 'Pure retirement projection invariant: retired components leave the active panorama without hiding active consumers that still reference them or same-id components on another host.',
}, () => {
  const retirements: PluginRetirement[] = [
    { componentId: 'legacy-adapter', host: 'core', action: 'disable', reason: 'renamed to current-adapter' },
    { componentId: 'shared-id', host: 'core', action: 'disable', reason: 'retired on core only' },
  ]
  const releases = [
    release('legacy-adapter', '1.0.14', '5', [{ componentId: 'catalog-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' }]),
    release('current-adapter', '2.0.7', '5', [{ componentId: 'catalog-server', range: '>=3.0.0-0 <4.0.0-0', host: 'service' }]),
    release('catalog-server', '3.0.13', 'server-v2'),
    release('shared-id', '1.0.0', '5'),
    release('shared-id', '1.0.0', 'server-v2'),
  ]
  const clean = catalogOverviewGraph(releases, '2026-12-13T00:00:00.000Z', 'a'.repeat(64), retirements)
  assert.deepEqual(clean.nodes.map(node => node.id), ['core:current-adapter', 'service:catalog-server', 'service:shared-id'])
  assert.deepEqual(clean.edges.map(edge => [edge.source, edge.target, edge.satisfied]), [
    ['core:current-adapter', 'service:catalog-server', true],
  ])

  const withDanglingConsumer = catalogOverviewGraph([
    ...releases,
    release('active-consumer', '1.0.0', '5', [{ componentId: 'legacy-adapter', range: '>=1.0.0-0 <2.0.0-0' }]),
  ], '2026-12-13T00:00:00.000Z', 'a'.repeat(64), retirements)
  const missingTarget = withDanglingConsumer.nodes.find(node => node.id === 'core:legacy-adapter')
  assert.equal(missingTarget?.type, 'reference')
  assert.equal(missingTarget?.status, '无可用发布版本')
  assert.equal(withDanglingConsumer.edges.find(edge => edge.source === 'core:active-consumer')?.satisfied, false)
})

caseTest('catalogRefsFor selects deduplicated exact release refs only for installed components without reported dependencies', {
  category: 'unit', reason: 'Pure bounded-catalog reference extraction boundary covering reported, uninstalled, invalid-version and unsafe-id inputs.',
}, () => {
  const components: ComponentState[] = [
    { id: 'client-core', type: 'platform', version: '1.0.50', health: 'healthy' },
    { id: 'client-core', type: 'platform', version: '1.0.50', health: 'healthy' },
    { id: 'client-ui', type: 'platform', version: '1.0.40-test.123', health: 'healthy' },
    { id: 'agent-management', type: 'feature', version: '2.0.26', health: 'healthy', dependencies: [] },
    { id: 'removed-plugin', type: 'feature', version: 'uninstalled', health: 'healthy' },
    { id: 'control-host', type: 'platform', version: 'unavailable', health: 'critical' },
    { id: '__proto__', type: 'feature', version: '1.0.0', health: 'healthy' },
  ]
  assert.deepEqual(catalogRefsFor(components), [
    { componentId: 'client-core', version: '1.0.50' },
    { componentId: 'client-ui', version: '1.0.40-test.123' },
  ])
})

caseTest('dependency graph routes scope catalog queries per view and fail invalid views or missing targets before catalog I/O', {
  category: 'unit', reason: 'Verifies exact bounded-catalog query scoping across sources, server, client and historical catalog views without unnecessary host or catalog reads.',
}, async () => {
  const catalogQueries: Array<DependencyCatalogQuery | undefined> = []
  let serverReads = 0
  const historicalUi = release('client-ui', '1.0.0', 'component-v1', [{ componentId: 'client-core', range: '>=1.0.0 <2.0.0-0' }])
  const latestUi = release('client-ui', '2.0.0', 'component-v1')
  const historicalCore = release('client-core', '1.0.0', 'component-v1')
  const retired = release('legacy-adapter', '1.0.14', '5', [{ componentId: 'catalog-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' }])
  const serverApi = release('catalog-server', '3.0.13', 'server-v2')
  const allReleases = [historicalUi, latestUi, historicalCore, retired, serverApi]
  const retirements: PluginRetirement[] = [{ componentId: 'legacy-adapter', host: 'core', action: 'disable', reason: 'renamed' }]

  const route = createDependencyGraphRoutes({
    authenticate: async () => ({ userId: 'admin', type: 'session' }),
    publicNodes: async () => [{
      id: 'node-1', userId: 'admin', hostname: 'workstation', platform: 'linux', health: 'healthy', lastSeenAt: '2026-12-13T00:00:00.000Z',
      components: [
        { id: 'client-ui', type: 'platform', version: '1.0.0', health: 'healthy' },
        { id: 'client-core', type: 'platform', version: '1.0.0', health: 'healthy' },
        { id: 'reported-plugin', type: 'feature', version: '1.0.0', health: 'healthy', dependencies: [] },
      ],
    }],
    async catalog(query) {
      catalogQueries.push(query)
      const current = [latestUi, retired, serverApi]
      const matched = (query?.releases ?? []).flatMap(ref => allReleases.filter(item => item.componentId === ref.componentId && item.version === ref.version))
      return {
        releases: query?.includeCurrent === false ? matched : [...new Map([...current, ...matched].map(item => [`${item.componentId}@${item.version}`, item])).values()],
        revision: 'b'.repeat(64),
        retirements,
      }
    },
    async serverSnapshot() {
      serverReads++
      return {
        components: [{ id: 'catalog-server', type: 'feature', version: '3.0.13', health: 'healthy', scope: 'server', dependents: [], deployments: [] }],
        releases: [serverApi],
        revision: 'b'.repeat(64),
      }
    },
    now: () => Date.parse('2026-12-13T00:00:00.000Z'),
  })

  const invoke = async (path: string) => {
    let status = 0, payload = ''
    const response = {
      writeHead(code: number) { status = code; return this },
      end(body?: string) { payload = body ?? ''; return this },
    } as unknown as ServerResponse
    await route({ method: 'GET' } as IncomingMessage, response, new URL(`http://127.0.0.1${path}`))
    return { status, body: JSON.parse(payload) }
  }

  await assert.rejects(() => invoke('/api/dependency-graph?view=unknown'), (error: unknown) => error instanceof HttpError && error.status === 400)
  await assert.rejects(() => invoke('/api/dependency-graph?view=client&nodeId=missing'), (error: unknown) => error instanceof HttpError && error.status === 404)
  await assert.rejects(() => invoke('/api/dependency-graph?view=catalog&componentId=client-ui'), (error: unknown) => error instanceof HttpError && error.status === 404)
  assert.equal(catalogQueries.length, 0)
  assert.equal(serverReads, 0)

  const sources = await invoke('/api/dependency-graph?view=sources')
  assert.equal(sources.status, 200)
  assert.equal(serverReads, 0)
  assert.deepEqual((sources.body.catalogGraph as DependencyGraphSnapshot).nodes.map(node => node.id), ['core:client-ui', 'service:catalog-server'])
  assert.equal((sources.body.catalogGraph as DependencyGraphSnapshot).edges.length, 0)

  const client = await invoke('/api/dependency-graph?view=client&nodeId=node-1')
  assert.equal(client.status, 200)
  assert.deepEqual(catalogQueries.at(-1), {
    includeCurrent: false,
    releases: [{ componentId: 'client-ui', version: '1.0.0' }, { componentId: 'client-core', version: '1.0.0' }],
  })
  const clientGraph = client.body as DependencyGraphSnapshot
  assert.equal(clientGraph.nodes.find(node => node.id === 'core:client-ui')?.dependencyMetadata, 'catalog')
  assert.equal(clientGraph.nodes.find(node => node.id === 'core:client-core')?.dependencyMetadata, 'catalog')
  assert.deepEqual(clientGraph.edges.map(edge => [edge.source, edge.target, edge.sourceKind, edge.satisfied]), [
    ['core:client-ui', 'core:client-core', 'catalog', true],
  ])

  const historical = await invoke('/api/dependency-graph?view=catalog&componentId=client-ui&version=1.0.0')
  assert.equal(historical.status, 200)
  assert.deepEqual(catalogQueries.at(-1), { releases: [{ componentId: 'client-ui', version: '1.0.0' }] })
  assert.equal((historical.body as DependencyGraphSnapshot).title, 'client-ui@1.0.0')

  const server = await invoke('/api/dependency-graph?view=server')
  assert.equal(server.status, 200)
  assert.equal(serverReads, 1)
  assert.equal((server.body as DependencyGraphSnapshot).nodes.find(node => node.id === 'service:catalog-server')?.dependencyMetadata, 'catalog')
})
