// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { caseTest } from '../../../testing/flow-test.js'
import { catalogTree, catalogTreeKey, catalogArchiveReader, type CatalogTreePointer } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import { readCatalogProjection, type CatalogCommit } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'

function archive() {
  const bodies = new Map<string, Buffer>()
  let reads = 0, writes = 0
  const load = async (id: string) => { reads++; const bytes = bodies.get(id); if (!bytes) throw new Error('archive missing'); return bytes }
  const save = async (id: string, bytes: Buffer) => {
    writes++
    if (bodies.has(id)) assert.deepEqual(bodies.get(id), bytes)
    bodies.set(id, bytes)
    return { registry: 'https://registry.example/', name: `@icode-teams/installation-catalog-record-${id}`, version: '1.0.0',
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, tarball: `https://registry.example/${id}.tgz`, releaseFormat: 2 as const }
  }
  return { bodies, load, save, counts: () => ({ reads, writes }), reset: () => { reads = 0; writes = 0 } }
}

caseTest('catalog history growth changes only logarithmic lookup and append paths while old roots remain readable', {
  category: 'unit', reason: 'Measures archive reads and writes of the production persistent index rather than substituting a larger whole-history budget.',
}, async () => {
  const data = archive(), writer = catalogTree(data.load, data.save)
  let root: CatalogTreePointer | null = null
  const path = (index: number) => catalogTreeKey(['releases', 'fixture', `1.0.${index}`])
  for (let index = 0; index < 512; index++) root = await writer.put(root, path(index), { version: index })
  const retained = root
  data.reset()
  assert.deepEqual(await catalogTree(data.load).get(root, path(42)), { version: 42 })
  const small = data.counts().reads
  for (let index = 512; index < 8192; index++) root = await writer.put(root, path(index), { version: index })
  data.reset()
  assert.deepEqual(await catalogTree(data.load).get(root, path(42)), { version: 42 })
  const large = data.counts().reads
  assert.ok(large <= small + 4, `${small} → ${large} archive reads for 16× history`)
  data.reset()
  const next = await catalogTree(data.load, data.save).put(root, path(8192), { version: 8192 })
  assert.ok(data.counts().reads < 20)
  assert.ok(data.counts().writes < 20)
  assert.deepEqual(await catalogTree(data.load).get(retained, path(42)), { version: 42 })
  assert.equal(await catalogTree(data.load).get(retained, path(8192)), undefined)
  assert.deepEqual(await catalogTree(data.load).get(next, path(8192)), { version: 8192 })
  data.reset()
  assert.deepEqual(await catalogTree(data.load, data.save).put(next, path(8192), { version: 8192 }), next)
  assert.equal(data.counts().writes, 0, 'same immutable fact does not produce replacement archives')
  await assert.rejects(catalogTree(data.load, data.save).put(next, path(8192), { version: 'changed' }), /immutable/)
})

caseTest('catalog path reads reject missing, corrupt and substituted archives without reading unrelated history', {
  category: 'unit', reason: 'Checks exact archive integrity and path ownership before a historical fact can be returned.',
}, async () => {
  const data = archive(), writer = catalogTree(data.load, data.save)
  let root = await writer.put(null, 'a', { release: 1 })
  root = await writer.put(root, 'b', { release: 2 })
  const bytes = data.bodies.get(root.id)!
  data.bodies.delete(root.id)
  await assert.rejects(catalogTree(data.load).get(root, 'a'), /missing/)
  data.bodies.set(root.id, Buffer.from('{}'))
  await assert.rejects(catalogTree(data.load).get(root, 'a'), /integrity/)
  data.bodies.set(root.id, bytes)
  const node = JSON.parse(bytes.toString()), children = Object.keys(node.children)
  ;[node.children[children[0]], node.children[children[1]]] = [node.children[children[1]], node.children[children[0]]]
  const badBytes = Buffer.from(JSON.stringify(node)), id = createHash('sha256').update(badBytes).digest('hex')
  const reference = await data.save(id, badBytes)
  await assert.rejects(catalogTree(data.load).get({ id, reference }, 'a'), /outside its committed path/)
  await assert.rejects(catalogTree(data.load).put(root, 'c', {}), /read-only/)
})

