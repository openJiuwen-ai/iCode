// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import type { Server } from 'node:http'
import { runServer } from 'verdaccio'
import { createTarArchive as create } from '../../../../../framework/shared/archive/safe-tar.js'
import { describePlugin } from '../../../../../engineering/release/plugin-release.js'
import { publishNpmArtifact } from '../../../../../engineering/release/src/npm-artifacts.js'
import { releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ReleaseManifest, ReleaseTool } from '../../../../../engineering/release/contracts/releases.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { bootstrapComponentIds, prepareBootstrapCandidates, readBootstrapCandidates, requiredBootstrapCandidates } from '../../../../applications/deployment/install/server/bootstrap-candidates.js'
import { productionBootstrapPolicy } from '../../../../applications/deployment/install/server/production-admission.js'

caseTest('bootstrap orders present providers and permits only absent optional dependencies', {
  category: 'unit', reason: 'Runs the installer on a verified installation inventory with a service that is separately distributed.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bootstrap-dependencies-'))
  const provider = 'separate-server'
  const write = async (componentId: string, dependencies: ReleaseManifest['dependencies'] = []) => {
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', dependencies, hostApi: 'server-v2', sourceKind: 'teams',
      featureId: componentId, entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export {}', 'contract.js': 'export {}' } }))
    const release = describePlugin(bytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' })
    await writeFile(join(root, 'bootstrap', componentId + '.json'), bytes)
    await writeFile(join(root, 'bootstrap', componentId + '.release.json'), JSON.stringify(release))
  }
  const inventory = (additional: string[]) => writeFile(join(root, 'server-install.json'), JSON.stringify({
    schemaVersion: 2, initialization: ['control-host', 'business-host', ...bootstrapComponentIds, ...additional],
  }))
  try {
    await mkdir(join(root, 'bootstrap'))
    await inventory([])
    const [consumer, ...others] = bootstrapComponentIds
    for (const id of others) await write(id)
    const dependency = { componentId: provider, range: '>=1.0.0-0 <2.0.0-0' }
    await write(consumer, [{ ...dependency, optional: true }])
    const absent = await readBootstrapCandidates(root)
    assert.deepEqual(requiredBootstrapCandidates(absent).map(item => item.release.componentId), [...bootstrapComponentIds])
    await write(consumer, [dependency])
    await assert.rejects(readBootstrapCandidates(root), /requires separate-server.*missing/)
    await write(provider)
    await inventory([provider])
    await write(consumer, [{ ...dependency, optional: true }])
    assert.deepEqual(requiredBootstrapCandidates(await readBootstrapCandidates(root)).map(item => item.release.componentId),
      [provider, ...bootstrapComponentIds])
    await write(consumer, [{ ...dependency, optional: true, range: '>=2.0.0-0 <3.0.0-0' }])
    await assert.rejects(readBootstrapCandidates(root), /requires separate-server.*latest 1.0.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('bootstrap keeps every failed resource window while limiting anonymous details', {
  category: 'unit', reason: 'Missing files exercise production read failures, the journal record contract and its per-process detail budget.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bootstrap-private-'))
  const events: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'server-installer', record: record => { events.push(record) } })
  try {
    await writeFile(join(root, 'server-install.json'), JSON.stringify({ schemaVersion: 2, initialization: ['control-host', 'business-host', ...bootstrapComponentIds] }))
    for (let i = 0; i < 6; i++) await assert.rejects(readBootstrapCandidates(root, telemetry.observe), { code: 'ENOENT' })
    const windows = events.filter(event => event.name === 'resource.window')
    const details = events.filter(event => event.name === 'resource.anomaly')
    assert.equal(windows.length, 6)
    assert.equal(details.length, 4)
    assert.ok(windows.every(record => record.attributes?.errors === 1 && record.attributes.phase === 'install'
      && record.attributes.items === bootstrapComponentIds.length && record.attributes.maxInFlight === bootstrapComponentIds.length
      && record.attributes.inputBytes === undefined))
    assert.equal(windows.filter(record => record.attributes?.dropped === 1).length, 2)
    assert.ok(details.every(record => record.attributes?.reason === 'read-failed'))
    assert.ok(!/bootstrap-private|account-access|ENOENT|\.json/.test(JSON.stringify(events)))
  } finally {
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('production full replacement installs frozen optional versions and dependencies without retaining foreign or corrupt bytes', { category: 'unit', reason: 'Exercises stopped-state preparation and real npm downloads in an isolated registry; does not claim native deployment or business acceptance.' }, async () => {
  const environmentPlugins = { disabled: [], config: {} }
  const root = await mkdtemp(join(tmpdir(), 'production-bootstrap-'))
  const batches: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'production-bootstrap-test', record: record => { if (record.name === 'resource.window') batches.push(record) } })
  const server: Server = await runServer({ self_path: join(root, 'registry.yaml'), storage: join(root, 'storage'), secret: randomBytes(16).toString('hex'),
    auth: {}, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 }, teams_trusted_github_ids: ['990000001'], teams_promotion_github_ids: [],
    packages: { '@icode-teams/*': { access: '$all', publish: '$all', unpublish: [] } }, plugins: resolve('engineering/release/registry/plugins'),
    middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, log: { type: 'stdout', format: 'json', level: 'error' } })
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test registry is not listening')
  const registry = `http://127.0.0.1:${address.port}/`, observe = telemetry.observe
  const config = { registry, cache: join(root, 'publication-cache'), observe }
  const token = join(root, 'token'); await writeFile(token, 'isolated-test')
  const input = { root, values: { ICODE_NPM_REGISTRY: registry, ICODE_NPM_TOKEN_FILE: token }, observe }
  const artifact = (componentId: string, version: string, dependencies: ReleaseManifest['dependencies'] = [], tools: ReleaseTool[] = []) => {
    const bytes = Buffer.from(JSON.stringify({ componentId, version, dependencies, tools, hostApi: 'server-v2', sourceKind: 'teams',
      featureId: componentId, entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export {}', 'contract.js': 'export {}' } }))
    const release = { ...describePlugin(bytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' }),
      source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-10-15T00:00:00Z' }
    return { bytes, release }
  }
  try {
    const toolRoot = join(root, 'tool-source'), entry = 'node_modules/fixture-tool/bin.js', toolFile = join(root, 'fixture-tool.tgz')
    await mkdir(join(toolRoot, 'node_modules/fixture-tool'), { recursive: true }); await writeFile(join(toolRoot, entry), 'export {}')
    await create({ cwd: toolRoot, gzip: true, file: toolFile }, [entry])
    const tool: ReleaseTool = { name: 'fixture-tool', version: '2.0.0', entry: 'bin.js', platforms: { [`${process.platform}-${process.arch}`]: { tarball: 'fixture-tool.tgz', sha256: sha256(await readFile(toolFile)) } } }
    const payload = join(root, 'payload'); await mkdir(join(payload, 'bootstrap'), { recursive: true })
    await writeFile(join(payload, 'server-install.json'), JSON.stringify({ schemaVersion: 2, initialization: ['control-host', 'business-host', ...bootstrapComponentIds] }))
    const bundled = bootstrapComponentIds.map(id => artifact(id, '2.0.0-test.2'))
    for (const item of bundled) {
      await writeFile(join(payload, 'bootstrap', `${item.release.componentId}.json`), item.bytes)
      await writeFile(join(payload, 'bootstrap', `${item.release.componentId}.release.json`), JSON.stringify(item.release))
    }
    const old = artifact('data-access-server', '1.0.0-test.1')
    await writeFile(join(payload, 'server-install.json'), JSON.stringify({ schemaVersion: 2, initialization: ['control-host', 'business-host', ...bootstrapComponentIds, old.release.componentId] }))
    await writeFile(join(payload, 'bootstrap', `${old.release.componentId}.json`), old.bytes)
    await writeFile(join(payload, 'bootstrap', `${old.release.componentId}.release.json`), JSON.stringify(old.release))
    const fresh = join(root, 'fresh')
    await prepareBootstrapCandidates(payload, fresh, { ...environmentPlugins, disabled: ['data-access'] })
    const freshActive = JSON.parse(await readFile(join(fresh, 'server-components/active.json'), 'utf8'))
    assert.deepEqual(new Set(freshActive.map((item: { componentId: string }) => item.componentId)), new Set(bootstrapComponentIds))
    const optional = artifact(old.release.componentId, '2.0.0-test.2', [{ componentId: 'sample-server-helper', range: '>=2.0.0-test.2 <3.0.0-0' }], [tool])
    const helper = artifact('sample-server-helper', '2.0.0-test.2')
    const unpublished = artifact('never-installed-server', '2.0.0-test.2')
    const selected: ReleaseManifest[] = bundled.map(item => item.release)
    for (const item of [optional, helper]) {
      const source = join(root, 'sources', item.release.componentId); await mkdir(source, { recursive: true })
      await writeFile(join(source, 'artifact.json'), item.bytes)
      const description = releaseSnapshotBytes(item.release); await writeFile(join(source, 'release.json'), description)
      if (item === optional) { await mkdir(join(source, 'tools')); await writeFile(join(source, 'tools/fixture-tool.tgz'), await readFile(toolFile)) }
      const npmArtifact = await publishNpmArtifact(config, { source, metadata: { kind: 'component', componentId: item.release.componentId, version: item.release.version,
        hostApi: item.release.hostApi, dependencies: item.release.dependencies ?? [], publication: { source: item.release.source, metadataSha256: sha256(description) } } })
      selected.push({ ...item.release, npmArtifact })
    }
    selected.push(unpublished.release)
    const candidate = { components: selected.map(release => ({ release, status: 'published' as const, inputs: { target: 'a'.repeat(64), original: 'a'.repeat(64), rulesSha256: 'b'.repeat(64) } })) }
    const policy = await productionBootstrapPolicy(candidate, input)
    const seed = async (name: string) => {
      const data = join(root, name), host = join(data, 'server-components', old.release.componentId, old.release.version, '.host')
      await mkdir(host, { recursive: true }); await writeFile(join(host, 'artifact.json'), old.bytes); await writeFile(join(host, 'release.json'), JSON.stringify(old.release))
      await writeFile(join(data, 'server-components/active.json'), JSON.stringify([{ componentId: old.release.componentId, version: old.release.version }]))
      await writeFile(join(data, 'user-data.json'), '{"keep":true}')
      return data
    }
    const blocked = await seed('disabled-policy'), blockedInventory = join(blocked, 'server-components/active.json'), blockedBefore = await readFile(blockedInventory)
    await assert.rejects(prepareBootstrapCandidates(payload, blocked, { ...environmentPlugins, disabled: ['data-access'] }, policy), /disabled by environment/)
    assert.deepEqual(await readFile(blockedInventory), blockedBefore)
    const data = await seed('success')
    await prepareBootstrapCandidates(payload, data, environmentPlugins, policy, observe)
    assert.equal(batches.length, 1)
    assert.equal(batches[0].attributes?.site, 'readBootstrapCandidates')
    assert.equal(batches[0].attributes?.inputBytes, [...bundled, old].reduce((sum, item) => sum + item.bytes.length, 0))
    assert.equal(batches[0].attributes?.errors, 0)
    const unavailable = setupTelemetry({ serviceName: 'server-installer', record: () => { throw new Error('journal unavailable') } })
    try {
      assert.equal((await readBootstrapCandidates(payload, unavailable.observe)).length, bundled.length + 1)
      assert.equal(unavailable.state().invalid, 1)
    } finally { await unavailable.shutdown() }
    const active = JSON.parse(await readFile(join(data, 'server-components/active.json'), 'utf8')) as Array<{ componentId: string; version: string; previousVersion?: string }>
    assert.equal(active.length, bundled.length + 2)
    assert.ok(active.every(item => item.version === '2.0.0-test.2'))
    assert.equal(active.find(item => item.componentId === old.release.componentId)!.previousVersion, old.release.version)
    assert.ok(active.findIndex(item => item.componentId === helper.release.componentId) < active.findIndex(item => item.componentId === optional.release.componentId))
    assert.equal(await readFile(join(data, 'user-data.json'), 'utf8'), '{"keep":true}')
    assert.deepEqual(await readFile(join(data, 'server-components', old.release.componentId, old.release.version, '.host/artifact.json')), old.bytes)
    const next = join(data, 'server-components', optional.release.componentId, optional.release.version)
    assert.deepEqual(await readFile(join(next, '.host/artifact.json')), optional.bytes)
    assert.equal(await readFile(join(next, 'node_modules/fixture-tool/bin.js'), 'utf8'), 'export {}')
    await prepareBootstrapCandidates(payload, data, environmentPlugins, policy)
    assert.deepEqual(JSON.parse(await readFile(join(data, 'server-components/active.json'), 'utf8')), active)
    const rejected = await seed('reject'), inventory = join(rejected, 'server-components/active.json'), before = await readFile(inventory)
    const absent = await productionBootstrapPolicy({ components: candidate.components.filter(item => item.release.componentId !== optional.release.componentId) }, input)
    await assert.rejects(prepareBootstrapCandidates(payload, rejected, environmentPlugins, absent), /outside promoted release/)
    assert.deepEqual(await readFile(inventory), before)
    const missingDependency = await productionBootstrapPolicy({ components: candidate.components.filter(item => item.release.componentId !== helper.release.componentId) }, input)
    await assert.rejects(prepareBootstrapCandidates(payload, rejected, environmentPlugins, missingDependency), /outside promoted release/)
    assert.deepEqual(await readFile(inventory), before)
    await assert.rejects(prepareBootstrapCandidates(payload, rejected, environmentPlugins, { ...policy, resolve: async id => ({ ...await policy.resolve(id), bytes: Buffer.from('corrupt') }) }), /identity or integrity mismatch/)
    assert.deepEqual(await readFile(inventory), before)
    await assert.rejects(prepareBootstrapCandidates(payload, rejected, environmentPlugins, { ...policy, resolve: async () => { throw new Error('registry unavailable') } }), /registry unavailable/)
    assert.deepEqual(await readFile(inventory), before)
    await writeFile(inventory, JSON.stringify([{ componentId: old.release.componentId, version: old.release.version }, { componentId: helper.release.componentId }]))
    await assert.rejects(prepareBootstrapCandidates(payload, rejected, environmentPlugins, policy), /dependency is disabled/)
  } finally {
    server.closeAllConnections(); await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()))
    await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})
