// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compatibleDependencyRange } from '../../../shared/dependencies/dependencies.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'

import { checkDependencies } from '../../../shared/plugin-validation/runtime-policy.js'
import { checkedDependencyDeclarations } from '../../../shared/plugin-validation/declarations.js'
import { checkPluginReleaseDependencies, checkPluginReleaseMetadata } from '../../../../engineering/release/contracts/plugin-release-validation.js'

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { ServerInstallationInventory } from '../../../../operations/applications/deployment/service/src/server-inventory.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { checkedServerArchive } from '../../../../operations/applications/deployment/service/src/release-validation.js'
import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
function artifact(componentId: string, version: string, call = 'async () => version', initialize = '', methods = '') {
  const bytes = Buffer.from(JSON.stringify({ componentId, version, featureId: componentId, hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json', files: {
    'business.mjs': `export const version = ${JSON.stringify(version)}; export default ctx => { ${initialize}; return ctx.provide(${JSON.stringify(componentId)}, { version, health: () => true, call: ${call}${methods} }); };`,
    'contract.json': '{}',
  } }))
  const digest = sha256(bytes)
  const release: ReleaseManifest = { componentId, version, type: 'feature', artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, componentId, version, digest), publisher: 'test', hostApi: 'server-v1' }
  return { release, bytes }
}

const installed = [{ id: 'client-core', version: '0.2.0' }, { id: 'provider', version: '1.0.0' }]