caseTest('current discovery resolves a complete fixed batch and current withdrawals without expanding unrelated history', {
  category: 'unit', reason: 'Exercises projection membership through the actual persistent reader, including older explicitly pinned component bytes.',
}, async () => {
  const data = archive(), tree = catalogTree(data.load, data.save)
  let root: CatalogTreePointer | null = null
  const append = async (path: string[], value: unknown) => { root = await tree.put(root, catalogTreeKey(path), value) }
  for (let index = 0; index < 1024; index++) await append(['releases', 'history', `1.0.${index}`], { unused: index })
  await append(['releases', 'fixture', '1.0.0'], { version: '1.0.0', sha256: 'a'.repeat(64) })
  await append(['releases', 'fixture', '1.0.1'], { version: '1.0.1', sha256: 'b'.repeat(64) })
  const combination = { id: 'combination', members: [{ componentId: 'fixture', version: '1.0.0' }] }
  await append(['combinations', combination.id], combination)
  await append(['environmentReleases', 'main', 'candidate'], { id: 'candidate', combination })
  await append(['withdrawn', 'test', 'fixture', '1.0.1'], { componentId: 'fixture', version: '1.0.1', channel: 'test', reason: 'fixture withdrawal' })
  const commit: CatalogCommit = { schemaVersion: 4, generation: 1, combinationCount: 0, previous: null, root, changes: [], current: {
    'release/fixture/stable': ['releases', 'fixture', '1.0.1'], main: ['environmentReleases', 'main', 'candidate'],
  } }
  data.reset()
  const projection = await readCatalogProjection(commit, 'c'.repeat(64), data.load)
  assert.deepEqual(Object.keys(projection.releases), ['fixture'])
  assert.deepEqual(Object.keys(projection.releases.fixture!).sort(), ['1.0.0', '1.0.1'])
  assert.deepEqual(projection.combinations.combination, combination)
  assert.equal(projection.withdrawn?.[0]?.version, '1.0.1')
  assert.ok(data.counts().reads < 50, 'only selected facts and their membership paths are loaded')
  await assert.rejects(readCatalogProjection({ ...commit, current: { missing: ['combinations', 'absent'] } }, 'c'.repeat(64), data.load), /required catalog fact is missing/)
  const history = await readCatalogProjection({ ...commit, current: {} }, 'c'.repeat(64), data.load, [['releases', 'history', '1.0.5']])
  assert.deepEqual(history.releases, { history: { '1.0.5': { unused: 5 } } })
})

caseTest('batch append writes only the final reachable tree and no archives for an unchanged batch', {
  category: 'unit', reason: 'Prevents a bounded publication from uploading every discarded intermediate root when many components change together.',
}, async () => {
  const data = archive(), entries = Array.from({ length: 256 }, (_, index) => ({ key: `component/${index}`, value: { version: '1.0.0' } }))
  const tree = catalogTree(data.load, data.save), root = await tree.putMany(null, entries)
  assert.ok(data.counts().writes < 400, 'one final leaf per changed fact and only its shared final branch nodes')
  data.reset()
  assert.deepEqual(await catalogTree(data.load, data.save).putMany(root, entries.reverse()), root)
  assert.equal(data.counts().writes, 0)
  await assert.rejects(tree.putMany(root, [{ key: 'component/0', value: { version: '2.0.0' } }]), /immutable/)
  await assert.rejects(tree.putMany(root, [{ key: 'new', value: 1 }, { key: 'new', value: 2 }]), /conflicting/)
})

