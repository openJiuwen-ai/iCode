// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, writeFile, mkdir, rm, stat, readdir, open, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyHeartbeatNodes, createFileCommitter, createControlState } from '../../../src/state.js'
import { loadHeartbeatSnapshot } from '../../../src/heartbeat-snapshot.js'
import { loadDeploymentState, pruneDeploymentArchiveFiles, verifyDeploymentArchives, verifyReleaseSnapshotFiles } from '../../../src/persistence.js'
import { readDeploymentReleaseSnapshot, storeDeploymentReleaseSnapshot, migrateDeploymentHistory, compactDeploymentHistory } from '../../../../operations/applications/deployment/src/delivery/deployment-history.js'
import type { Store } from '../../../src/types.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { createOverviewApplication } from '../../support/overview-application.js'
import { createControlApplication } from '../../../src/assembly/application.js'
import { readControlSnapshot } from '../../support/control-snapshot.js'
import { createControlDeployment, serverProductBaseline } from '../../../src/assembly/deployment.js'
import { createMetricsRegistry } from '../../../../observability/telemetry/src/metrics/registry.js'

const emptyStore = (): Store => ({ users: [], sessions: [], automationTokens: [], nodes: [], configDesired: [], serverConfigReports: [], operationBatches: [],
  rollouts: [], featureRollouts: [], serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], deploymentPreviews: [], deployments: [], deploymentAuditRecords: [] })

caseTest('partial server upgrades preserve unchanged product members in the rollback baseline', {
  category: 'unit', reason: 'A single Host transaction must retain the other Host and plugins, restore changed identities and exclude newly installed members when selecting the previous product version.',
}, () => {
  const component = (id: string, version = '1.0.0') => ({ id, version, installation: { version, enabled: true, artifactSha256: version === '1.0.0' ? 'a'.repeat(64) : 'b'.repeat(64) } })
  const original = [component('control-host'), component('business-host'), component('team-groups-server')]
  const current = [component('control-host', '1.1.0'), ...original.slice(1), component('data-access-server')]
  assert.deepEqual(serverProductBaseline(current, [
    { release: { componentId: 'control-host' }, baseline: original[0]!.installation },
    { release: { componentId: 'data-access-server' } },
  ]), original)
})

