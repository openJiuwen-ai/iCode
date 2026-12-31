// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createDeploymentPlan } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packSampleBundle } from '../../../../../engineering/tests/fixtures/tool-management/client-pack.js'
import assert from 'node:assert/strict'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { checkedDependencyRange, compatibleDependencyRange, dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import { checkDependencies, checkPluginCall, pluginDependencyError } from '../../../../../framework/shared/plugin-validation/runtime-policy.js'
import { checkedDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { latestComponentReleases, type DependencyRelease, type ReleaseReference } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { releasePlanner } from '../../../../../framework/shared/dependencies/release-planner.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { checkPluginReleaseDependencies } from '../../../../../engineering/release/contracts/plugin-release-validation.js'
import { validateReleaseSet } from '../../../../../engineering/release/validation/release-set.js'
import { resolveReleaseDependencies } from '../../../../../engineering/release/src/release-plan.js'
import { describePlugin } from '../../../../../engineering/release/plugin-release.js'
import { sha256, signRelease, verifyRelease } from '../../../../../engineering/release/src/releases.js'
import { generateKeyPairSync } from 'node:crypto'


caseTest('dependency test minima and major bounds use the same policy including major zero', { category: 'unit', reason: 'Pure version policy and frozen graph validation without lifecycle side effects.' }, () => {
  const range = '>=0.0.3-test.2 <1.0.0-0'
  for (const version of ['0.0.3-test.2', '0.0.3-test.3', '0.0.4-test.1', '0.1.0-test.1', '0.9.0']) assert.equal(dependencySatisfied(version, range), true, version)
  for (const version of ['0.0.3-test.1', '0.0.2', '1.0.0-test.1', '1.0.0', '2.0.0', 'broken']) assert.equal(dependencySatisfied(version, range), false, version)
  assert.equal(dependencySatisfied(undefined, range), false)
  assert.equal(compatibleDependencyRange('1.2.0'), '>=1.2.0 <2.0.0-0')
  assert.equal(compatibleDependencyRange('1.2.0', 3), '>=1.2.0 <3.0.0-0')
  for (const invalid of ['1.2.0', '^0.2.0', '>=1.2.0', '>=1.2.0 <2.0.0', '>=2.0.0 <2.0.0-0', '>=01.0.0 <2.0.0-0']) assert.throws(() => checkedDependencyRange(invalid), /dependency range/)
})

caseTest('runtime and manifest checks enforce ranges, healthy single providers and immutable declarations', { category: 'unit', reason: 'Pure version policy and frozen graph validation without lifecycle side effects.' }, () => {
  const dependencies = [{ componentId: 'provider', range: '>=1.2.0 <2.0.0-0' }]
  assert.deepEqual(checkedDependencyDeclarations(dependencies, 'consumer'), dependencies)
  assert.throws(() => checkedDependencyDeclarations([{ componentId: 'provider', version: '1.2.0' }], 'consumer'), /dependency/)
  checkDependencies(dependencies, [{ id: 'provider', version: '1.3.0', health: 'healthy' }], 'consumer')
  for (const installed of [[], [{ id: 'provider', version: '1.1.0' }], [{ id: 'provider', version: '2.0.0' }], [{ id: 'provider', version: '1.3.0', health: 'critical' as const }], [{ id: 'provider', version: '1.2.0' }, { id: 'provider', version: '1.3.0' }]]) assert.throws(() => checkDependencies(dependencies, installed, 'consumer'), /requires provider/)
  const scope = { layer: 'platform' as const, id: 'identity' }
  checkPluginCall({ id: 'consumer', dependencies, pluginScope: scope }, 'provider', { id: 'provider', version: '1.9.0', pluginScope: scope })
  assert.throws(() => checkPluginCall({ id: 'consumer', dependencies, pluginScope: scope }, 'provider', { id: 'provider', version: '2.0.0-test.1', pluginScope: scope }), /requires provider/)
})

caseTest('optional dependency remains explicit, does not expand closure and never weakens an installed provider check', { category: 'unit', reason: 'Frozen metadata and range policy must distinguish an absent optional provider from an incompatible selected provider.' }, async () => {
  const dependency = { componentId: 'provider', range: '>=1.0.0 <2.0.0-0', optional: true as const, actions: ['template.read'] }
  const consumer = { componentId: 'consumer', version: '1.0.0', hostApi: 'server-v3', dependencies: [dependency] }
  const provider = (version: string) => ({ componentId: 'provider', version, hostApi: 'server-v3' })
  assert.deepEqual(checkedDependencyDeclarations([dependency], 'consumer'), [dependency])
  assert.throws(() => checkedDependencyDeclarations([{ ...dependency, optional: false }], 'consumer'), /dependency/)
  assert.throws(() => checkPluginReleaseDependencies([dependency], { componentId: 'consumer', dependencies: [{ componentId: 'provider', range: dependency.range }] }), /do not match/)
  checkPluginReleaseDependencies([dependency], { componentId: 'consumer', dependencies: [dependency] })
  assert.throws(() => checkPluginReleaseDependencies([dependency], { componentId: 'consumer', dependencies: [{ ...dependency, actions: ['template.write'] }] }), /do not match/)
  const bytes = Buffer.from(JSON.stringify({ componentId: 'consumer', version: '1.0.0', hostApi: 'server-v2', dependencies: [dependency] }))
  const signed = describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  signed.signature = signRelease(privateKey, signed.componentId, signed.version, signed.sha256)
  assert.deepEqual(JSON.parse(JSON.stringify(signed)).dependencies, [dependency])
  assert.equal(verifyRelease(publicKey, signed.componentId, signed.version, sha256(bytes), signed.signature), true)
  assert.equal(verifyRelease(publicKey, signed.componentId, signed.version, sha256(Buffer.from(bytes.toString().replace('template.read', 'template.write'))), signed.signature), false)
  checkDependencies([dependency], [], 'consumer')
  assert.throws(() => checkDependencies([dependency], [{ id: 'provider', version: '2.0.0', health: 'healthy' }], 'consumer'), /requires provider/)
  assert.throws(() => checkDependencies([dependency], [{ id: 'provider', version: '1.0.0', health: 'critical' }], 'consumer'), /requires provider/)
  const scope = { layer: 'platform' as const, id: 'example' }
  assert.throws(() => checkPluginCall({ id: 'consumer', pluginScope: scope, dependencies: [dependency] }, 'provider', undefined), /requires provider/)
  assert.equal(pluginDependencyError({ id: 'consumer', pluginScope: scope, dependencies: [dependency] }, () => undefined, new Set(['provider'])), undefined)
  const caller = { id: 'consumer', pluginScope: { layer: 'business' as const, id: 'a' }, dependencies: [dependency] }
  const target = { id: 'provider', version: '1.0.0', pluginScope: { layer: 'business' as const, id: 'b' }, peerActions: ['template.read'] }
  checkPluginCall(caller, 'provider', target, { action: 'template.read' })
  assert.throws(() => checkPluginCall(caller, 'provider', { ...target, peerActions: ['template.write'] }, { action: 'template.read' }), /cannot call/)
  assert.throws(() => checkPluginCall(caller, 'provider', target, { action: 'template.write' }), /cannot call/)
  assert.deepEqual(resolveReleaseDependencies([consumer], [provider('1.0.0')]), [consumer])
  assert.doesNotThrow(() => validateReleaseSet([consumer]))
  assert.throws(() => validateReleaseSet([consumer, provider('2.0.0')]), /requires provider/)
  const plan = planner([consumer, provider('2.0.0')], [consumer, provider('2.0.0')])
  await plan.add(consumer); assert.equal(plan.releases.has('provider'), false)
  await assert.rejects(plan.add(provider('2.0.0')), /incompatible optional dependency/)
  const reverse = planner([consumer, provider('2.0.0')], [consumer, provider('2.0.0')])
  await reverse.add(provider('2.0.0'))
  await assert.rejects(reverse.add(consumer), /requires provider/)
  const wrongHost = { ...provider('1.0.0'), hostApi: '4' }
  for (const ordered of [[consumer, wrongHost], [wrongHost, consumer]]) {
    const hostPlan = planner(ordered, ordered)
    await hostPlan.add(ordered[0]!)
    await assert.rejects(hostPlan.add(ordered[1]!), /host mismatch|incompatible optional dependency/)
  }
  const manifest = (value: DependencyRelease): ReleaseManifest => ({ ...value, hostApi: value.hostApi!, artifact: 'https://example.test/artifact.json', sha256: 'b'.repeat(64), publisher: 'test' })
  const deploy = (providers: DependencyRelease[]) => createDeploymentPlan({ catalogRevision: 'a'.repeat(64), releases: [consumer, ...providers].map(manifest), baselines: [{ nodeId: 'service', role: 'server', components: [] }], nodeIds: [], targets: [consumer, ...providers].map(manifest), createdBy: 'owner', createdAt: '2026-09-16T00:00:00.000Z', prepareTimeoutMs: 1000 })
  assert.equal(deploy([]).hosts.find(host => host.role === 'server')!.components.length, 1)
  assert.throws(() => deploy([provider('2.0.0')]), /requires provider/)
  assert.equal(deploy([provider('1.0.0')]).hosts.find(host => host.role === 'server')!.components.length, 2)
})

function planner(catalog: DependencyRelease[], targets: ReleaseReference[]) {
  const latest = new Map(latestComponentReleases(catalog, compareReleaseVersions).map(item => [item.componentId, item]))
  return releasePlanner(async ref => {
    const release = catalog.find(item => item.componentId === ref.componentId && item.version === ref.version)
    if (!release) throw new Error(`missing ${ref.componentId}@${ref.version}`)
    return release
  }, message => new Error(message), { targets, latest: async id => {
    const release = latest.get(id)
    if (!release) throw new Error(`missing ${id}`)
    return release
  } })
}

caseTest('native removal declarations reject either mixed generation before plugin calls or deployment', {
  category: 'harness',
  reason: 'Exercises production SPI extension and dependency validators with authored manifests at the adapter SPI and runtime dependency boundaries.',
}, async () => {
  const versions = JSON.parse(await readFile('engineering/release/versions.json', 'utf8')).components as Record<string, string>
  const management = JSON.parse(await readFile('business/foundation/agent-management/manifest.json', 'utf8')).client
  const execution = JSON.parse(await readFile('business/foundation/agent-execution/manifest.json', 'utf8')).client
  const manifest = (value: DependencyRelease): ReleaseManifest => ({ ...value, hostApi: value.hostApi!, artifact: 'https://example.test/artifact.json', sha256: 'b'.repeat(64), publisher: 'test' })
  assert.ok(management.extensions?.defines?.some((item: { point: string; version: number }) => item.point === 'agent.adapter' && item.version === 1), 'agent-management must define agent.adapter@1')
  for (const tool of ['icode', 'codex', 'opencode', 'pi', 'dsh']) {
    const id = `agent-adapter-${tool}`
    const adapter = JSON.parse(await readFile(`business/domain/${id}/manifest.json`, 'utf8')).client
    assert.equal(checkedDependencyDeclarations(management.dependencies, management.id).some(item => item.componentId === id), false, `agent-management must not hard-depend on ${id}`)
    assert.ok(adapter.extensions?.implements?.some((item: { point: string; version: number }) => item.point === 'agent.adapter' && item.version === 1), `${id} must implement agent.adapter@1`)
    assert.doesNotThrow(() => checkPluginCall(
      { id: management.id, pluginScope: management.pluginScope, dependencies: management.dependencies, extensions: management.extensions }, id,
      { id, version: versions[id]!, pluginScope: adapter.pluginScope, extensions: adapter.extensions }, { action: 'configuration.application' },
    ))
    assert.throws(() => checkPluginCall(
      { id: management.id, pluginScope: management.pluginScope, dependencies: management.dependencies, extensions: management.extensions }, id,
      { id, version: versions[id]!, pluginScope: adapter.pluginScope, extensions: { implements: [{ point: 'agent.adapter', version: 2, id: tool }] } }, { action: 'configuration.application' },
    ), /did not declare dependency/)
  }
  const execDep = checkedDependencyDeclarations(management.dependencies, management.id).find(item => item.componentId === 'agent-execution')!
  assert.ok(execDep, 'agent-management must declare agent-execution')
  const currentProvider: DependencyRelease = { componentId: 'agent-execution', version: versions['agent-execution']!, hostApi: execution.hostApi }
  const previousProvider = { ...currentProvider, version: '1.0.0' }
  const currentConsumer: DependencyRelease = { componentId: management.id, version: versions[management.id]!, hostApi: management.hostApi, dependencies: [execDep] }
  const deploy = (consumer: DependencyRelease, provider: DependencyRelease) => createDeploymentPlan({
    catalogRevision: 'a'.repeat(64), releases: [consumer, provider].map(manifest),
    baselines: [{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'client', role: 'client', components: [] }], nodeIds: ['client'],
    targets: [consumer, provider].map(manifest), createdBy: 'owner', createdAt: '2026-12-03T00:00:00Z', prepareTimeoutMs: 1000,
  })
  assert.throws(() => deploy(currentConsumer, previousProvider), /requires agent-execution@/)
  assert.equal(deploy(currentConsumer, currentProvider).hosts.find(host => host.nodeId === 'client')!.components.length, 2)
})

caseTest('resource detail declares its first supported Service version and keeps old clients compatible', {
  category: 'harness',
  reason: 'Checks authored cross-host dependency metadata through the production release planner without a live Service or client installation.',
}, async () => {
  const source = JSON.parse(await readFile('business/domain/agent-resources/manifest.json', 'utf8'))
  const versions = JSON.parse(await readFile('engineering/release/versions.json', 'utf8')).components as Record<string, string>
  const dependency = checkedDependencyDeclarations(source.client.dependencies, source.client.id).find(item => item.componentId === source.service.componentId)!
  assert.ok(dependency, 'resource detail must declare its Service dependency')
  const client: DependencyRelease = { componentId: source.client.id, version: versions[source.client.id]!, hostApi: source.client.hostApi, dependencies: [dependency] }
  const server: DependencyRelease = { componentId: source.service.componentId, version: versions[source.service.componentId]!, hostApi: source.service.hostApi }
  for (const version of ['1.0.38', '1.0.38-test.99']) {
    await assert.rejects(planner([client, { ...server, version }], [client]).add(client), /requires agent-resources-server/)
  }
  const selected = planner([client, server], [client])
  await selected.add(client)
  assert.equal(selected.releases.get(server.componentId)?.version, server.version)
  const oldClient = { ...client, version: '1.0.41', dependencies: [{ ...dependency, range: '>=1.0.34-0 <2.0.0-0' }] }
  await planner([oldClient, server], [oldClient]).add(oldClient)
})

caseTest('frozen range planning reuses consumers and refuses an incompatible latest instead of selecting old packages', { category: 'unit', reason: 'Pure version policy and frozen graph validation without lifecycle side effects.' }, async () => {
  const consumer = { componentId: 'consumer', version: '1.0.0', hostApi: '5', dependencies: [{ componentId: 'provider', range: '>=1.2.0 <2.0.0-0' }] }
  const provider = (version: string) => ({ componentId: 'provider', version, hostApi: '5' })
  const before = structuredClone(consumer)
  const plan = planner([consumer, provider('1.2.0'), provider('1.3.0')], [consumer])
  await plan.add(consumer)
  assert.equal(plan.releases.get('provider')!.version, '1.3.0')
  assert.deepEqual(consumer, before)
  await assert.rejects(planner([consumer, provider('1.2.0'), provider('2.0.0')], [consumer]).add(consumer), /requires provider@.*selected 2.0.0/)
  const explicit = planner([consumer, provider('1.2.0'), provider('1.3.0')], [consumer, provider('1.2.0')])
  await explicit.add(consumer)
  await explicit.add(provider('1.2.0'))
  assert.equal(explicit.releases.get('provider')!.version, '1.2.0')
})

caseTest('range planning checks missing providers, cycles and explicit cross-host edges', { category: 'unit', reason: 'Pure version policy and frozen graph validation without lifecycle side effects.' }, async () => {
  const provider = { componentId: 'provider', version: '1.2.0', hostApi: 'server-v2' }
  const consumer = { componentId: 'consumer', version: '1.0.0', hostApi: '5', dependencies: [{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0', host: 'service' as const }] }
  await planner([consumer, provider], [consumer]).add(consumer)
  await assert.rejects(planner([consumer], [consumer]).add(consumer), /missing provider/)
  const implicit = { ...consumer, dependencies: consumer.dependencies.map(({ host, ...dependency }) => dependency) }
  await assert.rejects(planner([implicit, provider], [implicit]).add(implicit), /host mismatch/)
  const a = { componentId: 'a', version: '1.0.0', dependencies: [{ componentId: 'b', range: '>=1.0.0 <2.0.0-0' }] }
  const b = { componentId: 'b', version: '1.0.0', dependencies: [{ componentId: 'a', range: '>=1.0.0 <2.0.0-0' }] }
  await assert.rejects(planner([a, b], [a]).add(a), /cycle/)
})

caseTest('official end-to-end sample artifact freezes its declared Service companion without rebuilding consumer ranges', { category: 'harness', reason: 'Checks official artifact production and the Control shared frozen planner in temporary files without starting a managed lifecycle.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-sample-range-'))
  try {
    const source = JSON.parse(await readFile(new URL('../../../../../engineering/tests/fixtures/tool-management/end-to-end-manifest.json', import.meta.url), 'utf8'))
    const file = join(root, 'end-to-end.json')
    const artifact = await packSampleBundle('1.7.0-test.3', file, false, true)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), artifact)
    assert.deepEqual(artifact.manifest.dependencies, source.dependencies, 'packing must preserve authoritative ranges rather than injecting the consumer version')
    const consumer: DependencyRelease = { componentId: artifact.manifest.id, version: artifact.manifest.version, hostApi: artifact.manifest.hostApi, dependencies: artifact.manifest.dependencies }
    const account: DependencyRelease = { componentId: 'account-access', version: '1.1.0', hostApi: '5' }
    const service = (version: string): DependencyRelease => ({ componentId: 'sample-tool-management-server', version, hostApi: 'server-v2' })
    const plan = planner([consumer, account, service('1.2.0-test.4')], [consumer])
    await plan.add(consumer)
    assert.equal(plan.releases.get('sample-tool-management-server')?.version, '1.2.0-test.4')
    assert.equal(plan.releases.size, 3)
    const manifestRelease = (release: DependencyRelease): ReleaseManifest => ({ ...release, hostApi: release.hostApi!, artifact: 'https://example.test/artifact.json', sha256: 'b'.repeat(64), publisher: 'test' })
    const deployment = (providers: DependencyRelease[]) => createDeploymentPlan({ catalogRevision: 'a'.repeat(64), releases: [consumer, account, ...providers].map(manifestRelease), baselines: [{ nodeId: 'service', role: 'server', components: [] }, { nodeId: 'mac', role: 'client', components: [] }], nodeIds: ['mac'], targets: [consumer, account, ...(providers.slice(0, 1))].map(manifestRelease), createdBy: 'owner', createdAt: '2026-09-16T00:00:00.000Z', prepareTimeoutMs: 1000 })
    const frozen = deployment([service('1.2.0-test.4')])
    assert.equal(frozen.hosts.find(host => host.role === 'server')?.components.find(item => item.release.componentId === 'sample-tool-management-server')?.release.version, '1.2.0-test.4')
    assert.equal(frozen.hosts.find(host => host.nodeId === 'mac')?.components.find(item => item.release.componentId === consumer.componentId)?.release.version, consumer.version)
    assert.throws(() => deployment([]), /eligible deployment release missing: sample-tool-management-server/)
    const compatible = deployment([service('1.2.0'), service('2.0.0-test.1')])
    assert.equal(compatible.hosts.find(host => host.role === 'server')?.components.find(item => item.release.componentId === 'sample-tool-management-server')?.release.version, '1.2.0')
    assert.deepEqual(compatible.hosts.find(host => host.nodeId === 'mac')?.components.find(item => item.release.componentId === consumer.componentId)?.release.dependencies, consumer.dependencies)
    assert.throws(() => deployment([service('2.0.0-test.1')]), /requires sample-tool-management-server@.*target 2.0.0-test.1/)

    await assert.rejects(planner([consumer, account], [consumer]).add(consumer), /missing sample-tool-management-server/)
    await assert.rejects(planner([consumer, account, service('1.2.0'), service('2.0.0-test.1')], [consumer]).add(consumer), /requires sample-tool-management-server@.*selected 2.0.0-test.1/)
    const local = await packSampleBundle('1.7.0-test.3', join(root, 'local.json'))
    assert.equal((local.manifest.dependencies ?? []).some(item => item.componentId === 'sample-tool-management-server'), false, 'local-only production must not gain a remote execution requirement')
    assert.deepEqual(JSON.parse(await readFile(new URL('../../../../../engineering/tests/fixtures/tool-management/end-to-end-manifest.json', import.meta.url), 'utf8')), source)
  } finally { await rm(root, { recursive: true, force: true }) }
})