caseTest('catalog transitions retain newer complete releases and the first admission identity while rejecting version redefinition', {
  category: 'unit', reason: 'Exercises production discovery updates and immutable semantic indexes across a late old batch, a duplicate retry and a conflicting stable version.',
}, async () => {
  const { transitionCatalog } = await import('../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-transition.cjs')
  const data = archive()
  const candidate = (id: string, version: string) => ({ id, combination: { id: `combination-${id}`, version,
    projectDefault: true, scope: 'catalog', operationKey: id, source: { ref: 'main' }, createdAt: '2026-01-01T00:00:00Z', members: [] } })
  const newer = candidate('newer', '1.0.2'), older = candidate('older', '1.0.1')
  const changes = (item: ReturnType<typeof candidate>) => [
    { path: ['combinations', item.combination.id], value: item.combination },
    { path: ['environmentReleases', 'main', item.id], value: item },
  ]
  const initial = await transitionCatalog({ changes: changes(newer), load: data.load, save: data.save })
  const previous: CatalogCommit = { schemaVersion: 4, generation: 1, previous: null, ...initial, changes: [] }
  const late = await transitionCatalog({ previous, changes: changes(older), load: data.load, save: data.save })
  assert.deepEqual(late.current['main/default'], ['environmentReleases', 'main', 'newer'])
  assert.deepEqual(late.current['combination/default/unscoped'], ['combinations', newer.combination.id])
  data.reset()
  const repeated = await transitionCatalog({ previous: { ...previous, ...late, changes: [] }, changes: changes(older), load: data.load, save: data.save })
  assert.deepEqual(repeated.root, late.root)
  assert.deepEqual(repeated.changes, [])
  assert.equal(data.counts().writes, 0)
  const duplicate = { ...newer, id: 'same-combination-new-receipt' }
  const next = await transitionCatalog({ previous: { ...previous, ...late, changes: [] }, changes: [
    { path: ['environmentReleases', 'main', duplicate.id], value: duplicate },
  ], load: data.load, save: data.save })
  assert.deepEqual(await catalogTree(data.load).get(next.root, catalogTreeKey(['$mainCombinations', newer.combination.id])), {
    path: ['environmentReleases', 'main', newer.id],
  })
  await assert.rejects(transitionCatalog({ previous, changes: changes(candidate('conflicting', '1.0.2')), load: data.load, save: data.save }), /immutable/)
})

caseTest('catalog reads share the existing archive budget and reject elapsed reads instead of returning partial facts', {
  category: 'unit', reason: 'A controlled clock proves a slow archive cannot reset the logical read budget across cache entries.',
}, async () => {
  const now = Date.now, started = now()
  const reference = { registry: 'https://registry.example/', name: '@icode-teams/installation-fixture', version: '1.0.0', integrity: '', tarball: '' }
  let clock = started
  Date.now = () => clock
  try {
    const read = catalogArchiveReader(async () => { clock += 300_001; return Buffer.from('{}') })
    assert.equal((await read('a', reference)).toString(), '{}')
    await assert.rejects(read('b', reference), /time budget/)
    const data = archive(), root = await catalogTree(data.load, data.save).put(null, 'key', { value: 1 })
    const slow = catalogTree(async id => { clock += 600_001; return data.load(id) })
    await assert.rejects(slow.get(root, 'key'), /time budget/)
  } finally { Date.now = now }
})

caseTest('distinct historical sources and component selections cannot grow the current discovery slots', {
  category: 'unit', reason: 'A batch may retain arbitrarily many exact source/selection indexes in the immutable tree, while current discovery has a fixed set of publication families.',
}, async () => {
  const { transitionCatalog } = await import('../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-transition.cjs')
  const data = archive()
  const changes = Array.from({ length: 512 }, (_, index) => ({ path: ['combinations', `batch-${index}`], value: {
    id: `batch-${index}`, version: `1.0.${index}`, scope: `selected-${index}`, projectDefault: false, operationKey: `operation-${index}`,
    source: { ref: `feature/${index}` }, createdAt: '2026-01-01T00:00:00Z', members: [] } }))
  const result = await transitionCatalog({ changes, load: data.load, save: data.save })
  assert.deepEqual(Object.values(result.current), [['combinations', 'batch-511']])
  assert.equal(result.combinationCount, 512)
  const tree = catalogTree(data.load)
  for (const index of [0, 127, 511]) assert.deepEqual(await tree.get(result.root, catalogTreeKey(['$sourceCombination', 'unscoped', `feature/${index}`])), { path: ['combinations', `batch-${index}`] })
})