caseTest('TEST Control restarts with its valid server installation hold and still rejects corrupt persisted holds', { category: 'harness', reason: 'Regression for the real materials switch failure: use production startup against an actual committed dev/test hold, with its identity retained through restart.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'test-installation-hold-')), file = join(root, 'server.json')
  try {
    const store = emptyStore(), hold = { candidateId: 'a'.repeat(64), createdBy: 'authorized-admin', createdAt: new Date().toISOString() }
    store.mainDeploymentHold = hold
    await createFileCommitter(file, undefined, store).commit({ store, operationsChanged: false })
    const app = await createOverviewApplication({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: file })
    try { assert.equal((await fetch(app.url + '/api/instance')).status, 401, 'the restarted Control serves its authenticated instance boundary') }
    finally { await app.close() }
    const persisted = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(persisted.mainDeploymentHold, hold)
    await writeFile(file, JSON.stringify({ ...persisted, mainDeploymentHold: { ...hold, candidateId: 'invalid' } }))
    await assert.rejects(createOverviewApplication({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: file }), /invalid persisted main installation hold/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('inline operation history is isolated before migration and its published bytes are reused on load', {
  category: 'unit', reason: 'Protects the rollback copy from in-place edits and detects redundant copies of a verified operation slot.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-inline-operations-')), file = join(root, 'state.json')
  try {
    const store = emptyStore()
    store.operations.push({
      id: 'op', nodeId: 'node', kind: 'refresh-state', createdAt: '2026-10-01T00:00:00.000Z', createdBy: 'admin', status: 'pending',
    })
    const expected = structuredClone(store.operations)
    const writer = createFileCommitter(file, undefined, store)
    const state = createControlState(store, writer, () => {})
    const failed = new Error('abort before migration')
    await assert.rejects(state.withStore(async () => {
      state.current.operations.pop()
      throw failed
    }), error => error === failed)
    assert.deepEqual(state.current.operations, expected)
    await state.withStore(async () => state.save())
    const { operationSnapshot: reference } = JSON.parse(await readFile(file, 'utf8'))
    const bytes = await readFile(file + '.operations.' + reference.slot + '.json')
    assert.equal(sha256(bytes), reference.sha256)
    assert.deepEqual(JSON.parse(bytes.toString()), expected)
    const reader = createFileCommitter(file, { reference, bytes }, state.current)
    assert.equal(reader.initialSnapshot.committedOperations, bytes)
    const next = await reader.commit({ store: state.current, operationsChanged: false })
    assert.equal(next.committedOperations, bytes)
    assert.deepEqual(JSON.parse(next.committed).operationSnapshot, reference)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('large operation history rolls back to the last published generation and rebuilds the pending index', {
  category: 'harness', reason: 'Checks real slot rotation, a failed root write, Unicode results, a restart and recovery without rereading the slot.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-operation-history-')), file = join(root, 'state.json')
  const store = emptyStore()
  const marker = '操作🙂\n"\\'
  const createdAt = '2026-10-01T00:00:00.000Z'
  store.operations = Array.from({ length: 8_200 }, (_, index) => ({
    id: 'op-' + index, nodeId: index < 2 ? 'pending-node' : 'node-' + index,
    createdBy: index % 2 ? marker : 'admin', kind: 'refresh-state', createdAt,
    ...(index < 2 ? { status: 'pending' as const } : {
      status: 'succeeded' as const, completedAt: index % 2 ? createdAt : '2026-10-02T00:00:00.000Z',
      result: { message: marker, index, ok: true },
    }),
  }))
  let app: Awaited<ReturnType<typeof createControlApplication>> | undefined
  let state!: ReturnType<typeof createControlState>
  const start = () => createControlApplication({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: file }, runtime => {
    state = runtime.state
    return { modules: [], routes: [] }
  })
  const verify = (expected: Store['operations']) => {
    assert.deepEqual(state.current.operations, expected)
    const pending = state.operationsByNode.get('pending-node')!
    assert.equal(state.operationsByNode.size, 1)
    assert.deepEqual(pending.map(item => item.id), expected.filter(item => item.status === 'pending').map(item => item.id))
    for (const item of pending) assert.equal(state.current.operations.find(row => row.id === item.id), item)
  }
  try {
    await createFileCommitter(file, undefined, store).commit({ store, operationsChanged: true })
    const original = JSON.parse(await readFile(file, 'utf8'))
    const slot = file + '.operations.' + original.operationSnapshot.slot + '.json'
    const bytes = Buffer.from(JSON.stringify(store.operations, null, 1))
    original.operationSnapshot.sha256 = sha256(bytes)
    await writeFile(slot, bytes, { flush: true })
    await writeFile(file, JSON.stringify(original), { flush: true })
    app = await start()
    verify(store.operations)
    const failed = new Error('discard in-memory edits')
    await rm(slot)
    await assert.rejects(state.withStore(async () => {
      state.current.operations[0]!.status = 'succeeded'
      state.current.operations.at(-1)!.result!.message = 'discard'
      throw failed
    }), error => error === failed)
    verify(store.operations)
    await writeFile(slot, bytes, { flush: true })
    await state.withStore(async () => state.save())
    const committed = await readFile(file, 'utf8')
    assert.deepEqual(JSON.parse(committed).operationSnapshot, original.operationSnapshot)
    assert.deepEqual(await readFile(slot), bytes)
    await mkdir(file + '.tmp')
    await assert.rejects(state.withStore(async () => {
      state.current.operations.splice(0, 1)
      await state.save(true)
    }), { path: file + '.tmp' })
    assert.equal(await readFile(file, 'utf8'), committed)
    verify(store.operations)
    await rm(file + '.tmp', { recursive: true })
    await state.withStore(async () => {
      state.current.operations[0]!.status = 'succeeded'
      state.current.operations[0]!.result = { message: marker }
      await state.save(true)
    })
    const expected = structuredClone(state.current.operations)
    const ref = JSON.parse(await readFile(file, 'utf8')).operationSnapshot
    assert.notEqual(ref.slot, original.operationSnapshot.slot)
    assert.deepEqual(ref, { slot: ref.slot, sha256: sha256(Buffer.from(JSON.stringify(expected))) })
    assert.equal(await readFile(file + '.operations.' + ref.slot + '.json', 'utf8'), JSON.stringify(expected))
    await assert.rejects(state.withStore(async () => {
      state.current.operations.length = 0
      throw failed
    }), error => error === failed)
    verify(expected)
    await app.close()
    app = await start()
    verify(expected)
  } finally { await app?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('identity commits leave cold deployment bytes untouched and release catalogs load only on demand', {
  category: 'unit', reason: 'Uses real files to verify cold-domain isolation, lazy snapshot payloads and the atomic state commit contract.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-purpose-')), file = join(root, 'server.json')
  try {
    const store = emptyStore()
    const releases = [{ componentId: 'large', version: '1.0.0', hostApi: '5', artifact: '中文'.repeat(500_000), sha256: 'a'.repeat(64), publisher: 'test' }] as ReleaseManifest[]
    const snapshot = storeDeploymentReleaseSnapshot(store, 'b'.repeat(64), releases, [], new Date().toISOString())
    const preview = { id: 'preview', releaseSnapshotId: snapshot.id, catalogRevision: snapshot.catalogRevision } as never
    const committer = createFileCommitter(file, undefined, store)
    await committer.commit({ store, operationsChanged: false })
    assert.equal(store.deploymentReleaseSnapshots!.length, 0, 'persisted catalog payload must leave the working state')
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    assert.ok(!Object.hasOwn(manifest, 'deploymentPreviews') && !Object.hasOwn(manifest, 'deploymentReleaseSnapshots'))
    assert.ok((await stat(file)).size < 4096, 'the hot root must not contain the historical catalog')
    const history = `${file}.deployments.${manifest.deploymentSnapshot.slot}.json`
    const before = await readFile(history)
    const modified = (await stat(history)).mtimeMs
    store.deploymentPreviews = [{ toJSON() { throw new Error('cold domain was visited') } }] as never
    await committer.commit({ store, operationsChanged: false, scope: 'identity' })
    assert.deepEqual(await readFile(history), before)
    assert.equal((await stat(history)).mtimeMs, modified)
    const restored = JSON.parse(await readFile(file, 'utf8'))
    await loadDeploymentState(file, restored)
    await verifyReleaseSnapshotFiles(file, restored)
    assert.equal(restored.deploymentReleaseSnapshots, undefined, 'restart retains only the file index')
    assert.deepEqual((await readDeploymentReleaseSnapshot(restored, preview)).releases, releases)
    const catalog = join(`${file}.release-snapshots`, `${snapshot.id}.json`)
    await writeFile(catalog, '{}')
    await assert.rejects(readDeploymentReleaseSnapshot(restored, preview), /integrity/)
    await assert.rejects(verifyReleaseSnapshotFiles(file, restored), /integrity/)
    await rm(catalog)
    await assert.rejects(verifyReleaseSnapshotFiles(file, restored), /unavailable/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('failed business-domain root publication preserves committed history through rollback and restart', {
  category: 'unit', reason: 'Injects a main-file failure after preparing deployment bytes and checks both in-memory rollback and disk recovery.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-purpose-atomic-')), file = join(root, 'server.json')
  try {
    const store = emptyStore()
    const committer = createFileCommitter(file, undefined, store)
    const state = createControlState(store, committer, () => {})
    await state.save()
    const committed = await readFile(file, 'utf8')
    await mkdir(`${file}.tmp`)
    await assert.rejects(state.withStore(async () => {
      state.current.deploymentAuditRecords!.push({ id: 'candidate' } as never)
      storeDeploymentReleaseSnapshot(state.current, 'b'.repeat(64), [], [], new Date().toISOString())
      await state.save()
    }))
    assert.equal(state.current.deploymentAuditRecords!.length, 0)
    assert.equal(state.current.deploymentReleaseSnapshotFiles!.length, 0, 'prepared catalog files cannot publish themselves')
    assert.equal(state.current.deploymentReleaseSnapshots!.length, 0)
    assert.equal(await readFile(file, 'utf8'), committed)
    const restored = JSON.parse(committed)
    await loadDeploymentState(file, restored)
    assert.equal(restored.deploymentAuditRecords.length, 0)
    await rm(`${file}.tmp`, { recursive: true })
    await state.withStore(async () => { state.current.deploymentAuditRecords!.push({ id: 'committed' } as never); await state.save() })
    const latestRoot = await readFile(file, 'utf8')
    const latest = JSON.parse(latestRoot)
    const history = `${file}.deployments.${latest.deploymentSnapshot.slot}.json`
    await writeFile(history, '{}')
    await assert.rejects(loadDeploymentState(file, latest), /integrity/)
    latest.deploymentSnapshot.sha256 = sha256(Buffer.from('{}'))
    await assert.rejects(loadDeploymentState(file, latest), /invalid deployment snapshot content/)
    await rm(history)
    await assert.rejects(loadDeploymentState(file, JSON.parse(await readFile(file, 'utf8'))), /unavailable/)
    assert.equal(await readFile(file, 'utf8'), latestRoot, 'rejected recovery must not rewrite the committed root')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('file-backed release identities deduplicate new previews and retain reference validation', {
  category: 'unit', reason: 'Ensures a reused catalog does not return to memory or acquire a second persisted identity.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-purpose-dedup-')), file = join(root, 'server.json')
  try {
    const store = emptyStore(), revision = 'b'.repeat(64)
    const releases = [{ componentId: 'one', version: '1.0.0', hostApi: '5', artifact: 'artifact.zip', sha256: 'a'.repeat(64), publisher: 'test' }] as ReleaseManifest[]
    const first = storeDeploymentReleaseSnapshot(store, revision, releases, [], new Date().toISOString())
    const committer = createFileCommitter(file, undefined, store)
    await committer.commit({ store, operationsChanged: false })
    const reused = storeDeploymentReleaseSnapshot(store, revision, releases, [], new Date(Date.now() + 1000).toISOString())
    assert.equal(first.id, reused.id)
    assert.equal(store.deploymentReleaseSnapshots!.length, 0)
    assert.equal(store.deploymentReleaseSnapshotFiles!.length, 1)
    assert.equal(migrateDeploymentHistory(store), false)
    store.deploymentReleaseSnapshotFiles = []
    storeDeploymentReleaseSnapshot(store, revision, releases, [], new Date(Date.now() + 2000).toISOString())
    await committer.commit({ store, operationsChanged: false })
    assert.equal(store.deploymentReleaseSnapshotFiles!.length, 1)
    store.deploymentReleaseSnapshotFiles![0].sha256 = 'invalid'
    assert.throws(() => migrateDeploymentHistory(store), /invalid/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const settledPair = (store: Store, sequence: number) => {
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString()
  const catalog = storeDeploymentReleaseSnapshot(store, 'b'.repeat(64), [], [], createdAt)
  const planBody = { schemaVersion: 2 as const, catalogRevision: catalog.catalogRevision, createdBy: 'owner', createdAt, prepareDeadline: createdAt,
    hosts: [{ nodeId: 'device', role: 'client' as const, requiresConfirmation: false, transactionComponentIds: ['test'], components: [{ enabled: true, change: true, baseline: null,
      release: { componentId: 'test', version: '1.0.0', hostApi: '2', artifact: 'artifact.zip', sha256: 'a'.repeat(64), publisher: 'test' } }] }] }
  const plan = { ...planBody, id: sha256(Buffer.from(JSON.stringify(planBody))) }
  const requestId = sha256(Buffer.from(`request-${sequence}`))
  const preview = { id: requestId, createdBy: 'owner', createdAt, catalogRevision: catalog.catalogRevision, releaseSnapshotId: catalog.id,
    selection: { nodeIds: ['device'], targets: [{ componentId: 'test', version: '1.0.0' }] }, hostTargets: [], desiredTargets: [{ nodeId: 'device', targets: [{ componentId: 'test', version: '1.0.0' }] }],
    predecessorIds: [], predecessorHosts: [], plan, authorizedAt: createdAt, childPlanId: plan.id,
    compatibilityWarnings: [{ nodeId: 'other', componentId: 'test', affectedFeature: 'test', dependencyId: 'peer', requiredRange: '*', reason: 'old installation' }] }
  const execution = { requestId, plan, serverOperations: [], hosts: [{ nodeId: 'device', phase: 'completed' as const, preparationId: 'c'.repeat(64), updatedAt: createdAt }] }
  store.deploymentPreviews!.push(preview); store.deployments!.push(execution)
  return { preview, execution }
}

caseTest('settled deployment records share immutable plan bytes and stay cold across queries and restart', {
  category: 'unit', reason: 'Verifies real archive files, bounded list DTOs, precise status lookup, full-record recovery and integrity rejection.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-archive-')), file = join(root, 'server.json')
  try {
    const store = emptyStore(), pair = settledPair(store, 1)
    const state = createControlState(store, createFileCommitter(file, undefined, store), () => {})
    await state.withStore(async () => state.save())
    assert.equal(state.current.deployments!.length, 0); assert.equal(state.current.deploymentPreviews!.length, 0)
    assert.equal((await readdir(`${file}.deployment-plans`)).length, 1, 'preview and execution reference exactly the same frozen plan bytes')
    const entries = state.current.deploymentArchives!
    assert.equal(entries.length, 2); assert.equal(entries[0]!.planSha256, entries[1]!.planSha256)
    const { deploymentStatus, deploymentList, readDeploymentRecord } = await import('../../../../operations/applications/deployment/src/delivery/deployment-archive.js')
    assert.equal(deploymentStatus(state.current, pair.preview.id).execution!.plan.id, pair.execution.plan.id)
    assert.equal(deploymentStatus(state.current, pair.execution.plan.id).execution!.hosts[0]!.phase, 'completed')
    assert.equal(Object.hasOwn(deploymentList(state.current, 1).executions[0]!.plan.hosts[0]!, 'components'), false)
    assert.deepEqual(await readDeploymentRecord(state.current, 'preview', pair.preview.id), pair.preview)
    assert.deepEqual(await readDeploymentRecord(state.current, 'execution', pair.execution.plan.id), pair.execution)
    assert.equal(state.current.deployments!.length, 0, 'a detail query cannot populate the live execution inventory')
    const restored = JSON.parse(await readFile(file, 'utf8')) as Store
    await loadDeploymentState(file, restored); await verifyDeploymentArchives(file, restored)
    assert.deepEqual(await readDeploymentRecord(restored, 'execution', pair.execution.plan.id), pair.execution)
    assert.equal(restored.deployments!.length, 0)
    const planFile = join(`${file}.deployment-plans`, `${entries[0]!.planSha256}.json`)
    await writeFile(planFile, '{}')
    await assert.rejects(readDeploymentRecord(restored, 'execution', pair.execution.plan.id), /integrity/)
    await assert.rejects(verifyDeploymentArchives(file, restored), /integrity/)
    await rm(planFile)
    await assert.rejects(verifyDeploymentArchives(file, restored), /unavailable/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('cold deployment retention preserves cross-record references and warning summaries without loading plans', {
  category: 'unit', reason: 'Exercises the existing settled-history ceiling over archived metadata, executable previews and per-device rollback owners.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-archive-retention-')), file = join(root, 'server.json')
  try {
    const store = emptyStore(), pairs = Array.from({ length: 300 }, (_, index) => settledPair(store, index))
    const state = createControlState(store, createFileCommitter(file, undefined, store), () => {})
    await state.withStore(async () => state.save())
    const oldest = pairs[0]!
    const queued = { ...pairs.at(-1)!.preview, id: 'd'.repeat(64), predecessorIds: [oldest.execution.plan.id], childPlanId: undefined }
    state.current.deploymentPreviews!.push(queued)
    await state.withStore(async () => { const removed = compactDeploymentHistory(state.current); assert.equal(removed.executions, 43); await state.save() })
    const entries = state.current.deploymentArchives!
    assert.equal(entries.filter(item => item.kind === 'execution').length, 257)
    assert.ok(entries.some(item => item.id === oldest.preview.id), 'a retained predecessor keeps its request record')
    assert.ok(entries.filter(item => item.kind === 'execution').every(item => item.summary!.warningCount === 1), 'cold previews retain their warning totals')
    assert.equal(state.current.deploymentAuditRecords!.filter(item => item.kind === 'execution').length, 43)
    assert.equal(state.current.deployments!.length, 0)
    const { deploymentList } = await import('../../../../operations/applications/deployment/src/delivery/deployment-archive.js')
    assert.equal(deploymentList(state.current, 1).executions.length, 20)
    assert.equal(deploymentList(state.current, 13).executions.length, 17)
    assert.equal(deploymentList(state.current, 14).executions.length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Control Store queue metrics separate waiting and active work through rollback and rejected reads', {
  category: 'unit', reason: 'Holds the real Store with a promise and verifies FIFO order, durations and gauge cleanup without wall-clock thresholds.',
}, async () => {
  const store = emptyStore()
  const metrics = createMetricsRegistry()
  const events: string[] = []
  const state = createControlState(store, createFileCommitter('unused', undefined, store), () => { events.push('restore') }, { queueMetrics: metrics })
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const owner = state.readStore(async () => { events.push('owner'); enter(); await gate })
  await entered
  const write = assert.rejects(state.withStore(async () => {
    events.push('write')
    throw new Error('write rejected')
  }), /write rejected/)
  const read = assert.rejects(state.readStore(async () => {
    events.push('read')
    throw new Error('read rejected')
  }), /read rejected/)
  const last = state.withStore(async () => { events.push('last') })
  try {
    assert.equal(state.queueDepth, 3)
    assert.equal(state.active, true)
    assert.deepEqual(events, ['owner'])
    assert.equal(metrics.snapshot().histograms.find(point => point.name === 'icode_control_store_queue_wait_seconds')?.count, 1)
  } finally { release() }
  await Promise.all([owner, write, read, last, state.idle])
  assert.deepEqual(events, ['owner', 'write', 'restore', 'read', 'last'])
  assert.equal(state.queueDepth, 0)
  assert.equal(state.active, false)
  const { histograms } = metrics.snapshot()
  for (const operation of ['read', 'write']) {
    const wait = histograms.find(point => point.name === 'icode_control_store_queue_wait_seconds' && point.labels.operation === operation)
    assert.equal(wait?.count, 2)
    assert.ok(wait && wait.sum > 0)
    for (const outcome of ['ok', 'error']) {
      const held = histograms.find(point => point.name === 'icode_control_store_hold_seconds' && point.labels.operation === operation && point.labels.outcome === outcome)
      assert.equal(held?.count, 1)
      assert.ok(held && held.sum >= 0)
    }
  }
  await state.close()
})

caseTest('archive preparation cannot publish a failed root and rejected reads do not restore the store', {
  category: 'unit', reason: 'Injects a failure after immutable record preparation and checks rollback, durable status, restart and the read/write boundary.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-archive-atomic-')), file = join(root, 'server.json')
  try {
    const store = emptyStore(), pair = settledPair(store, 1)
    let restores = 0
    const state = createControlState(store, createFileCommitter(file, undefined, store), () => { restores++ })
    await state.withStore(async () => state.save())
    const committed = await readFile(file, 'utf8'), reference = state.current
    await assert.rejects(state.readStore(async () => { throw new Error('unauthorized') }), /unauthorized/)
    assert.equal(restores, 0); assert.equal(state.current, reference)
    const { readDeploymentRecord } = await import('../../../../operations/applications/deployment/src/delivery/deployment-archive.js')
    await mkdir(`${file}.tmp`)
    await assert.rejects(state.withStore(async () => {
      const value = (await readDeploymentRecord(state.current, 'execution', pair.execution.plan.id))!
      value.error = 'uncommitted'; state.current.deployments!.push(value); await state.save()
    }))
    assert.equal(restores, 1); assert.equal(await readFile(file, 'utf8'), committed)
    assert.equal((await readDeploymentRecord(state.current, 'execution', pair.execution.plan.id))!.error, undefined)
    assert.equal(state.current.deployments!.length, 0)
    const restored = JSON.parse(committed) as Store
    await loadDeploymentState(file, restored); await verifyDeploymentArchives(file, restored)
    assert.equal((await readDeploymentRecord(restored, 'execution', pair.execution.plan.id))!.error, undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('deployment archive cleanup preserves both checkpoint slots and rejects malformed cleanup references', {
  category: 'unit', reason: 'Checks real immutable file ownership and rollback-slot retention across successive terminal record revisions.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-archive-cleanup-')), file = join(root, 'server.json')
  try {
    const store = emptyStore(), pair = settledPair(store, 1)
    const state = createControlState(store, createFileCommitter(file, undefined, store), () => {})
    const { readDeploymentRecord } = await import('../../../../operations/applications/deployment/src/delivery/deployment-archive.js')
    await state.withStore(async () => state.save())
    const first = state.current.deploymentArchives!.find(item => item.kind === 'execution')!.sha256
    const revise = (error: string) => state.withStore(async () => {
      const value = (await readDeploymentRecord(state.current, 'execution', pair.execution.plan.id))!
      value.error = error; state.current.deployments!.push(value); await state.save()
    })
    await revise('first revision')
    await pruneDeploymentArchiveFiles(file)
    await stat(join(`${file}.deployment-records`, `${first}.json`))
    const second = state.current.deploymentArchives!.find(item => item.kind === 'execution')!.sha256
    await revise('second revision')
    const unknown = join(`${file}.deployment-records`, 'operator-note.txt')
    await writeFile(unknown, 'unowned file')
    assert.equal(await pruneDeploymentArchiveFiles(file), 1)
    await assert.rejects(stat(join(`${file}.deployment-records`, `${first}.json`)), { code: 'ENOENT' })
    await stat(join(`${file}.deployment-records`, `${second}.json`))
    assert.equal(await readFile(unknown, 'utf8'), 'unowned file')
    const rootValue = JSON.parse(await readFile(file, 'utf8'))
    const otherSlot = rootValue.deploymentSnapshot.slot === 0 ? 1 : 0
    await writeFile(`${file}.deployments.${otherSlot}.json`, '{}')
    await assert.rejects(pruneDeploymentArchiveFiles(file), /invalid deployment checkpoint/)
    await stat(join(`${file}.deployment-records`, `${second}.json`))
  } finally { await rm(root, { recursive: true, force: true }) }
})

function heartbeatFleet(size: number) {
  const store = emptyStore()
  store.nodes = Array.from({ length: size }, (_, index) => ({
    id: `node-${index}`, credentialHash: `credential-${index}`, userId: 'owner', platform: 'linux' as const,
    hostname: `host-${index}`, components: [], lastSeenAt: '2026-01-01T00:00:00.000Z', health: 'healthy' as const,
  }))
  return store
}

caseTest('idle heartbeats leave unrelated nodes untouched and still reject conflicting attachments and invalid reports', {
  category: 'harness', reason: 'Exercises the authenticated route against real deployment and update owners, including validation and rollback after a deferred heartbeat.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'idle-heartbeat-')), file = join(root, 'control.json')
  const store = heartbeatFleet(64)
  store.nodes[63]!.credentialHash = sha256(Buffer.from('idle-credential'))
  let app: Awaited<ReturnType<typeof createControlApplication>> | undefined
  let state!: ReturnType<typeof createControlState>
  try {
    await createFileCommitter(file, undefined, store).commit({ store, operationsChanged: true })
    app = await createControlApplication({ dataFile: file, environmentPlugins: { defaults: [], disabled: [], config: {} } }, runtime => {
      state = runtime.state
      const deployment = createControlDeployment(runtime)
      return { modules: [deployment], routes: [deployment.routes.heartbeat] }
    })
    const beat = (extra = {}) => fetch(app!.url + '/api/node/heartbeat', {
      method: 'POST', headers: { authorization: 'Bearer idle-credential', 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'node-63', hostname: 'host-63', platform: 'linux', components: [], ...extra }),
    })
    const initial = await beat()
    assert.equal(initial.status, 200)
    const expected = await initial.json()
    const unrelated = state.current.nodes[0]!, id = unrelated.id
    let reads = 0
    Object.defineProperty(unrelated, 'id', { configurable: true, enumerable: true, get() { reads++; return id } })
    const steady = await beat()
    assert.equal(steady.status, 200)
    assert.deepEqual(await steady.json(), expected)
    assert.equal(reads, 0, 'idle heartbeat enumerated unrelated device IDs')
    const seen = state.current.nodes[63]!.lastSeenAt
    const conflict = await beat({ attachedEndpoints: [{ endpointId: id }] })
    assert.equal(conflict.status, 400)
    assert.match(await conflict.text(), /conflicts with a registered device/)
    for (const invalid of [{ heldDeployment: {} }, { clientUpdateReport: {} }, { knownClientUpdateTarget: {} }, { pluginRetirementReports: [{}] }]) {
      const response = await beat(invalid)
      assert.equal(response.status, 400)
      await response.text()
    }
    assert.equal(state.current.nodes[63]!.lastSeenAt, seen)
    await app.close()
    app = undefined
    assert.equal((await readControlSnapshot(file)).nodes[63].lastSeenAt, seen)
  } finally { await app?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('default heartbeat commits remain readable by array-only Control through rollback and re-upgrade', {
  category: 'unit', reason: 'Uses the pre-upgrade array contract directly after each durable write, partial timestamp flush and restart, without the manifest reader.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-rollback-')), file = join(root, 'control.json')
  const index = `${file}.nodes.json`
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: file }
  let state!: ReturnType<typeof createControlState>
  const open = () => createControlApplication(options, runtime => {
    state = runtime.state
    return { modules: [], routes: [] }
  })
  const readOld = async (count: number) => {
    const { nodes } = JSON.parse(await readFile(file, 'utf8')) as Store
    const rows = JSON.parse(await readFile(index, 'utf8'))
    assert.ok(Array.isArray(rows))
    assert.equal(rows.length, count)
    applyHeartbeatNodes(nodes, rows)
    assert.deepEqual(nodes, state.current.nodes)
    return nodes
  }
  let app: Awaited<ReturnType<typeof open>> | undefined
  try {
    app = await open()
    for (const size of [17, 24, 65]) {
      state.current.nodes = heartbeatFleet(size).nodes
      await state.save()
      const first = state.current.nodes[0]!
      first.hostname = 'first'
      await state.save(false, { nodes: [first], releases: [] })
      await readOld(1)
      const last = state.current.nodes.at(-1)!
      last.lastSeenAt = '2026-02-01T00:00:00.000Z'
      await state.save(false, { nodes: [last], releases: [], deferNodes: true })
      await state.flushNodes()
      await readOld(2)
      await app.close()
      app = await open()
      const batch = state.current.nodes.slice(1, -1)
      for (const node of batch) node.hostname = 'updated-' + node.id
      await state.save(false, { nodes: batch, releases: [] })
      const old = await readOld(size)
      assert.equal(old[0]!.hostname, 'first')
      assert.equal(old.at(-1)!.lastSeenAt, last.lastSeenAt)
      await app.close()
      old[0]!.hostname = 'from-rollback'
      await writeFile(index, JSON.stringify(old))
      app = await open()
      assert.deepEqual(state.current.nodes, old)
    }
    await state.save()
    await app.close()
    app = await open()
    const node = state.current.nodes[1]!
    node.hostname = 'new-generation'
    await state.save(false, { nodes: [node], releases: [] })
    await readOld(1)
  } finally { await app?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('array checkpoints publish only committed heartbeat fields and fence stale rows across rollback', {
  category: 'unit', reason: 'Exercises a real root replacement with an old array reader, unrelated mutations, deletion, repeated IDs, cold references and a later failed request.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-array-checkpoint-')), file = join(root, 'control.json')
  const store = heartbeatFleet(512)
  store.nodes[0]!.productVersionProtocol = 1
  const state = createControlState(store, createFileCommitter(file, undefined, store), () => {})
  const index = file + '.nodes.json'
  const readLegacy = async () => {
    const base = JSON.parse(await readFile(file, 'utf8'))
    const rows = JSON.parse(await readFile(index, 'utf8'))
    assert.ok(Array.isArray(rows))
    applyHeartbeatNodes(base.nodes, rows)
    return base
  }
  try {
    await state.save()
    const before = JSON.parse(await readFile(file, 'utf8'))
    const batch = store.nodes.slice(0, 127)
    for (const node of batch) {
      node.hostname = 'first-' + node.id
      await state.save(false, { nodes: [node], releases: [] })
    }
    const first = store.nodes[0]!
    first.hostname = 'updated'
    await state.save(false, { nodes: [first, first], releases: [] })
    assert.equal(JSON.parse(await readFile(index, 'utf8')).length, 127)
    const oldIndex = await readFile(index, 'utf8')
    const last = store.nodes.at(-1)!
    last.hostname = 'checkpoint'
    delete first.productVersionProtocol
    first.userId = 'not-a-heartbeat-field'
    store.nodes[300]!.hostname = 'unrelated'
    store.mainDeploymentHold = { candidateId: 'a'.repeat(64), createdBy: 'uncommitted', createdAt: new Date().toISOString() }
    await state.save(false, { nodes: [first, last], releases: [] })
    assert.equal(await readFile(index, 'utf8'), oldIndex)
    const saved = await readLegacy()
    assert.notEqual(saved.nodes[0].heartbeatRevision, before.nodes[0].heartbeatRevision)
    assert.ok(store.nodes.every(node => node.heartbeatRevision === saved.nodes[0].heartbeatRevision))
    assert.equal(saved.nodes[0].hostname, 'updated')
    assert.equal(saved.nodes[0].productVersionProtocol, undefined)
    assert.equal(saved.nodes[0].userId, 'owner')
    assert.equal(saved.nodes[126].hostname, 'first-node-126')
    assert.equal(saved.nodes[300].hostname, 'host-300')
    assert.equal(saved.nodes.at(-1).hostname, 'checkpoint')
    assert.equal(saved.mainDeploymentHold, undefined)
    assert.deepEqual(saved.operationSnapshot, before.operationSnapshot)
    assert.deepEqual(saved.deploymentSnapshot, before.deploymentSnapshot)
    assert.equal(saved.clientUpdateProgressRevision, before.clientUpdateProgressRevision)
    await assert.rejects(state.withStore(async () => { throw new Error('discard unrelated mutations') }), /discard unrelated/)
    assert.deepEqual(state.current.nodes, saved.nodes)
    const next = state.current.nodes[250]!
    next.hostname = 'next'
    await state.save(false, { nodes: [next], releases: [] })
    assert.equal(JSON.parse(await readFile(index, 'utf8')).length, 1)
    assert.deepEqual((await readLegacy()).nodes, state.current.nodes)
    assert.deepEqual((await readControlSnapshot(file)).nodes, state.current.nodes)
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('successive array checkpoints preserve committed rows and reset their index after a fleet change', {
  category: 'unit', reason: 'Checks encoded node boundaries, disjoint batches, full commits and a failed credential match against disk and rollback state.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-array-generations-')), file = join(root, 'control.json')
  const store = heartbeatFleet(384)
  const marker = '测🙂\n"}],"nodes":[{"heartbeatRevision":"\\'
  store.nodes[0]!.userId = marker
  store.nodes[300]!.hostname = marker
  const state = createControlState(store, createFileCommitter(file, undefined, store), () => {})
  const save = (nodes: Store['nodes']) => state.save(false, { nodes, releases: [] })
  const prime = async (start: number) => {
    const batch = state.current.nodes.slice(start, start + 127)
    for (const node of batch) node.hostname = marker + node.id
    for (let i = 0; i < 5; i++) await save(batch)
  }
  try {
    await state.save()
    const revisions = new Set([store.nodes[0]!.heartbeatRevision])
    for (const start of [0, 128]) {
      await prime(start)
      const last = store.nodes[start + 127]!
      last.hostname = marker + last.id
      await save([last])
      const saved = JSON.parse(await readFile(file, 'utf8'))
      revisions.add(saved.nodes[0].heartbeatRevision)
      assert.deepEqual(saved.nodes, store.nodes)
      assert.deepEqual((await readControlSnapshot(file)).nodes, store.nodes)
    }
    assert.equal(revisions.size, 3)
    store.nodes.reverse()
    store.nodes[0]!.userId = 'new owner'
    store.nodes[0]!.credentialHash = 'new credential'
    await state.save()
    await prime(0)
    const previous = await readFile(file, 'utf8')
    await assert.rejects(state.withStore(async () => {
      const node = state.current.nodes[127]!
      node.credentialHash = 'uncommitted credential'
      await save([node])
    }), /does not match the committed fleet/)
    assert.equal(await readFile(file, 'utf8'), previous)
    const retry = state.current.nodes[127]!
    retry.hostname = marker
    await save([retry])
    const committed = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(committed.nodes[0].userId, 'new owner')
    assert.equal(committed.nodes[127].hostname, marker)
    assert.equal(committed.nodes.at(-1).userId, marker)
    assert.deepEqual(committed.nodes, state.current.nodes)
    assert.deepEqual((await readControlSnapshot(file)).nodes, committed.nodes)
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('large partial timestamp batches do not rewrite the fleet or force an immediate checkpoint', {
  category: 'unit', reason: 'Checks the published bytes for a sparsely active fleet and a large unrelated root before and after the first durable report.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-array-sparse-')), file = join(root, 'control.json')
  const store = heartbeatFleet(5000)
  const state = createControlState(store, createFileCommitter(file, undefined, store), () => {})
  try {
    await state.save()
    const before = await readFile(file, 'utf8')
    const batch = store.nodes.slice(0, 128)
    for (const node of batch) node.lastSeenAt = '2026-02-03T04:05:06.000Z'
    await state.save(false, { nodes: batch, releases: [], deferNodes: true })
    await state.flushNodes()
    assert.equal(await readFile(file, 'utf8'), before)
    const first = await readFile(file + '.nodes.json', 'utf8')
    assert.equal(JSON.parse(first).length, batch.length)
    assert.ok(Buffer.byteLength(first) < Buffer.byteLength(before) / 20)
    const last = store.nodes.at(-1)!
    last.hostname = 'new-durable-report'
    await state.save(false, { nodes: [last], releases: [] })
    assert.equal(await readFile(file, 'utf8'), before)
    assert.equal(JSON.parse(await readFile(file + '.nodes.json', 'utf8')).length, batch.length + 1)
    assert.deepEqual((await readControlSnapshot(file)).nodes, store.nodes)
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('failed array checkpoint keeps the old root and deferred timestamps retryable', {
  category: 'harness', reason: 'Fails FileHandle.sync at the root commit and verifies delayed flush, generation isolation and in-memory restoration from the new root.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-array-sync-')), file = join(root, 'control.json')
  const store = heartbeatFleet(300)
  const state = createControlState(store, createFileCommitter(file, undefined, store), () => {}, { heartbeatFlushMs: 60_000 })
  try {
    await state.save()
    const initial = await readFile(file, 'utf8')
    const batch = store.nodes.slice(0, 127)
    for (const node of batch) {
      node.hostname = 'confirmed-' + node.id
      await state.save(false, { nodes: [node], releases: [] })
    }
    const old = await readFile(file + '.nodes.json', 'utf8')
    const deferred = store.nodes[200]!, seen = '2026-02-03T04:05:06.000Z'
    deferred.lastSeenAt = seen
    await state.save(false, { nodes: [deferred], releases: [], deferNodes: true })
    const handle = await open(file, 'r')
    const prototype: FileHandle = Object.getPrototypeOf(handle)
    await handle.close()
    const sync = prototype.sync
    const failure = new Error('checkpoint sync failed')
    prototype.sync = async () => { throw failure }
    try {
      await assert.rejects(state.withStore(async () => {
        const node = state.current.nodes[0]!
        node.hostname = 'rejected'
        await state.save(false, { nodes: [node], releases: [] })
      }), error => error === failure)
    } finally { prototype.sync = sync }
    assert.equal(await readFile(file, 'utf8'), initial)
    assert.equal(await readFile(file + '.nodes.json', 'utf8'), old)
    assert.equal(state.current.nodes[0]!.hostname, 'confirmed-node-0')
    assert.equal(state.current.nodes[200]!.lastSeenAt, seen)
    assert.notEqual((await readControlSnapshot(file)).nodes[200].lastSeenAt, seen)
    await state.flushNodes()
    assert.equal(await readFile(file, 'utf8'), initial)
    assert.equal((await readControlSnapshot(file)).nodes[200].lastSeenAt, seen)
    await state.save(false, { nodes: [state.current.nodes[0]!], releases: [] })
    assert.notEqual(await readFile(file, 'utf8'), initial)
    const saved = await readControlSnapshot(file)
    assert.equal(saved.nodes[200].lastSeenAt, seen)
    assert.equal(saved.nodes[0].hostname, 'confirmed-node-0')
    await assert.rejects(state.withStore(async () => { throw failure }), error => error === failure)
    assert.deepEqual(state.current.nodes, saved.nodes)
    assert.equal(state.nodesByCredential.get('credential-200'), state.current.nodes[200])
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('startup converts validated manifests atomically before serving an array-only rollback target', {
  category: 'unit', reason: 'Covers inline and external rows, failed conversion, stale generations and restarting with a legacy reader before another heartbeat.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-downgrade-')), file = join(root, 'control.json')
  const index = `${file}.nodes.json`
  const store = heartbeatFleet(65)
  store.observationStoreVersion = 2
  const writer = createControlState(store, createFileCommitter(file, undefined, store, undefined, { oldestHeartbeatReader: 'segmented' }), () => {})
  let app: Awaited<ReturnType<typeof createControlApplication>> | undefined
  const open = () => createControlApplication({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: file }, () => ({ modules: [], routes: [] }))
  try {
    await writer.save()
    for (const nodes of [store.nodes.slice(0, 32), store.nodes.slice(30, 33)]) {
      for (const node of nodes) node.hostname += '-changed'
      await writer.save(false, { nodes, releases: [] })
    }
    await writer.close()
    const manifest = await readFile(index, 'utf8')
    assert.equal(JSON.parse(manifest).segments.length, 1)
    await mkdir(index + '.tmp')
    await assert.rejects(open())
    assert.equal(await readFile(index, 'utf8'), manifest)
    await rm(index + '.tmp', { recursive: true })
    app = await open()
    const rows = JSON.parse(await readFile(index, 'utf8'))
    assert.ok(Array.isArray(rows))
    const base = JSON.parse(await readFile(file, 'utf8')) as Store
    applyHeartbeatNodes(base.nodes, rows)
    assert.deepEqual(base.nodes, store.nodes)
    await app.close()
    app = undefined
    const next = heartbeatFleet(65)
    next.observationStoreVersion = 2
    await createFileCommitter(file, undefined, next).commit({ store: next, operationsChanged: true })
    await writeFile(index, manifest)
    app = await open()
    assert.ok(Array.isArray(JSON.parse(await readFile(index, 'utf8'))))
    assert.deepEqual((await readControlSnapshot(file)).nodes, next.nodes)
  } finally { await app?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('interleaved durable heartbeats share a bounded set of files and restore the latest row for each node', {
  category: 'unit', reason: 'Counts committed files and references across block switches, repeated nodes and merges without relying on filesystem timing.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-interleaved-')), file = join(root, 'control.json')
  const store = heartbeatFleet(128)
  const state = createControlState(store, createFileCommitter(file, undefined, store, undefined, { oldestHeartbeatReader: 'segmented' }), () => {})
  const external = async () => (await readdir(root)).filter(name => name.startsWith('control.json.nodes.') && name !== 'control.json.nodes.json')
  try {
    await state.save()
    const main = await readFile(file, 'utf8')
    const expected = store.nodes.map(node => node.hostname)
    let publications = 0
    let references = '[]'
    for (let i = 0; i < 191; i++) {
      const index = i * 47 % store.nodes.length
      const node = store.nodes[index]!
      node.hostname = `visit-${i}`
      expected[index] = node.hostname
      await state.save(false, { nodes: [node], releases: [] })
      if (i === 15) assert.deepEqual(await external(), [])
      const raw = await readFile(`${file}.nodes.json`, 'utf8')
      assert.ok(raw.length < main.length / 2)
      const current = JSON.stringify(JSON.parse(raw).segments)
      if (current !== references) publications++
      references = current
    }
    assert.ok(publications > 0 && publications <= 8)
    assert.ok((await external()).length <= 6)
    assert.ok(JSON.parse(references).length <= 3)
    assert.equal(await readFile(file, 'utf8'), main)
    const saved = await readControlSnapshot(file)
    assert.deepEqual(saved.nodes.map((node: { hostname: string }) => node.hostname), expected)
    await assert.rejects(state.withStore(async () => {
      state.current.nodes[0]!.hostname = 'unsaved'
      throw new Error('abort after merge')
    }), /abort after merge/)
    assert.deepEqual(state.current.nodes.map(node => node.hostname), expected)
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('large component reports leave the inline batch before the row limit and survive a subsequent merge', {
  category: 'unit', reason: 'Exercises byte-based flushing with multibyte values, recovery from disk and a later update to the same nodes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-large-')), file = join(root, 'control.json')
  const store = heartbeatFleet(64)
  const state = createControlState(store, createFileCommitter(file, undefined, store, undefined, { oldestHeartbeatReader: 'segmented' }), () => {})
  const report = '故障'.repeat(6000)
  const savePair = async (suffix: string) => {
    const nodes = [state.current.nodes[0]!, state.current.nodes[40]!]
    for (const node of nodes) {
      node.components = [{ id: 'component', version: '1', type: 'feature', health: 'critical', lastError: report + node.id + suffix }]
    }
    await state.save(false, { nodes, releases: [] })
  }
  try {
    await state.save()
    await savePair('-first')
    assert.ok((await stat(`${file}.nodes.json`)).size < 1024)
    const first = await readControlSnapshot(file)
    assert.equal(first.nodes[40].components[0].lastError, report + 'node-40-first')
    await savePair('-updated')
    const saved = await readControlSnapshot(file)
    for (const index of [0, 40]) assert.equal(saved.nodes[index].components[0].lastError, report + `node-${index}-updated`)
    assert.equal(JSON.parse(await readFile(`${file}.nodes.json`, 'utf8')).segments.length, 1)
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control validates legacy heartbeat blocks before applying them and upgrades only at a successful commit', {
  category: 'unit', reason: 'Uses a version-one manifest with a base, external slots, inline overrides and empty pages across multiple read batches.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-upgrade-')), file = join(root, 'control.json')
  const store = heartbeatFleet(161)
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: file, oldestHeartbeatReader: 'segmented' as const }
  let state!: ReturnType<typeof createControlState>
  const open = () => createControlApplication(options, runtime => {
    state = runtime.state
    return { modules: [], routes: [] }
  })
  let app: Awaited<ReturnType<typeof open>> | undefined
  try {
    app = await open()
    state.current.nodes = store.nodes
    await state.save()
    await app.close()
    app = undefined
    const base = Buffer.from(JSON.stringify(store.nodes.map(node => ({ ...node, hostname: 'from-base' }))))
    await writeFile(`${file}.nodes.base.json`, base)
    const pages = []
    for (let i = 0; i < 11; i++) {
      const rows = store.nodes.slice(i * 16, i * 16 + 16).map(node => ({ ...node, hostname: `block-${i}` }))
      const data = JSON.stringify(rows)
      if (i === 2) pages.push(null)
      else if (i === 10) pages.push({ inline: data })
      else {
        await writeFile(`${file}.nodes.${i}.${i % 2}.json`, data)
        pages.push({ slot: i % 2, sha256: sha256(Buffer.from(data)) })
      }
    }
    const legacy = JSON.stringify({ version: 1, heartbeatRevision: store.nodes[0]!.heartbeatRevision, baseSha256: sha256(base), pages })
    await writeFile(`${file}.nodes.json`, legacy)
    const last = `${file}.nodes.9.1.json`
    const original = await readFile(last)
    await writeFile(last, '[]')
    const copy = structuredClone(store.nodes)
    await assert.rejects(loadHeartbeatSnapshot(file, copy), /heartbeat page integrity/)
    assert.deepEqual(copy, store.nodes)
    await rm(last)
    await assert.rejects(open(), /committed heartbeat page is unavailable/)
    await writeFile(last, original)
    app = await open()
    const expected = store.nodes.map((_, i) => Math.floor(i / 16) === 2 ? 'from-base' : `block-${Math.floor(i / 16)}`)
    assert.deepEqual(state.current.nodes.map(node => node.hostname), expected)
    const commit = (hostname: string) => state.withStore(async () => {
      const node = state.current.nodes[0]!
      node.hostname = hostname
      await state.save(false, { nodes: [node], releases: [] })
    })
    await mkdir(`${file}.nodes.json.tmp`)
    await assert.rejects(commit('rejected'))
    assert.equal(await readFile(`${file}.nodes.json`, 'utf8'), legacy)
    assert.deepEqual(state.current.nodes.map(node => node.hostname), expected)
    await rm(`${file}.nodes.json.tmp`, { recursive: true })
    await commit('accepted')
    expected[0] = 'accepted'
    assert.equal(JSON.parse(await readFile(`${file}.nodes.json`, 'utf8')).version, 2)
    await app.close()
    app = undefined
    await rm(last)
    await rm(`${file}.nodes.base.json`)
    app = await open()
    assert.deepEqual(state.current.nodes.map(node => node.hostname), expected)
  } finally { await app?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('durable heartbeats serialize bounded rows and publish pending timestamps atomically', {
  category: 'unit', reason: 'Exercises the real commit point, failed publication, deferred timestamps, in-memory rollback and restart without a timing threshold.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-pages-')), file = join(root, 'control.json')
  const store = heartbeatFleet(128)
  const state = createControlState(store, createFileCommitter(file, undefined, store), () => {})
  const persist = (index: number, hostname: string) => state.withStore(async () => {
    const node = state.current.nodes[index]!
    node.hostname = hostname
    await state.save(false, { nodes: [node], releases: [] })
  })
  try {
    await state.save()
    const base = await readFile(file, 'utf8')
    let serialized = 0
    for (const node of store.nodes) Object.defineProperty(node, 'toJSON', { value() { serialized++; return { ...this } } })
    await persist(0, 'accepted')
    assert.ok(serialized > 0 && serialized <= 32, `serialized ${serialized} of ${store.nodes.length} nodes`)
    await persist(85, 'other-page')
    const durable = await readFile(`${file}.nodes.json`, 'utf8')
    const seen = '2026-01-01T01:00:00.000Z'
    const last = state.current.nodes.at(-1)!
    last.lastSeenAt = seen
    await state.save(false, { nodes: [last], releases: [], deferNodes: true })
    await mkdir(`${file}.nodes.json.tmp`)
    await assert.rejects(persist(0, 'not-committed'))
    await rm(`${file}.nodes.json.tmp`, { recursive: true })
    assert.equal(await readFile(`${file}.nodes.json`, 'utf8'), durable)
    assert.equal(state.current.nodes[0]!.hostname, 'accepted')
    assert.equal(state.current.nodes.at(-1)!.lastSeenAt, seen)
    assert.equal(state.nodesByCredential.get('credential-85'), state.current.nodes[85])
    const previous = await readControlSnapshot(file)
    assert.equal(previous.nodes[0].hostname, 'accepted')
    assert.equal(previous.nodes[85].hostname, 'other-page')
    assert.notEqual(previous.nodes.at(-1).lastSeenAt, seen)
    await persist(0, 'retried')
    const next = await readControlSnapshot(file)
    assert.equal(next.nodes.at(-1).lastSeenAt, seen)
    assert.equal(next.nodes[0].hostname, 'retried')
    assert.equal(next.nodes[85].hostname, 'other-page')
    assert.equal(await readFile(file, 'utf8'), base)
    await mkdir(`${file}.tmp`)
    await assert.rejects(state.withStore(async () => {
      state.current.nodes[0]!.lifecycle = 'revoked'
      await state.save()
    }))
    await rm(`${file}.tmp`, { recursive: true })
    assert.equal(state.current.nodes[0]!.hostname, 'retried')
    assert.equal((await readControlSnapshot(file)).nodes[0].lifecycle, undefined)
    state.current.nodes[0]!.hostname = 'new-root'
    await state.save()
    await persist(85, 'after-root')
    const reset = await readControlSnapshot(file)
    assert.equal(reset.nodes[0].hostname, 'new-root')
    assert.equal(reset.nodes[85].hostname, 'after-root')
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('heartbeat segment and index flush together but publish in dependency order', {
  category: 'unit', reason: 'Observes real file writes and renames to check overlapping flushes, the commit barrier and successful recovery.',
}, async () => {
  const fs = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-publication-')), file = join(root, 'control.json')
  const store = heartbeatFleet(64)
  const state = createControlState(store, createFileCommitter(file, undefined, store, undefined, { oldestHeartbeatReader: 'segmented' }), () => {})
  const index = `${file}.nodes.json`, segment = `${file}.nodes.segment.0.0.json`
  const write = fs.writeFile, rename = fs.rename
  const active = new Set<string>(), flushed = new Set<string>(), published: string[] = []
  let overlap = false
  try {
    await state.save()
    fs.writeFile = async (target, bytes, options) => {
      const path = String(target)
      if (path !== index + '.tmp' && path !== segment + '.tmp') return write(target, bytes, options)
      assert.ok(options && typeof options === 'object' && options.flush)
      active.add(path)
      overlap ||= active.size === 2
      await write(target, bytes, options)
      active.delete(path)
      flushed.add(path)
    }
    fs.rename = async (from, to) => {
      if (to === index || to === segment) {
        assert.ok(flushed.has(String(from)))
        if (to === index) assert.deepEqual(published, [segment])
        await rename(from, to)
        published.push(to)
      } else await rename(from, to)
    }
    syncBuiltinESMExports()
    const nodes = store.nodes.slice(0, 32)
    for (const node of nodes) node.hostname = 'committed-' + node.id
    await state.save(false, { nodes, releases: [] })
    assert.deepEqual(published, [segment, index])
    assert.ok(overlap, 'both independent temporary files must start before either write completes')
    assert.equal((await readControlSnapshot(file)).nodes[31].hostname, 'committed-node-31')
  } finally {
    fs.writeFile = write
    fs.rename = rename
    syncBuiltinESMExports()
    await state.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('failed heartbeat syncs settle before rollback and leave the previous index readable for retry', {
  category: 'harness', reason: 'Injects failures at FileHandle.sync on both concurrent writes and checks the actual committed files, error propagation and recovery.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-sync-')), file = join(root, 'control.json')
  const store = heartbeatFleet(64)
  const state = createControlState(store, createFileCommitter(file, undefined, store, undefined, { oldestHeartbeatReader: 'segmented' }), () => {})
  const update = (hostname: string) => state.withStore(async () => {
    const nodes = state.current.nodes.slice(0, 32)
    for (const node of nodes) node.hostname = hostname
    await state.save(false, { nodes, releases: [] })
  })
  try {
    await state.save()
    await update('confirmed')
    const index = await readFile(`${file}.nodes.json`, 'utf8')
    const handle = await open(file, 'r')
    const prototype: FileHandle = Object.getPrototypeOf(handle)
    await handle.close()
    const sync = prototype.sync
    const failure = new Error('injected file sync failure')
    for (const both of [false, true]) {
      let started = 0, settled = 0
      prototype.sync = async function () {
        const first = ++started === 1
        try {
          if (first) throw failure
          await new Promise<void>(resolve => setImmediate(resolve))
          if (both) throw failure
          await sync.call(this)
        } finally { settled++ }
      }
      try {
        await assert.rejects(update('unpublished'), error => both
          ? error instanceof AggregateError && error.errors.length === 2 && error.errors.every(item => item === failure)
          : error === failure)
        assert.equal(settled, 2)
      } finally { prototype.sync = sync }
      assert.equal(await readFile(`${file}.nodes.json`, 'utf8'), index)
      assert.equal(state.current.nodes[31]!.hostname, 'confirmed')
      assert.equal((await readControlSnapshot(file)).nodes[31].hostname, 'confirmed')
    }
    await update('retried')
    assert.equal((await readControlSnapshot(file)).nodes[31].hostname, 'retried')
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('a failed merge cannot publish part of a multi-node heartbeat after a batch flush', {
  category: 'unit', reason: 'Checks both the inactive segment and manifest commit points, retry and clean close after an all-node timestamp checkpoint.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-batch-')), file = join(root, 'control.json')
  const store = heartbeatFleet(80)
  const state = createControlState(store, createFileCommitter(file, undefined, store, undefined, { oldestHeartbeatReader: 'segmented' }), () => {})
  const seen = '2026-02-05T00:00:00.000Z'
  const update = (suffix: string) => state.withStore(async () => {
    const nodes = state.current.nodes.slice(0, 48)
    for (const node of nodes) node.hostname = node.id + suffix
    await state.save(false, { nodes, releases: [] })
  })
  try {
    await state.save()
    for (const node of store.nodes) node.lastSeenAt = seen
    await state.save(false, { nodes: store.nodes, releases: [], deferNodes: true })
    await state.flushNodes()
    assert.ok(Array.isArray(JSON.parse(await readFile(`${file}.nodes.json`, 'utf8'))))
    await update('-first')
    const anchor = await readFile(`${file}.nodes.json`, 'utf8')
    const segment = JSON.parse(anchor).segments[0]
    const staged = `${file}.nodes.segment.0.${1 - segment.slot}.json`
    for (const blocker of [`${staged}.tmp`, `${file}.nodes.json.tmp`]) {
      await mkdir(blocker)
      await assert.rejects(update('-rejected'))
      assert.equal(await readFile(`${file}.nodes.json`, 'utf8'), anchor)
      const recovered = await readControlSnapshot(file)
      for (let index = 0; index < 48; index++) {
        assert.equal(recovered.nodes[index].hostname, `node-${index}-first`)
        assert.equal(state.current.nodes[index]!.hostname, recovered.nodes[index].hostname)
      }
      assert.ok(state.current.nodes.every(node => node.lastSeenAt === seen))
      await rm(blocker, { recursive: true })
    }
    assert.ok((await readFile(staged, 'utf8')).includes('node-0-rejected'))
    await update('-second')
    const final = await readControlSnapshot(file)
    for (let index = 0; index < 48; index++) assert.equal(final.nodes[index].hostname, `node-${index}-second`)
    assert.ok(final.nodes.every((node: { lastSeenAt: string }) => node.lastSeenAt === seen))
  } finally { await state.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control upgrades a flat heartbeat snapshot and rejects missing or corrupted committed pages on startup', {
  category: 'unit', reason: 'Reopens real file snapshots to check legacy rows, generation and credential fences, page integrity and rollback after restart.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'heartbeat-restart-')), file = join(root, 'control.json')
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: file, oldestHeartbeatReader: 'segmented' as const }
  let state!: ReturnType<typeof createControlState>
  const open = () => createControlApplication(options, runtime => {
    state = runtime.state
    return { modules: [], routes: [] }
  })
  let app: Awaited<ReturnType<typeof open>> | undefined
  try {
    app = await open()
    state.current.nodes = heartbeatFleet(65).nodes
    await state.save()
    const legacy = structuredClone(state.current.nodes)
    await app.close()
    app = undefined
    legacy[0]!.hostname = 'legacy-heartbeat'
    legacy[1]!.hostname = 'wrong-credential'
    legacy[1]!.credentialHash = 'old-credential'
    legacy[2]!.hostname = 'old-generation'
    legacy[2]!.heartbeatRevision = 'old'
    await writeFile(`${file}.nodes.json`, JSON.stringify(legacy))
    app = await open()
    assert.deepEqual(state.current.nodes.slice(0, 3).map(node => node.hostname), ['legacy-heartbeat', 'host-1', 'host-2'])
    const last = state.current.nodes.at(-1)!
    last.hostname = 'new-page'
    await state.save(false, { nodes: [last], releases: [] })
    const beforeClose = await readControlSnapshot(file)
    assert.equal(beforeClose.nodes[0].hostname, 'legacy-heartbeat')
    assert.equal(beforeClose.nodes.at(-1).hostname, 'new-page')
    await app.close()
    app = await open()
    const first = state.current.nodes[0]!
    first.hostname = 'post-restart'
    await state.save(false, { nodes: [first], releases: [] })
    await assert.rejects(state.withStore(async () => {
      state.current.nodes.at(-1)!.hostname = 'temporary'
      throw new Error('reject mutation')
    }), /reject mutation/)
    assert.equal(state.current.nodes.at(-1)!.hostname, 'new-page')
    assert.equal(state.current.nodes[0]!.hostname, 'post-restart')
    await app.close()
    app = undefined
    const raw = await readFile(`${file}.nodes.json`, 'utf8')
    const manifest = JSON.parse(raw)
    assert.ok(JSON.parse(manifest.inline).length)
    await writeFile(`${file}.nodes.json`, JSON.stringify({ ...manifest, inline: '[]' }))
    await assert.rejects(open(), /heartbeat manifest integrity/)
    await writeFile(`${file}.nodes.json`, raw)
    const active = `${file}.nodes.segment.0.${manifest.segments[0].slot}.json`
    const bytes = await readFile(active)
    await writeFile(active, '[]')
    await assert.rejects(open(), /heartbeat page integrity/)
    await rm(active)
    await assert.rejects(open(), /committed heartbeat page is unavailable/)
    await writeFile(active, bytes)
    app = await open()
    assert.equal(state.current.nodes[0]!.hostname, 'post-restart')
    assert.equal(state.current.nodes.at(-1)!.hostname, 'new-page')
    const node = state.current.nodes[33]!
    node.lastSeenAt = '2026-02-01T00:00:00.000Z'
    await state.save(false, { nodes: [node], releases: [], deferNodes: true })
    await app.close()
    app = undefined
    assert.equal((await readControlSnapshot(file)).nodes[33].lastSeenAt, node.lastSeenAt)
    const unversioned = JSON.parse(await readFile(file, 'utf8'))
    for (const row of unversioned.nodes) delete row.heartbeatRevision
    await writeFile(file, JSON.stringify(unversioned))
    unversioned.nodes[17].hostname = 'before-generations'
    await writeFile(`${file}.nodes.json`, JSON.stringify(unversioned.nodes))
    app = await open()
    assert.ok(state.current.nodes[17]!.heartbeatRevision)
    assert.equal(state.current.nodes[17]!.hostname, 'before-generations')
    assert.equal((await readControlSnapshot(file)).nodes[17].hostname, 'before-generations')
  } finally { await app?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('heartbeat-only commits preserve concurrent deployment capability through restart and rollback', {
  category: 'unit', reason: 'Verifies actual overlay bytes and failed-mutation recovery without rewriting the root or visiting cold history.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-heartbeat-overlay-')), file = join(root, 'server.json')
  try {
    const initial = emptyStore()
    initial.nodes = [{ id: 'node', credentialHash: 'credential', hostname: 'before', concurrentDeploymentPlans: false }] as never
    const committer = createFileCommitter(file, undefined, initial)
    const state = createControlState(initial, committer, () => {})
    await state.save()
    const before = await readFile(file, 'utf8')
    await state.withStore(async () => {
      const node = state.current.nodes[0]!
      node.hostname = 'after'; node.concurrentDeploymentPlans = true
      node.productVersionProtocol = 1
      node.productVersion = { version: '1.1.0', releaseId: 'a'.repeat(64), deploymentId: 'b'.repeat(64), status: 'verified', differences: [] }
      node.pluginRetirement = true
      node.pluginRetirementReports = [{ requestId: 'a'.repeat(64), candidateId: 'b'.repeat(64), error: 'retained retirement failure' }]
      await state.save(false, { nodes: [node], releases: [] })
    })
    assert.equal(await readFile(file, 'utf8'), before)
    const restored = JSON.parse(before)
    applyHeartbeatNodes(restored.nodes, JSON.parse(await readFile(`${file}.nodes.json`, 'utf8')))
    assert.equal(restored.nodes[0].hostname, 'after')
    assert.equal(restored.nodes[0].concurrentDeploymentPlans, true)
    assert.equal(restored.nodes[0].productVersionProtocol, 1)
    assert.deepEqual(restored.nodes[0].productVersion, state.current.nodes[0]!.productVersion)
    assert.equal(restored.nodes[0].pluginRetirement, true)
    assert.deepEqual(restored.nodes[0].pluginRetirementReports, state.current.nodes[0]!.pluginRetirementReports)
    await assert.rejects(state.withStore(async () => {
      state.current.nodes[0]!.concurrentDeploymentPlans = false
      state.current.nodes[0]!.productVersionProtocol = undefined
      state.current.nodes[0]!.productVersion = { status: 'unconfirmed', differences: [] }
      state.current.nodes[0]!.pluginRetirement = false
      state.current.nodes[0]!.pluginRetirementReports = []
      throw new Error('rejected mutation')
    }), /rejected mutation/)
    assert.equal(state.current.nodes[0]!.concurrentDeploymentPlans, true)
    assert.equal(state.current.nodes[0]!.pluginRetirement, true)
    assert.equal(state.current.nodes[0]!.pluginRetirementReports![0]!.error, 'retained retirement failure')
    assert.equal(state.current.nodes[0]!.hostname, 'after')
    assert.equal(state.current.nodes[0]!.productVersionProtocol, 1)
    assert.deepEqual(state.current.nodes[0]!.productVersion, restored.nodes[0].productVersion)
    applyHeartbeatNodes(restored.nodes, JSON.parse(JSON.stringify([{ ...state.current.nodes[0]!, productVersionProtocol: undefined, productVersion: undefined }])))
    assert.equal(restored.nodes[0].productVersionProtocol, undefined)
    assert.equal(restored.nodes[0].productVersion, undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MAIN acceptance and rollout identities share the checked deployment snapshot across identity commits and restart', {
  category: 'unit', reason: 'Tests opaque receipt persistence with the real atomic committer; fixture receipt bytes do not constitute trusted environment acceptance.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-main-admission-')), file = join(root, 'server.json')
  try {
    const store = emptyStore(), candidateId = 'a'.repeat(64), deploymentId = 'b'.repeat(64)
    store.mainAcceptances = [{ candidateId, planId: deploymentId, status: 'accepted' }] as never
    store.mainRollouts = [{ candidateId, nodeIds: ['main-one', 'main-offline'], validationNodeIds: ['dedicated'], previewId: deploymentId, status: 'previewed' }]
    const committer = createFileCommitter(file, undefined, store)
    await committer.commit({ store, operationsChanged: false })
    const manifest = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(Object.hasOwn(manifest, 'mainAcceptances'), false)
    assert.equal(Object.hasOwn(manifest, 'mainRollouts'), false)
    const history = `${file}.deployments.${manifest.deploymentSnapshot.slot}.json`, bytes = await readFile(history)
    await committer.commit({ store, operationsChanged: false, scope: 'identity' })
    assert.deepEqual(await readFile(history), bytes)
    const restored = JSON.parse(await readFile(file, 'utf8'))
    await loadDeploymentState(file, restored)
    assert.deepEqual(restored.mainAcceptances, store.mainAcceptances)
    assert.deepEqual(restored.mainRollouts, store.mainRollouts)
    await writeFile(history, bytes.toString().replace('main-offline', 'another-device'))
    await assert.rejects(loadDeploymentState(file, JSON.parse(await readFile(file, 'utf8'))), /integrity/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