caseTest('minimal dependency inputs retain optional health and reject duplicate or unhealthy providers', { category: 'unit', reason: 'The runtime-owned input must preserve existing admission semantics without requiring management inventory.' }, () => {
  const declarations = [{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0' }]
  const provider = { id: 'provider', version: '1.0.0' }
  checkDependencies(declarations, [provider], 'consumer')
  checkDependencies(declarations, [{ ...provider, health: 'healthy' }], 'consumer')
  for (const health of ['pending', 'critical', 'offline']) {
    assert.throws(() => checkDependencies(declarations, [{ ...provider, health }], 'consumer'), /requires provider/)
  }
  assert.throws(() => checkDependencies(declarations, [provider, provider], 'consumer'), /requires provider/)
})

caseTest('dependency declarations reject malformed, duplicate and self dependencies', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  for (const value of [{}, [null], [{ componentId: 'provider', version: '1.0.0' }], [{ componentId: 'a', range: 'latest' }], [{ componentId: 'consumer', range: '>=1.0.0 <2.0.0-0' }], Array(21).fill({}), [{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0' }, { componentId: 'provider', range: '>=1.0.0 <2.0.0-0' }]]) {
    assert.throws(() => checkDependencies(value, installed, 'consumer'), /dependenc/)
  }
})

caseTest('dependency ranges reject missing providers and versions outside the declared bounds', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  for (const version of ['0.9.0', '1.0.1', '2.0.0']) assert.throws(() => checkDependencies([{ componentId: 'provider', range: compatibleDependencyRange(version) }], installed, 'consumer'), /requires/)
  assert.throws(() => checkDependencies([{ componentId: 'absent', range: '>=1.0.0 <2.0.0-0' }], installed, 'consumer'), /requires/)
  checkDependencies([{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0' }], installed, 'consumer')
})

caseTest('all dependencies must be installed; absent list is allowed', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkDependencies(undefined, [], 'consumer')
  checkDependencies(installed.map(({ id, version }) => ({ componentId: id, range: compatibleDependencyRange(version) })), installed, 'consumer')
  assert.throws(() => checkDependencies(installed.map(({ id, version }) => ({ componentId: id, range: compatibleDependencyRange(version) })), installed.slice(0, 1), 'consumer'), /provider/)
})


caseTest('dependency host declarations are explicit, validated and bound to release metadata', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const local = { componentId: 'provider', range: '>=1.0.0 <2.0.0-0' }
  const remote = { ...local, host: 'service' as const }
  assert.deepEqual(checkedDependencyDeclarations([remote], 'consumer'), [remote])
  assert.throws(() => checkedDependencyDeclarations([{ ...local, host: 'unknown' }], 'consumer'), /dependency/)
  const release = { componentId: 'consumer', dependencies: [remote] }
  checkPluginReleaseMetadata({ dependencies: [remote] }, release)
  assert.throws(() => checkPluginReleaseMetadata({ dependencies: [local] }, release), /do not match/)
  assert.throws(() => checkPluginReleaseMetadata({ dependencies: [{ ...local, host: 'core' }] }, release), /do not match/)
})

caseTest('release dependency equality validates both sides and compares complete declarations without mutation', { category: 'unit', reason: 'The shared release contract compares declaration values and action sets without changing immutable inputs.' }, () => {
  const dependency = { componentId: 'provider', range: '>=1.0.0-0 <2.0.0-0', actions: ['hooks.list', 'hooks.register'] }
  const local = { componentId: 'account', range: '>=1.0.0-0 <2.0.0-0', host: 'core' as const }
  const declarations = [dependency, local]
  const reordered = [{ host: 'core' as const, range: local.range, componentId: local.componentId },
    { actions: ['hooks.register', 'hooks.list'], range: dependency.range, componentId: dependency.componentId }]
  const before = JSON.stringify([declarations, reordered])
  const checks = [checkPluginReleaseDependencies, (value: unknown, release: Parameters<typeof checkPluginReleaseDependencies>[1]) => checkPluginReleaseMetadata({ dependencies: value }, release)]
  for (const check of checks) {
    check(declarations, { componentId: 'consumer', dependencies: declarations })
    check(declarations, { componentId: 'consumer', dependencies: reordered })
    check(undefined, { componentId: 'consumer', dependencies: [] })
    for (const changed of [
      { componentId: dependency.componentId, range: dependency.range },
      { ...dependency, actions: ['hooks.list'] },
      { ...dependency, actions: ['hooks.list', 'hooks.remove'] },
      { ...dependency, componentId: 'another-provider' },
      { ...dependency, range: '>=2.0.0-0 <3.0.0-0' },
      { ...dependency, host: 'core' as const },
      { ...dependency, host: 'service' as const },
    ]) {
      const release = { componentId: 'consumer', dependencies: [changed, local] }
      assert.throws(() => check(declarations, release), /do not match/)
      assert.throws(() => check(release.dependencies, { componentId: 'consumer', dependencies: declarations }), /do not match/)
    }
    for (const invalid of [null, {}, [null], [{ ...dependency, componentId: 'consumer' }], [dependency, dependency],
      [{ ...dependency, version: '1.0.0' }], [{ ...dependency, range: 'latest' }], [{ ...dependency, host: 'unknown' }],
      [{ ...dependency, actions: [] }], [{ ...dependency, actions: ['hooks.list', 'hooks.list'] }], [{ ...dependency, actions: ['*'] }]]) {
      assert.throws(() => check(invalid, { componentId: 'consumer', dependencies: declarations }))
      assert.throws(() => check(declarations, { componentId: 'consumer', dependencies: invalid as typeof declarations }))
    }
  }
  assert.equal(JSON.stringify([declarations, reordered]), before)
})

caseTest('prepared native bundles retain immutable bytes while accepting equivalent published dependency declarations', { category: 'unit', reason: 'Runs the production description producer and BundleHost prepare/verify path across persisted candidate JSON, proving object-key and declaration/action ordering is irrelevant while identity, dependency values, source SHA and archived modules remain strict.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-prepared-dependencies-'))
  const services = createClientInstallationServices(join(root, 'native-artifacts'), join(root, 'native-inventory.json'))
  const telemetry = setupTelemetry({ serviceName: 'prepared-dependencies-test' }), context = new Context()
  telemetry.provide(context)
  const host = new BundleHost(context, services, createPluginIsolationObservation)
  const bytes = Buffer.from(JSON.stringify({ manifest: { id: 'prepared-consumer', version: '1.0.0', hostApi: '4',
    business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'prepared-test' }, dependencies: [
      { componentId: 'retained-resource', host: 'resource', range: '>=1.0.0-0 <2.0.0-0' },
      { componentId: 'retained-provider', range: '>=1.0.0-0 <2.0.0-0', actions: ['write', 'read'], optional: true },
      { componentId: 'remote-service', range: '>=1.0.0-0 <2.0.0-0', host: 'service', actions: ['initialize'], initializationActions: [] },
    ] }, files: { 'business.mjs': 'export const version="1.0.0";export default()=>{}', 'contract.mjs': 'export {}' } }))
  const release = describePlugin(bytes, { artifact: 'https://artifact.example/prepared.json', publisher: 'fixture' })
  try {
    await host.restore()
    assert.notEqual(JSON.stringify(JSON.parse(bytes.toString('utf8')).manifest.dependencies), JSON.stringify(release.dependencies), 'the actual description producer changes the resource declaration key order')
    const revision = JSON.parse(JSON.stringify(await host.prepareRelease(release, undefined, 'prepared-test', bytes)))
    const original = JSON.stringify([revision, release])
    await host.verifyPreparedRelease(revision, release)
    const reordered = { ...release, dependencies: release.dependencies!.toReversed().map(dependency => ({ ...dependency,
      ...(dependency.actions ? { actions: dependency.actions.toReversed() } : {}) })) }
    await host.verifyPreparedRelease(revision, reordered)
    for (const change of [
      { range: '>=2.0.0-0 <3.0.0-0' }, { host: 'core' as const }, { optional: undefined }, { actions: ['read'] },
    ]) {
      const changed = structuredClone(release)
      changed.dependencies![1] = { ...changed.dependencies![1]!, ...change }
      await assert.rejects(host.verifyPreparedRelease(revision, changed), /release dependencies do not match/)
    }
    const changedInitialization = structuredClone(release)
    delete changedInitialization.dependencies![2]!.initializationActions
    await assert.rejects(host.verifyPreparedRelease(revision, changedInitialization), /release dependencies do not match/)
    await assert.rejects(host.verifyPreparedRelease({ ...revision, manifest: { ...revision.manifest, version: '2.0.0' } }, release), /prepared plugin metadata differs/)
    assert.equal(JSON.stringify([revision, release]), original, 'comparison must not rewrite either immutable input')
    const source = services.archive.sourceArtifact(release.sha256), sourceBytes = await readFile(source)
    const sourceJson = JSON.parse(sourceBytes.toString('utf8')) as { envelopeVersion?: number; sha256?: string }
    assert.equal(sourceJson.envelopeVersion, 1, 'prepared plugin source is stored as a compact deterministic envelope')
    assert.equal(sourceJson.sha256, release.sha256)
    await writeFile(source, 'corrupt source')
    await assert.rejects(host.verifyPreparedRelease(revision, release), /prepared plugin source checksum mismatch/)
    assert.equal(await readFile(source, 'utf8'), 'corrupt source')
    await writeFile(source, bytes)
    await host.verifyPreparedRelease(revision, release)
    await writeFile(source, sourceBytes)
    const module = join(services.artifactRoot!, revision.digest, 'business.mjs')
    await writeFile(module, 'corrupt module')
    await assert.rejects(host.verifyPreparedRelease(revision, release), /prepared plugin archive differs/)
    assert.equal(await readFile(module, 'utf8'), 'corrupt module')
    await writeFile(module, 'export const version="1.0.0";export default()=>{}')
    const archivedManifest = join(services.artifactRoot!, revision.digest, 'manifest.json')
    const manifestBytes = await readFile(archivedManifest)
    await writeFile(archivedManifest, '{"id":"tampered"}')
    await assert.rejects(host.verifyPreparedRelease(revision, release), /archived bundle manifest is corrupt/)
    await writeFile(archivedManifest, manifestBytes)
    await host.verifyPreparedRelease(revision, release)
    assert.equal(host.installed().length, 0, 'preparation and verification do not activate a plugin')
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('native bundle inventory restoration validates multiple revisions concurrently while preserving order and strict tamper rejection', { category: 'unit', reason: 'Exercises bounded-concurrency BundleInventory.readRestoration across many prepared bundles with current and previous revisions, confirming deterministic ordering and strict rejection of tampered files or manifests.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-restore-concurrent-'))
  const services = createClientInstallationServices(join(root, 'native-artifacts'), join(root, 'native-inventory.json'))
  const telemetry = setupTelemetry({ serviceName: 'bundle-restore-concurrent-test' }), context = new Context()
  telemetry.provide(context)
  const host = new BundleHost(context, services, createPluginIsolationObservation)
  try {
    await host.restore()
    const snapshot = new Map<string, { current: Awaited<ReturnType<typeof host.prepareRelease>>; previous: Awaited<ReturnType<typeof host.prepareRelease>>; enabled: boolean }>()
    const expectedIds: string[] = []
    for (let i = 0; i < 12; i++) {
      const id = `concurrent-plugin-${String(i).padStart(2, '0')}`
      expectedIds.push(id)
      const makeBytes = (version: string) => Buffer.from(JSON.stringify({
        manifest: { id, version, hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id }, dependencies: [] },
        files: { 'business.mjs': `export const version=${JSON.stringify(version)};export default()=>{}`, 'contract.mjs': 'export {}' },
      }))
      const prevBytes = makeBytes('1.0.0'), currBytes = makeBytes('1.1.0')
      const prevRelease = describePlugin(prevBytes, { artifact: `https://artifact.example/${id}-1.0.0.json`, publisher: 'fixture' })
      const currRelease = describePlugin(currBytes, { artifact: `https://artifact.example/${id}-1.1.0.json`, publisher: 'fixture' })
      const previous = await host.prepareRelease(prevRelease, undefined, id, prevBytes)
      const current = await host.prepareRelease(currRelease, undefined, id, currBytes)
      snapshot.set(id, { current, previous, enabled: i % 2 === 0 })
    }
    await services.inventory.replaceSnapshot(snapshot)

    const secondServices = createClientInstallationServices(join(root, 'native-artifacts'), join(root, 'native-inventory.json'))
    const secondHost = new BundleHost(context, secondServices, createPluginIsolationObservation)
    try {
      await secondHost.restore()
      assert.deepEqual([...secondServices.inventory.inventory.keys()], expectedIds, 'concurrent restoration must preserve deterministic inventory order')
      for (const id of expectedIds) {
        const restored = secondServices.inventory.inventory.get(id)
        assert.equal(restored?.current.manifest.version, '1.1.0')
        assert.equal(restored?.previous?.manifest.version, '1.0.0')
      }
    } finally { await secondHost.close() }

    const victim = snapshot.get(expectedIds[7]!)!
    const victimManifest = join(services.artifactRoot!, victim.previous.digest, 'manifest.json')
    const savedManifest = await readFile(victimManifest)
    await writeFile(victimManifest, '{"id":"corrupt"}')
    const thirdServices = createClientInstallationServices(join(root, 'native-artifacts'), join(root, 'native-inventory.json'))
    const thirdHost = new BundleHost(context, thirdServices, createPluginIsolationObservation)
    try {
      await assert.rejects(thirdHost.restore(), /archived bundle manifest is corrupt/)
    } finally {
      await writeFile(victimManifest, savedManifest)
      await thirdHost.close()
    }
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Server history archive integrity preserves opaque declarations while rejecting metadata drift and unsafe module paths', { category: 'unit', reason: 'Compares real serialized archive declarations without interpreting obsolete dependency versions, preserving declaration ordering equivalence while strict activation, SHA and safe module-name checks remain mandatory.' }, () => {
  const original = artifact('historical-metadata-service', '1.0.0')
  const dependencies = [{ componentId: 'old-provider-a', version: '0.0.1', actions: ['read', 'write'] }, { componentId: 'old-provider-b', version: '0.0.2' }]
  const content = { ...JSON.parse(original.bytes.toString()), dependencies }, bytes = Buffer.from(JSON.stringify(content))
  const release: ReleaseManifest = JSON.parse(JSON.stringify({ ...original.release, dependencies, sha256: sha256(bytes) }))
  const before = JSON.stringify([release, content])
  checkpoint.deepEqual(checkedServerArchive(release, bytes).dependencies, dependencies)
  const reordered = { ...release, dependencies: dependencies.toReversed().map(item => ({ ...item, ...(item.actions ? { actions: item.actions.toReversed() } : {}) })) }
  checkpoint.deepEqual(checkedServerArchive(JSON.parse(JSON.stringify(reordered)), bytes).dependencies, dependencies)
  checkpoint.throws(() => createServerInstallationServices('unused-history-validation').validateRelease(release, bytes), /invalid, duplicate or self dependency/)
  const drift = [
    { dependencies: [{ ...dependencies[0]!, version: '0.0.9' }, dependencies[1]!] },
    { sourceKind: 'teams' }, { runtimePlatform: 'linux-x64' }, { startup: 'optional' }, { uiApi: '5' },
    { tools: [{ name: 'changed-tool' }] }, { hostApi: 'server-v2' }, { sha256: '0'.repeat(64) },
  ]
  for (const changed of drift) checkpoint.throws(() => checkedServerArchive(JSON.parse(JSON.stringify({ ...release, ...changed })), bytes))
  const unsafe = Buffer.from(JSON.stringify({ ...content, files: { ...content.files, '../outside.js': 'export {}' } }))
  checkpoint.throws(() => checkedServerArchive({ ...release, sha256: sha256(unsafe) }, unsafe), /invalid server bundle artifact/)
  checkpoint.equal(JSON.stringify([release, content]), before, 'archive validation must not rewrite a historical declaration')
})

caseTest('Server archived release identity accepts renewed digest transports and rejects corrupt stored identity or changed immutable metadata', { category: 'unit', reason: 'Verifies the production archive reader against persisted payload filenames, renewed signed URLs, invalid stored URLs and frozen metadata changes, without service or network calls.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-revision-identity-'))
  const inventory = new ServerInstallationInventory(root), value = artifact('archive-identity-service', '1.0.0')
  const selected = { ...value.release, artifact: 'server-artifact.json' }
  const directory = join(root, 'server-components', selected.componentId, selected.version), metadata = join(directory, '.host/release.json')
  const files = JSON.parse(value.bytes.toString('utf8')).files as Record<string, string>
  try {
    await inventory.prepareFiles(directory, selected, files, value.bytes)
    const original = await readFile(metadata)
    const renewed = { ...selected, artifact: `https://archive.example/artifacts/sha256/${selected.sha256}?expires=renewed` }
    await inventory.prepareFiles(directory, renewed, files, value.bytes)
    checkpoint.deepEqual(await readFile(metadata), original)
    for (const artifact of ['../artifact.json', 'release.json', `https://other.example/not-artifacts/${selected.sha256}`, `https://archive.example/artifacts/sha256/${'f'.repeat(64)}`, `https://user:secret@archive.example/artifacts/sha256/${selected.sha256}`, `ftp://archive.example/artifacts/sha256/${selected.sha256}`]) {
      const broken = Buffer.from(JSON.stringify({ ...selected, artifact }))
      await writeFile(metadata, broken)
      await checkpoint.rejects(inventory.prepareFiles(directory, renewed, files, value.bytes), /stored server artifact identity differs/)
      checkpoint.deepEqual(await readFile(metadata), broken)
    }
    await writeFile(metadata, original)
    await checkpoint.rejects(inventory.prepareFiles(directory, { ...renewed, publisher: 'changed' }, files, value.bytes), /stored server release metadata differs/)
    await checkpoint.rejects(inventory.prepareFiles(directory, { ...selected, artifact: 'different-artifact.json' }, files, value.bytes), /stored server artifact identity differs/)
    await writeFile(metadata, JSON.stringify(renewed))
    await inventory.prepareFiles(directory, selected, files, value.bytes)
    checkpoint.deepEqual(JSON.parse(await readFile(metadata, 'utf8')), renewed)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Server archived release identity compares immutable metadata using the persisted JSON value', { category: 'unit', reason: 'Round-trips the real plugin description producer through persisted JSON, preserving optional undefined semantics while rejecting changed JSON metadata and retaining the original archive bytes.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-revision-json-'))
  const services = createServerInstallationServices(root), inventory = services.inventory
  const value = artifact('archive-json-service', '1.0.0')
  const release = describePlugin(value.bytes, { artifact: 'artifact.json', publisher: 'test' })
  const directory = join(root, 'server-components', release.componentId, release.version), metadata = join(directory, '.host/release.json')
  const files = JSON.parse(value.bytes.toString('utf8')).files as Record<string, string>
  try {
    await inventory.prepareFiles(directory, release, files, value.bytes)
    const original = await readFile(metadata), stored = JSON.parse(original.toString('utf8')) as ReleaseManifest
    checkpoint.deepEqual(stored, JSON.parse(JSON.stringify(release)))
    await inventory.prepareFiles(directory, { ...release, source: undefined }, files, value.bytes)
    checkpoint.deepEqual(await inventory.retainedArtifact(release, value.bytes), value.bytes)
    checkpoint.deepEqual((await inventory.readRevision(release.componentId, release.version, services.validateRelease)).release, stored)
    checkpoint.deepEqual(await readFile(metadata), original)
    for (const changed of [
      { ...release, uiApi: '5' },
      { ...release, source: { ref: 'changed', commit: 'f'.repeat(40) } },
      { ...release, tools: undefined },
      { ...release, source: null as unknown as ReleaseManifest['source'] },
    ]) {
      await checkpoint.rejects(inventory.prepareFiles(directory, changed, files, value.bytes), /stored server release metadata differs/)
      checkpoint.deepEqual(await readFile(metadata), original)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Server revision staging keeps legal module names ending in tmp independent of write order', { category: 'unit', reason: 'Writes and reads real immutable revisions through the production inventory, including a legal module that previously collided with the atomic writer temporary filename.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-revision-module-names-'))
  const services = createServerInstallationServices(root), inventory = services.inventory
  try {
    for (const [index, temporaryFirst] of [true, false].entries()) {
      const value = artifact('module-names-service', `${index + 1}.0.0`)
      const parsed = JSON.parse(value.bytes.toString('utf8')) as { files: Record<string, string> }
      const auxiliary = { 'contract.json.tmp': 'legitimate retained module', 'business.mjs.tmp': 'another legitimate module' }
      parsed.files = temporaryFirst ? { ...auxiliary, ...parsed.files } : { ...parsed.files, ...auxiliary }
      const bytes = Buffer.from(JSON.stringify(parsed)), sha = sha256(bytes)
      const release = { ...value.release, sha256: sha, signature: signRelease(keys.privateKey, value.release.componentId, value.release.version, sha) }
      const directory = join(root, 'server-components', release.componentId, release.version)
      await inventory.prepareFiles(directory, release, parsed.files, bytes)
      const restored = await inventory.readRevision(release.componentId, release.version, services.validateRelease)
      checkpoint.deepEqual(restored.bytes, bytes)
      for (const [name, value] of Object.entries(parsed.files)) checkpoint.equal(await readFile(join(directory, name), 'utf8'), value)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