caseTest('bounded exact reads preserve admission membership and reject missing required facts', {
  category: 'unit', reason: 'Exercises the current tree reader after retiring the unused legacy point-reader path; optional misses cannot hide broken admission membership.',
}, async () => {
  const { catalogFacts, catalogFactKey, readCatalogSelection } = await import('../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs')
  const data = archive(), candidateId = 'a'.repeat(64), combinationId = 'b'.repeat(64)
  const catalog = { schemaVersion: 2 as const, revision: '0'.repeat(64),
    releases: { 'control-host': { '1.0.0': { componentId: 'control-host', version: '1.0.0' } } },
    platform: { '1.0.0': { version: '1.0.0' } }, bootstrap: { '1.0.0': { version: '1.0.0' } },
    features: { 'feature-a': { '1.0.0': { featureId: 'feature-a', version: '1.0.0' } } },
    combinations: { [combinationId]: { id: combinationId, members: ['control-host', 'platform', 'bootstrap'].map(componentId => ({ componentId, version: '1.0.0' })) } },
    environmentReleases: { main: { [candidateId]: { id: candidateId, combination: { id: combinationId } } }, prod: { [candidateId]: { candidateId } } } }
  const root = await catalogTree(data.load, data.save).putMany(null, catalogFacts(catalog as unknown as import('../../../release/contracts/catalog.js').ReleaseCatalogSnapshot).map(fact => ({ key: catalogFactKey(fact.path), value: fact.value })))
  const tree = catalogTree(data.load), read = (path: string[]) => tree.get(root, catalogFactKey(path))
  const selected = await readCatalogSelection(catalog.revision, read, [], [['environmentReleases', 'prod', candidateId], ['features', 'feature-a', '1.0.0'], ['releases', 'missing', '1.0.0']])
  for (const section of ['releases', 'platform', 'bootstrap', 'features', 'environmentReleases'] as const) assert.deepEqual(selected[section], catalog[section])
  await assert.rejects(readCatalogSelection(catalog.revision, path => path[0] === 'combinations' ? Promise.resolve(undefined) : read(path), [], [['environmentReleases', 'prod', candidateId]]), /required catalog fact is missing/)
  await assert.rejects(readCatalogSelection(catalog.revision, path => path[0] === 'releases' ? Promise.resolve(undefined) : read(path), [], [['combinations', combinationId]]), /required catalog fact is missing/)
  await assert.rejects(readCatalogSelection(catalog.revision, read, [], [['releases', '__proto__', '1.0.0']]), /invalid catalog fact path/)
})

caseTest('feature versions remain exact-readable without unused history indexes while component pagination stays intact', {
  category: 'unit', reason: 'Only releases have a history-page consumer; features retain immutable facts and current selection without a second unconsumed sequence.',
}, async () => {
  const { transitionCatalog } = await import('../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-transition.cjs')
  const { readComponentHistoryPage } = await import('../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs')
  const data = archive(), changes = ['1.0.0', '1.0.1'].flatMap(version => [
    { path: ['features', 'fixture', version], value: { featureId: 'fixture', version } },
    { path: ['releases', 'fixture', version], value: { componentId: 'fixture', version, sha256: 'a'.repeat(64) } },
  ])
  const transition = await transitionCatalog({ changes, load: data.load, save: data.save })
  const commit: CatalogCommit = { schemaVersion: 4, generation: 1, previous: null, ...transition, changes: [] }
  const exact = await readCatalogProjection({ ...commit, current: {} }, 'b'.repeat(64), data.load, [['features', 'fixture', '1.0.0']])
  assert.deepEqual(exact.features, { fixture: { '1.0.0': { featureId: 'fixture', version: '1.0.0' } } })
  const current = await readCatalogProjection(commit, 'b'.repeat(64), data.load)
  assert.deepEqual(Object.keys(current.features.fixture), ['1.0.1'])
  const tree = catalogTree(data.load)
  assert.equal(await tree.get(commit.root, catalogTreeKey(['$historyCounts', 'features', 'fixture'])), undefined)
  assert.equal(await tree.get(commit.root, catalogTreeKey(['$history', 'features', 'fixture', '1'])), undefined)
  const first = await readComponentHistoryPage(commit, 'b'.repeat(64), 'fixture', data.load, { limit: 1 })
  assert.deepEqual(Object.keys(first.catalog.releases.fixture), ['1.0.1'])
  const next = await readComponentHistoryPage(commit, 'b'.repeat(64), 'fixture', data.load, { limit: 1, before: first.nextBefore })
  assert.deepEqual(Object.keys(next.catalog.releases.fixture), ['1.0.0'])
  await assert.rejects(transitionCatalog({ previous: commit, changes: [{ path: ['features', 'fixture', '1.0.0'], value: { changed: true } }], load: data.load, save: data.save }), /immutable/)
})

caseTest('catalog transition and batch append bound concurrent archive loads while preserving deterministic roots', {
  category: 'unit', reason: 'Verifies concurrent radix reads stay bounded at 8 in-flight loads and yield the exact same root hash as serial insertion.',
}, async () => {
  const { transitionCatalog } = await import('../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-transition.cjs')
  const data = archive()
  const initialChanges = Array.from({ length: 64 }, (_, index) => ({
    path: ['releases', `comp-${index}`, '1.0.0'],
    value: { componentId: `comp-${index}`, version: '1.0.0', sha256: 'a'.repeat(64) },
  }))
  const first = await transitionCatalog({ changes: initialChanges, load: data.load, save: data.save })
  const previous: CatalogCommit = { schemaVersion: 4, generation: 1, previous: null, ...first, changes: [] }
  let active = 0, peak = 0
  const instrumentedLoad = async (id: string) => {
    active++
    if (active > peak) peak = active
    await new Promise(resolve => setTimeout(resolve, 2))
    try { return await data.load(id) } finally { active-- }
  }
  const nextChanges = [
    ...initialChanges,
    ...Array.from({ length: 16 }, (_, index) => ({
      path: ['releases', `comp-${index}`, '1.0.1'],
      value: { componentId: `comp-${index}`, version: '1.0.1', sha256: 'b'.repeat(64) },
    })),
  ]
  const second = await transitionCatalog({ previous, changes: nextChanges, load: instrumentedLoad, save: data.save })
  assert.ok(peak > 1, `expected concurrent archive loads, observed peak=${peak}`)
  assert.ok(peak <= 8, `expected bounded archive loads <= 8, observed peak=${peak}`)
  assert.equal(second.changes.length, 16)
  const verified = catalogTree(data.load)
  assert.deepEqual(await verified.get(second.root, catalogTreeKey(['releases', 'comp-0', '1.0.1'])), nextChanges[64]!.value)
  assert.deepEqual(await verified.get(second.root, catalogTreeKey(['releases', 'comp-63', '1.0.0'])), initialChanges[63]!.value)
})

caseTest('a new tree lookup cannot take an archive slot reserved for a waiting lookup', {
  category: 'unit', reason: 'A wide fact prefetch mixes new archive loads with queued loads; their handoff must preserve the physical concurrency cap.',
}, async () => {
  const data = archive(), writer = catalogTree(data.load, data.save)
  const keys = Array.from({ length: 10 }, (_, index) => catalogTreeKey(['platform', `1.0.${index}`]))
  const roots = await Promise.all(keys.map(key => writer.put(null, key, key)))
  const waiting: Array<() => void> = []
  let active = 0, peak = 0
  const tree = catalogTree(id => new Promise(resolve => {
    peak = Math.max(peak, ++active)
    waiting.push(() => { active--; resolve(data.bodies.get(id)!) })
  }))
  const reads = keys.slice(0, 9).map((key, index) => tree.get(roots[index]!, key))
  assert.equal(waiting.length, 8)

  waiting.shift()!()
  const last = Promise.resolve().then(() => tree.get(roots[9]!, keys[9]!))
  for (let round = 0; round < 2; round++) {
    await new Promise(resolve => setImmediate(resolve))
    waiting.splice(0).forEach(complete => complete())
  }

  assert.deepEqual(await Promise.all([...reads, last]), keys)
  assert.equal(peak, 8)
})

caseTest('catalog tree honors an explicit bounded maxActiveLoads and rejects out-of-range concurrency', {
  category: 'unit', reason: 'Read-only Control projections raise tree archive concurrency to 24 while keeping a strict upper bound and FIFO slot handoff.',
}, async () => {
  const data = archive(), writer = catalogTree(data.load, data.save)
  assert.throws(() => catalogTree(data.load, undefined, { maxActiveLoads: 0 }), /invalid catalog tree archive concurrency/)
  assert.throws(() => catalogTree(data.load, undefined, { maxActiveLoads: 33 }), /invalid catalog tree archive concurrency/)
  const keys = Array.from({ length: 26 }, (_, index) => catalogTreeKey(['platform', `2.0.${index}`]))
  const roots = await Promise.all(keys.map(key => writer.put(null, key, key)))
  const waiting: Array<() => void> = []
  let active = 0, peak = 0
  const tree = catalogTree(id => new Promise(resolve => {
    peak = Math.max(peak, ++active)
    waiting.push(() => { active--; resolve(data.bodies.get(id)!) })
  }), undefined, { maxActiveLoads: 24 })
  const reads = keys.slice(0, 25).map((key, index) => tree.get(roots[index]!, key))
  assert.equal(waiting.length, 24)
  waiting.shift()!()
  const last = Promise.resolve().then(() => tree.get(roots[25]!, keys[25]!))
  for (let round = 0; round < 3; round++) {
    await new Promise(resolve => setImmediate(resolve))
    waiting.splice(0).forEach(complete => complete())
  }
  assert.deepEqual(await Promise.all([...reads, last]), keys)
  assert.equal(peak, 24)
})
