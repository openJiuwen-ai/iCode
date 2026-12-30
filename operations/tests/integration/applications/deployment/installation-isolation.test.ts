// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { isolateInstallations } from '../../../../applications/deployment/src/delivery/installation-isolation.js'
import { createDeploymentPlan, hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { initializeClientStages, synchronizeClientStages, clientStageInstruction } from '../../../../applications/deployment/src/delivery/client-upgrade-stages.js'
import { startDeployment, receiveDeploymentReceipt } from '../../../../applications/deployment/src/delivery/deployment-execution.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { FrozenDeploymentPlan, HostPlanReceipt } from '../../../../applications/deployment/contracts/deployment-plan.js'
import { verifyIsolatedMembers } from '../../../../applications/deployment/src/runtime/deployment-isolation.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { fixtureRelease as candidateRelease, fixtureMainCandidate } from '../../../../../engineering/tests/support/release/main-candidate.js'

const release = (componentId: string, hostApi = 'server-v2', dependencies: ReleaseManifest['dependencies'] = []): ReleaseManifest => ({ componentId, hostApi, dependencies, version: '1.0.0', sha256: 'a'.repeat(64), publisher: 'owner', artifact: 'artifact.json' })
const installed = (item: ReleaseManifest): ComponentState => ({ id: item.componentId, version: item.version, type: 'feature', health: 'healthy', dependencies: item.dependencies,
  installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true } })

caseTest('installed Skills retain their measured baseline through platform readiness and business completion', {
  category: 'unit', reason: 'Reproduces MAIN validation heartbeat failures when an installed Skill was omitted from a strict staged deployment baseline.',
}, () => {
  const platform = (version: string) => ['client-core', 'client-ui', 'client-installer'].map(id => ({ ...release(id, 'component-v1'), version,
    type: 'platform' as const, supportedUiApis: ['2', '6'], size: 32 }))
  const skill = { ...release('skill-teams-configuration', 'skill-v1'), type: 'skill' as const, size: 32 }
  const consumer = { ...release('consumer', '5', [{ componentId: skill.componentId, range: '>=1.0.0 <2.0.0-0', host: 'resource' as const }]), uiApi: '2', size: 32 }
  const before = [...platform('1.0.0'), consumer, skill]
  const targets = [...platform('2.0.0'), { ...consumer, version: '2.0.0', uiApi: '6' }, skill]
  const releases = [...before, ...targets.filter(item => item !== skill)]
  const actual = before.map(item => ({ ...installed(item), type: item.type ?? 'feature' as const }))
  const baselines = isolateInstallations([{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'client', role: 'client', platform: 'linux', components: actual }], releases, targets,
    new Set(), new Set(targets.map(item => `${item.componentId}@${item.version}`)), new Set(['client']))
  const baseline = baselines.find(host => host.nodeId === 'client')!.components.find(item => item.release.componentId === skill.componentId)
  assert.deepEqual(baseline?.installation, installed(skill).installation)
  const plan = createDeploymentPlan({ baselines, releases, targets, nodeIds: ['client'], catalogRevision: 'a'.repeat(64), createdBy: 'admin', createdAt: '2026-11-12T12:00:00Z', prepareTimeoutMs: 60_000 })
  const host = plan.hosts.find(item => item.nodeId === 'client')!
  assert.equal(host.components.find(item => item.release.componentId === skill.componentId)!.change, false)
  const execution: StoredDeploymentExecution = { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [] }
  initializeClientStages(execution)
  const stage = execution.clientStages![0]!, at = '2026-11-12T12:00:01Z'
  const facts = Object.fromEntries(actual.map(item => [item.id, item.installation!]))
  const receipt = (plan: FrozenDeploymentPlan, phase: 'ready' | 'completed'): HostPlanReceipt => ({ planId: plan.id, nodeId: 'client', phase, confirmed: true,
    preparationId: startDeployment(plan).hosts.find(item => item.nodeId === 'client')!.preparationId,
    installations: Object.fromEntries(hostTransactionComponents(plan.hosts.find(item => item.nodeId === 'client')!).map(item => [item.release.componentId,
      phase === 'completed' && item.change ? { version: item.release.version, digest: item.release.sha256, artifactSha256: item.release.sha256, enabled: item.enabled } : item.baseline])) })
  receiveDeploymentReceipt(stage.platform, receipt(stage.platform.plan, 'ready'), at)
  const corrupted = structuredClone(execution)
  assert.throws(() => synchronizeClientStages(corrupted, 'client', { ...facts, [skill.componentId]: { ...facts[skill.componentId]!, artifactSha256: 'b'.repeat(64) } }, at), /baseline or target mismatch/)
  synchronizeClientStages(execution, 'client', facts, at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'client')!.phase, 'ready')
  assert.equal(clientStageInstruction(execution, stage.platform, 'client', at)!.action, 'execute')
  const platformDone = receipt(stage.platform.plan, 'completed')
  receiveDeploymentReceipt(stage.platform, platformDone, at)
  synchronizeClientStages(execution, 'client', { ...facts, ...platformDone.installations }, at)
  receiveDeploymentReceipt(stage.business, receipt(stage.business.plan, 'ready'), at)
  assert.equal(clientStageInstruction(execution, stage.business, 'client', at)!.action, 'execute')
  const businessDone = receipt(stage.business.plan, 'completed')
  receiveDeploymentReceipt(stage.business, businessDone, at)
  synchronizeClientStages(execution, 'client', businessDone.installations, at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'client')!.phase, 'completed')
})

caseTest('selected Skill baselines reject missing or corrupt publication identities without gating unselected clients', {
  category: 'unit', reason: 'Installed Skill coverage must retain identity checks and must not add a missing-history or digest fallback.',
}, () => {
  const skill = { ...release('skill-teams-configuration', 'skill-v1'), type: 'skill' as const }
  const component = { ...installed(skill), type: 'skill' as const }
  const baseline = (actual: ComponentState, archive: ReleaseManifest[], selected = true) => isolateInstallations([
    { nodeId: 'server', role: 'server', components: [] }, { nodeId: 'client', role: 'client', components: [actual] },
  ], archive, [skill], new Set(), new Set([`${skill.componentId}@${skill.version}`]), new Set(selected ? ['client'] : []))
  assert.throws(() => baseline(component, []), /verified skill installation required/)
  assert.throws(() => baseline({ ...component, installation: { ...component.installation!, artifactSha256: undefined } }, [skill]), /verified skill installation required/)
  assert.throws(() => baseline({ ...component, installation: { ...component.installation!, artifactSha256: 'b'.repeat(64) } }, [skill]), /制品不一致/)
  assert.throws(() => baseline({ ...component, installation: { ...component.installation!, digest: 'invalid' } }, [skill]), /invalid component installation identity/)
  assert.deepEqual(baseline(component, [], false).map(host => host.components), [[], []])
})

caseTest('local build isolation blocks its cross-host dependency group and preserves independent upgrade targets', { category: 'unit', reason: 'Pure isolation graph and frozen installation guard; no IO or host execution.' }, () => {
  const provider = release('provider'), dependent = release('dependent', '5', [{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0', host: 'service' }]), ordinary = release('ordinary')
  const local = { ...installed(provider), version: '0.0.0-dev.1', installation: { ...installed(provider).installation!, version: '0.0.0-dev.1' } }
  const baselines = isolateInstallations([{ nodeId: 'server', role: 'server', components: [local, installed(ordinary)] }, { nodeId: 'client', role: 'client', components: [installed(dependent)] }], [provider, dependent, ordinary], [provider, dependent, ordinary])
  assert.deepEqual(baselines[0]!.components.map(item => item.release.componentId), ['ordinary'])
  assert.equal(baselines[1]!.components.length, 0)
  assert.match(baselines[1]!.isolated![0]!.reason, /server\/provider/)
  const plan = createDeploymentPlan({ baselines, releases: [provider, dependent, ordinary], nodeIds: [], allLatest: true, scope: 'server', targets: [], catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-09-20T00:00:00Z', prepareTimeoutMs: 0 })
  assert.equal(plan.hosts[0]!.isolated![0]!.componentId, 'provider')
  assert.throws(() => createDeploymentPlan({ baselines, releases: [provider, dependent, ordinary], nodeIds: ['client'], targets: [dependent], catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-09-20T00:00:00Z', prepareTimeoutMs: 0 }), /组件已隔离/)
  assert.throws(() => verifyIsolatedMembers(plan.hosts[0]!, [{ ...local, installation: { ...local.installation, digest: 'b'.repeat(64) } }]), /isolated installation changed/)
})

caseTest('unselected unverifiable clients remain explicitly isolated without inventing dependencies on independent Service targets', { category: 'unit', reason: 'Pure isolation graph and frozen installation guard; no IO or host execution.' }, () => {
  const service = release('service'), client = release('local', '5')
  const local = installed(client)
  const hosts = [{ nodeId: 'server', role: 'server' as const, components: [installed(service)] }, { nodeId: 'unselected', role: 'client' as const, components: [local] }]
  const isolated = isolateInstallations(hosts, [service], [service, client])
  assert.equal(isolated[0]!.components.length, 1)
  delete local.dependencies
  const unknown = isolateInstallations(hosts, [service], [service, client])
  assert.deepEqual(unknown[0]!.components.map(item => item.release.componentId), ['service'])
  assert.match(unknown[1]!.isolated!.find(item => item.componentId === 'local')!.reason, /未上报安装依赖声明/)
  assert.equal(unknown[0]!.isolated, undefined)
  assert.deepEqual(unknown[1]!.isolated!.find(item => item.componentId === 'local')!.blockedBy, { nodeId: 'unselected', componentId: 'local' })
  assert.equal(unknown[1]!.isolated!.find(item => item.componentId === 'local')!.independenceUnverified, true)
})

caseTest('a catalog-missing client with a known compatible Service range does not isolate that provider', { category: 'unit', reason: 'Separates consumer eligibility from the later frozen-plan compatibility check for its Service provider.' }, () => {
  const provider = release('provider'), client = release('legacy-client', '5', [
    { componentId: 'provider', range: '>=1.0.0 <3.0.0-0', host: 'service' },
  ])
  const local = installed(client)
  const result = isolateInstallations([
    { nodeId: 'server', role: 'server', components: [installed(provider)] },
    { nodeId: 'old-client', role: 'client', components: [local] },
  ], [provider], [provider])
  assert.deepEqual(result[0]!.components.map(item => item.release.componentId), ['provider'])
  assert.deepEqual(result[1]!.isolated!.map(item => item.componentId), ['legacy-client'])
  assert.deepEqual(result[1]!.isolated![0]!.installed!.dependencies, client.dependencies)
  assert.match(result[1]!.isolated![0]!.reason, /未发布版本/)
})

caseTest('malformed installation identities and unverified platform components are not local-build exceptions', { category: 'unit', reason: 'Pure isolation graph and frozen installation guard; no IO or host execution.' }, () => {
  const item = release('broken'), component = installed(item)
  component.installation!.digest = 'broken'
  assert.throws(() => isolateInstallations([{ nodeId: 'server', role: 'server', components: [component] }], [item], [item]), /invalid component installation identity/)
  assert.throws(() => isolateInstallations([{ nodeId: 'server', role: 'server', components: [{ ...installed(item), type: 'platform' }] }], [], []), /verified platform installation required/)
})

caseTest('unverified platform installations are scoped by dependency relevance only for unselected dependency hosts', { category: 'unit', reason: 'Proves server-only dependency analysis ignores an independent old client without weakening selected-client validation.' }, () => {
  const service = release('service'), platform = release('client-core', '5')
  const oldPlatform: ComponentState = { ...installed(platform), type: 'platform', version: '0.9.0', dependencies: [], installation: { ...installed(platform).installation!, version: '0.9.0' } }
  const hosts = [{ nodeId: 'server', role: 'server' as const, components: [installed(service)] }, { nodeId: 'old-client', role: 'client' as const, components: [oldPlatform] }]
  const baselines = isolateInstallations(hosts, [service], [service, platform], new Set(['old-client']))
  assert.equal(baselines[0]!.components[0]!.release.componentId, 'service')
  assert.equal(baselines[1]!.isolated![0]!.componentId, 'client-core')
  const retained = isolateInstallations(hosts, [service], [service, platform])
  assert.deepEqual(retained[1]!.isolated![0]!.installed!.installation, oldPlatform.installation)

  delete oldPlatform.dependencies
  const unknown = isolateInstallations(hosts, [service], [service, platform], new Set(['old-client']))
  assert.deepEqual(unknown[0]!.components.map(item => item.release.componentId), ['service'])
  assert.match(unknown[1]!.isolated![0]!.reason, /未上报安装依赖声明/)
})

caseTest('known dependencies on an unverifiable client remain isolated while an unrelated server target stays eligible', { category: 'unit', reason: 'Pure isolation graph proves missing declarations are neither empty dependencies nor dependencies on the whole graph.' }, () => {
  const service = release('independent-service')
  const legacy = release('legacy-client', '5')
  const dependent = release('known-dependent', '5', [{ componentId: 'legacy-client', range: '>=1.0.0 <2.0.0-0' }])
  const unverifiable = { ...installed(legacy), version: '0.9.0', installation: { ...installed(legacy).installation!, version: '0.9.0' } }
  delete unverifiable.dependencies
  const result = isolateInstallations([
    { nodeId: 'server', role: 'server', components: [installed(service)] },
    { nodeId: 'old-client', role: 'client', components: [unverifiable, installed(dependent)] },
  ], [service, dependent], [service, legacy, dependent], new Set(['old-client']))
  assert.deepEqual(result[0]!.components.map(item => item.release.componentId), ['independent-service'])
  assert.deepEqual(result[1]!.isolated!.map(item => item.componentId), ['known-dependent', 'legacy-client'])
  assert.match(result[1]!.isolated!.find(item => item.componentId === 'known-dependent')!.reason, /old-client\/legacy-client/)
})

caseTest('a server-local bridge is isolated by its bad provider without isolating its independent provider', { category: 'unit', reason: 'Isolation follows provider-to-consumer direction while preserving server-local required-provider protection.' }, () => {

  const independent = release('independent'), local = release('local-build')
  const bridge = release('never-installed', 'server-v2', [
    { componentId: 'independent', range: '>=1.0.0 <2.0.0-0', host: 'service' },
    { componentId: 'local-build', range: '>=1.0.0 <2.0.0-0', host: 'service' },
  ])
  const host = { nodeId: 'server', role: 'server' as const, components: [installed(independent), { ...installed(local), version: '0.0.0-dev.1', installation: { ...installed(local).installation!, version: '0.0.0-dev.1' } }] }
  const result = isolateInstallations([host], [independent, bridge], [independent, bridge])
  assert.deepEqual(result[0]!.components.map(item => item.release.componentId), ['independent'])
  assert.deepEqual(result[0]!.isolated!.map(item => item.componentId), ['local-build'])
  host.components.push(installed(bridge))
  const selected = isolateInstallations([host], [independent, bridge], [independent, bridge])
  assert.deepEqual(selected[0]!.components.map(item => item.release.componentId), ['independent'])
  assert.deepEqual(selected[0]!.isolated!.map(item => item.componentId), ['local-build', 'never-installed'])
  assert.match(selected[0]!.isolated!.find(item => item.componentId === 'never-installed')!.reason, /server\/local-build/)
})

caseTest('catalog-missing selected plugins retain real installation guards for published replacements on either host', { category: 'unit', reason: 'Models directory migration without inventing an old release or treating the installed plugin as absent.' }, () => {
  for (const role of ['server', 'client'] as const) {
    const old = { ...release('migrated-plugin', role === 'server' ? 'server-v2' : '5'), version: '1.0.0-test.4' }
    const next = { ...old, version: '1.0.0-test.36324816626', sha256: 'b'.repeat(64) }
    const current = installed(old)
    const hosts = role === 'server' ? [{ nodeId: 'server', role, components: [current] }]
      : [{ nodeId: 'server', role: 'server' as const, components: [] }, { nodeId: 'client', role, components: [current] }]
    const baselines = isolateInstallations(hosts, [next], [next], new Set(), new Set([`${next.componentId}@${next.version}`]), new Set(['client']))
    const host = baselines.find(item => item.role === role)!
    assert.equal(host.isolated, undefined)
    assert.deepEqual(host.components, [], 'do not fabricate a historical ReleaseManifest')
    assert.deepEqual(host.unrecorded?.[0]?.installation, current.installation)
    for (const allLatest of [false, true]) {
      const plan = createDeploymentPlan({ baselines, releases: [next], nodeIds: role === 'client' ? ['client'] : [],
        targets: allLatest ? [] : [next], allLatest, scope: role, catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-09-20T00:00:00Z', prepareTimeoutMs: 0 })
      const selected = plan.hosts.find(item => item.role === role)!.components[0]!
      assert.deepEqual(selected.release, next)
      assert.deepEqual(selected.baseline, current.installation, 'upgrade must guard the actual old identity, not null')
      assert.equal(selected.change, true)
      assert.equal(selected.enabled, true)
    }
  }
})

caseTest('MAIN dedicated client replaces measured old installations absent from a fresh catalog without retaining unknown members', {
  category: 'unit', reason: 'The real installation isolation and candidate planner must preserve old rollback identities while rejecting an unrelated installed plugin or incomplete proof.',
}, () => {
  const core = candidateRelease('client-core', '2.0.0', [], { hostApi: 'component-v1', type: 'platform' })
  const feature = candidateRelease('feature-client', '2.0.0', [{ componentId: 'client-core', range: '>=2.0.0 <3.0.0-0' }], { hostApi: '5' })
  const oldCore = candidateRelease(core.componentId, '1.0.0', [], { hostApi: core.hostApi, type: 'platform' })
  const oldFeature = candidateRelease(feature.componentId, '1.0.0', [{ componentId: 'client-core', range: '>=1.0.0 <3.0.0-0' }], { hostApi: feature.hostApi })
  const candidate = fixtureMainCandidate([core, feature]), releases = candidate.components.map(item => item.release)
  const node = { nodeId: 'dedicated', role: 'client' as const, platform: 'linux' as const, components: [oldCore, oldFeature].map(item => ({
    ...installed(item), type: item.type!,
  })) }
  const baselines = (components: ComponentState[]) => isolateInstallations([{ nodeId: 'server', role: 'server', components: [] }, { ...node, components }],
    releases, releases, new Set(), new Set(releases.map(item => `${item.componentId}@${item.version}`)), new Set([node.nodeId]))
  const input = { candidate, catalogRevision: 'f'.repeat(64), releases, nodeIds: [node.nodeId], scope: 'client' as const,
    targets: releases.map(item => ({ componentId: item.componentId, version: item.version })), createdBy: 'admin', createdAt: candidate.createdAt, prepareTimeoutMs: 60_000 }
  const measured = baselines(node.components)
  assert.deepEqual(measured[1]!.unrecorded?.map(item => item.componentId), [core.componentId, feature.componentId])
  const planned = createDeploymentPlan({ ...input, baselines: measured })
  const changed = planned.hosts.find(host => host.nodeId === node.nodeId)!.components
  assert.deepEqual(changed.map(item => [item.release.componentId, item.baseline?.version, item.change]),
    [[core.componentId, oldCore.version, true], [feature.componentId, oldFeature.version, true]])
  assert.ok(changed.every(item => item.baseline?.artifactSha256 === (item.release.componentId === core.componentId ? oldCore : oldFeature).sha256))
  const unknown = candidateRelease('unlisted-client', '1.0.0', [], { hostApi: '5' })
  assert.throws(() => createDeploymentPlan({ ...input, baselines: baselines([...node.components, installed(unknown)]) }), /cannot retain unproved installations/)
  assert.throws(() => createDeploymentPlan({ ...input, targets: [input.targets[0]!], baselines: measured }), /unrecorded installation requires a published target/)
  assert.throws(() => baselines([{ ...node.components[0]!, installation: { ...node.components[0]!.installation!, artifactSha256: '' } }, node.components[1]!]),
    /invalid component installation identity/)
})

caseTest('catalog-missing replacement still rejects broken identities, absent declarations and incompatible consumers', { category: 'unit', reason: 'The migration permission is limited to missing history and preserves installation and dependency checks.' }, () => {
  const old = { ...release('provider'), version: '1.0.0-test.4' }
  const next = { ...old, version: '2.0.0', sha256: 'b'.repeat(64) }
  const consumer = release('consumer', 'server-v2', [{ componentId: 'provider', range: '>=1.0.0-0 <2.0.0-0' }])
  const select = (component: ComponentState, archived: ReleaseManifest[] = [next]) => isolateInstallations([
    { nodeId: 'server', role: 'server', components: [component, installed(consumer)] },
  ], [...archived, consumer], [next, consumer], new Set(), new Set(['provider@2.0.0']))
  const input = { releases: [next, consumer], nodeIds: [], targets: [next], catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-09-20T00:00:00Z', prepareTimeoutMs: 0 }
  assert.throws(() => createDeploymentPlan({ ...input, baselines: select(installed(old)) }), /consumer@1.0.0 requires provider/)
  const missingDigest = installed(old); delete missingDigest.installation!.artifactSha256
  assert.match(select(missingDigest)[0]!.isolated!.find(item => item.componentId === 'provider')!.reason, /缺少可核验/)
  const missingDependencies = installed(old); delete missingDependencies.dependencies
  assert.match(select(missingDependencies)[0]!.isolated!.find(item => item.componentId === 'provider')!.reason, /未上报安装依赖声明/)
  const inconsistent = installed(old); inconsistent.installation!.version = '9.0.0'
  assert.match(select(inconsistent)[0]!.isolated!.find(item => item.componentId === 'provider')!.reason, /制品不一致/)
  const tampered = installed(old); tampered.installation!.artifactSha256 = 'c'.repeat(64)
  assert.match(select(tampered, [old, next])[0]!.isolated!.find(item => item.componentId === 'provider')!.reason, /制品不一致/)
  const invalid = installed(old); invalid.installation!.digest = 'broken'
  assert.throws(() => select(invalid), /invalid component installation identity/)
})

caseTest('catalog-missing replacement retains old providers in the restoration transaction even when the new plugin drops them', { category: 'unit', reason: 'Frozen execution must still guard providers needed by the installed version during failure restoration.' }, () => {
  const provider = release('old-provider')
  const old = { ...release('migrated', 'server-v2', [{ componentId: provider.componentId, range: '>=1.0.0 <2.0.0-0' }]), version: '1.0.0-test.4' }
  const next = { ...release('migrated'), version: '1.0.0-test.100', sha256: 'b'.repeat(64) }
  const baselines = isolateInstallations([{ nodeId: 'server', role: 'server', components: [installed(provider), installed(old)] }],
    [provider, next], [provider, next], new Set(), new Set([`${next.componentId}@${next.version}`]))
  const plan = createDeploymentPlan({ baselines, releases: [provider, next], nodeIds: [], targets: [next], catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-09-20T00:00:00Z', prepareTimeoutMs: 0 })
  assert.deepEqual(plan.hosts[0]!.transactionComponentIds!.sort(), ['migrated', 'old-provider'])
  assert.equal(plan.hosts[0]!.components.find(item => item.release.componentId === provider.componentId)!.change, false)
})

caseTest('a disabled optional provider stays isolated without blocking transitive client targets', {
  category: 'unit', reason: 'Exercises the dependency graph and frozen client plan after removing a plugin feed.',
}, () => {
  const provider = installed(release('removed-provider', '5'))
  provider.installation!.enabled = false
  const bridge = (optional: boolean) => release('bridge', '5', [{ componentId: provider.id, range: '>=1.0.0 <2.0.0-0', ...(optional ? { optional: true } : {}) }])
  const target = release('new-consumer', '5', [{ componentId: 'bridge', range: '>=1.0.0 <2.0.0-0', optional: true }])
  const plan = (optional: boolean) => {
    const current = bridge(optional)
    const releases = [current, target]
    const baselines = isolateInstallations([
      { nodeId: 'server', role: 'server', components: [] },
      { nodeId: 'client', role: 'client', components: [provider, installed(current)] },
    ], releases, releases, new Set(), new Set([`${target.componentId}@${target.version}`]), new Set(['client']))
    return createDeploymentPlan({ baselines, releases, nodeIds: ['client'], targets: [target], catalogRevision: 'a'.repeat(64),
      createdBy: 'owner', createdAt: '2026-10-03T00:00:00Z', prepareTimeoutMs: 1000 })
  }
  const host = plan(true).hosts.find(item => item.nodeId === 'client')!
  assert.deepEqual(host.isolated?.map(item => item.componentId), [provider.id])
  assert.deepEqual(host.components.filter(item => item.change).map(item => item.release.componentId), [target.componentId])
  verifyIsolatedMembers(host, [provider])
  assert.throws(() => plan(false), /new-consumer.*removed-provider/)
  provider.installation!.enabled = true
  assert.throws(() => verifyIsolatedMembers(host, [provider]), /isolated installation changed/)
  assert.throws(() => plan(true), /new-consumer.*removed-provider/)
})

caseTest('optional service isolation follows provider host and preserves selected installation checks', {
  category: 'unit', reason: 'Dependency declarations may refer to another host and a disabled provider can be selected again.',
}, () => {
  const service = release('service-provider')
  const provider = installed(service)
  provider.installation!.enabled = false
  provider.installation!.artifactSha256 = 'b'.repeat(64)
  const target = release('client-consumer', '5', [{ componentId: service.componentId, host: 'service', range: '>=1.0.0 <2.0.0-0', optional: true }])
  const baseline = (selected: ReleaseManifest[]) => isolateInstallations([
    { nodeId: 'client', role: 'client', components: [] },
    { nodeId: 'server', role: 'server', components: [provider] },
  ], [service], selected, new Set(), new Set(selected.map(item => `${item.componentId}@${item.version}`)), new Set(['client']))
  const [client, server] = baseline([target])
  assert.equal(client!.isolated, undefined)
  assert.match(server!.isolated![0]!.reason, /制品不一致/)
  assert.deepEqual(baseline([service, target])[0]!.isolated?.[0]?.blockedBy, { nodeId: 'server', componentId: service.componentId })
})

caseTest('measured catalog-missing client platforms remain guarded while unrelated plugins deploy', { category: 'unit', reason: 'Checks frozen planning and executor identity guards without claiming native platform execution.' }, () => {
  const old = { ...installed(release('client-cli', 'component-v1')), type: 'platform' as const }
  const next = release('new-business', '4')
  const baselines = isolateInstallations([{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'client', role: 'client', components: [old] }], [next], [next], new Set(), new Set(['new-business@1.0.0']), new Set(['client']))
  const plan = createDeploymentPlan({ baselines, releases: [next], nodeIds: ['client'], targets: [next], catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-10-03T00:00:00Z', prepareTimeoutMs: 1000 })
  const host = plan.hosts.find(value => value.nodeId === 'client')!
  assert.deepEqual(host.transactionComponentIds, ['new-business'])
  assert.deepEqual(host.isolated![0]!.installed!.installation, old.installation)
  assert.equal(host.components.some(item => item.release.componentId === old.id), false)
  verifyIsolatedMembers(host, [old])
  assert.throws(() => verifyIsolatedMembers(host, [{ ...old, installation: { ...old.installation!, digest: 'b'.repeat(64) } }]), /isolated installation changed/)
  const replacement = { ...release('client-cli', 'component-v1'), version: '2.0.0', sha256: 'b'.repeat(64), type: 'platform' as const }
  const replace = isolateInstallations([{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'client', role: 'client', components: [old] }], [replacement], [replacement], new Set(), new Set(['client-cli@2.0.0']), new Set(['client']))
  const replaced = createDeploymentPlan({ baselines: replace, releases: [replacement], nodeIds: ['client'], targets: [replacement], catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-10-03T00:00:00Z', prepareTimeoutMs: 1000 })
  assert.deepEqual(replaced.hosts.find(value => value.nodeId === 'client')!.components[0]!.baseline, old.installation)
})

caseTest('missing platform history never hides broken installation facts or missing dependencies', { category: 'unit', reason: 'Checks the actual catalog-loss exception boundary and corruption negatives.' }, () => {
  const old = { ...installed(release('client-cli', 'component-v1')), type: 'platform' as const }
  for (const value of [
    { ...old, dependencies: undefined }, { ...old, health: 'critical' as const },
    { ...old, installation: { ...old.installation!, version: '9.0.0' } },
  ]) assert.throws(() => isolateInstallations([{ nodeId: 'client', role: 'client', components: [value] }], [], []), /verified platform installation required/)
  assert.throws(() => isolateInstallations([{ nodeId: 'client', role: 'client', components: [old] }], [{ ...release('client-cli', 'component-v1'), sha256: 'b'.repeat(64) }], []), /verified platform installation required/)
})

caseTest('healthy retained client platform satisfies declared consumers while incompatible and damaged providers still block', { category: 'unit', reason: 'Checks isolation propagation and frozen dependency planning using actual measured installation identities.' }, () => {
  const old = { ...installed(release('client-cli', 'component-v1')), type: 'platform' as const }
  const plugin = release('consumer', '5', [{ componentId: old.id, range: '>=1.0.0 <2.0.0-0' }])
  const baseline = (provider: ComponentState, target = plugin) => isolateInstallations([
    { nodeId: 'server', role: 'server', components: [] }, { nodeId: 'client', role: 'client', components: [provider] },
  ], [target], [target], new Set(), new Set([`${target.componentId}@${target.version}`]), new Set(['client']))
  const request = { releases: [plugin], nodeIds: ['client'], targets: [plugin], catalogRevision: 'a'.repeat(64), createdBy: 'owner', createdAt: '2026-10-04T00:00:00Z', prepareTimeoutMs: 0 }
  const plan = createDeploymentPlan({ ...request, baselines: baseline(old) })
  const host = plan.hosts.find(item => item.nodeId === 'client')!
  assert.deepEqual(host.transactionComponentIds, ['consumer'])
  assert.equal(host.isolated![0]!.retainedProvider, true)
  assert.equal(host.components.some(item => item.release.componentId === old.id), false)
  const incompatible = { ...plugin, dependencies: [{ componentId: old.id, range: '>=2.0.0 <3.0.0-0' }] }
  assert.throws(() => createDeploymentPlan({ ...request, releases: [incompatible], targets: [incompatible], baselines: baseline(old, incompatible) }), /requires client-cli/)
  const skipped = createDeploymentPlan({ ...request, baselines: baseline({ ...old, installation: { ...old.installation!, artifactSha256: undefined } }) })
  assert.equal(skipped.hosts.some(item => item.nodeId === 'client'), false)
  const brokenDependency = { ...old, dependencies: [{ componentId: 'missing-library', range: '>=1.0.0 <2.0.0-0' }] }
  assert.throws(() => createDeploymentPlan({ ...request, baselines: baseline(brokenDependency) }), /invalid retained provider dependency/)
})

caseTest('missing client digests are isolated while malformed and mismatched identities still fail', { category: 'unit', reason: 'Checks the exact authorized skip boundary without host execution.' }, () => {
  const core = release('client-core', 'component-v1')
  const missing = { ...installed(core), type: 'platform' as const }
  delete missing.installation!.artifactSha256
  const baseline = (component: ComponentState, role: 'client' | 'server' = 'client') => isolateInstallations([
    { nodeId: role, role, components: [component] },
  ], [core], [core])
  assert.match(baseline(missing)[0]!.isolated![0]!.reason, /缺少可核验的安装制品摘要/)
  assert.throws(() => baseline(missing, 'server'), /verified platform installation required/)
  assert.throws(() => baseline({ ...missing, installation: { ...missing.installation!, artifactSha256: 'invalid' } }), /invalid/)
  assert.throws(() => baseline({ ...missing, installation: { ...missing.installation!, artifactSha256: 'b'.repeat(64) } }), /制品不一致/)
})

caseTest('local development plugins do not isolate client upgrades and reject only on explicit incompatibility', {
  category: 'unit',
  reason: 'Verifies Scheme B: local-source feature plugins are retained across official upgrades without isolating the device, while incompatible hostApi, dependencies, or explicit target collisions fail with the exact plugin name.',
}, () => {
  const core1 = { ...release('client-core', 'component-v1'), type: 'platform' as const, version: '1.0.0' }
  const core2 = { ...core1, version: '2.0.0', sha256: 'b'.repeat(64) }
  const installedCore1: ComponentState = { ...installed(core1), type: 'platform' }
  const compatLocal: ComponentState = {
    id: 'local-dev-helper',
    type: 'feature',
    version: '0.1.0',
    hostApi: '6',
    source: 'local:/tmp/dev/local-dev-helper',
    dependencies: [{ componentId: 'client-core', range: '>=1.0.0 <3.0.0-0' }],
    health: 'healthy',
    installation: { version: '0.1.0', digest: 'd'.repeat(64), enabled: true },
  }
  const baselines = isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: [] },
      { nodeId: 'client-1', role: 'client', components: [installedCore1, compatLocal] },
    ],
    [core1, core2],
    [core1, core2],
    new Set(),
    new Set([`${core2.componentId}@${core2.version}`]),
    new Set(['client-1']),
  )
  const clientBaseline = baselines.find(item => item.nodeId === 'client-1')!
  assert.equal(clientBaseline.isolated, undefined, 'local plugin must not trigger device isolation')
  assert.equal(clientBaseline.localPlugins?.length, 1)
  assert.equal(clientBaseline.localPlugins![0]!.componentId, 'local-dev-helper')

  const plan = createDeploymentPlan({
    catalogRevision: 'a'.repeat(64),
    releases: [core1, core2],
    baselines,
    nodeIds: ['client-1'],
    targets: [{ componentId: core2.componentId, version: core2.version }],
    scope: 'client',
    createdBy: 'owner',
    createdAt: '2026-12-11T00:00:00Z',
    prepareTimeoutMs: 30_000,
  })
  const host = plan.hosts.find(item => item.nodeId === 'client-1')!
  assert.ok(host, 'client with compatible local plugin must stay in deployment plan')
  assert.deepEqual(host.components.filter(item => item.change).map(item => [item.release.componentId, item.release.version]), [['client-core', '2.0.0']])

  const badHostApiLocal: ComponentState = { ...compatLocal, id: 'bad-host-api-plugin', hostApi: '99' }
  const badHostApiBaselines = isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: [] },
      { nodeId: 'client-1', role: 'client', components: [installedCore1, badHostApiLocal] },
    ],
    [core1, core2],
    [core1, core2],
    new Set(),
    new Set([`${core2.componentId}@${core2.version}`]),
    new Set(['client-1']),
  )
  assert.throws(() => createDeploymentPlan({
    catalogRevision: 'a'.repeat(64),
    releases: [core1, core2],
    baselines: badHostApiBaselines,
    nodeIds: ['client-1'],
    targets: [{ componentId: core2.componentId, version: core2.version }],
    scope: 'client',
    createdBy: 'owner',
    createdAt: '2026-12-11T00:00:00Z',
    prepareTimeoutMs: 30_000,
  }), /bad-host-api-plugin.*hostApi/)

  const badDepLocal: ComponentState = {
    ...compatLocal,
    id: 'bad-dep-plugin',
    dependencies: [{ componentId: 'client-core', range: '>=1.0.0 <2.0.0-0' }],
  }
  const badDepBaselines = isolateInstallations(
    [
      { nodeId: 'server', role: 'server', components: [] },
      { nodeId: 'client-1', role: 'client', components: [installedCore1, badDepLocal] },
    ],
    [core1, core2],
    [core1, core2],
    new Set(),
    new Set([`${core2.componentId}@${core2.version}`]),
    new Set(['client-1']),
  )
  assert.throws(() => createDeploymentPlan({
    catalogRevision: 'a'.repeat(64),
    releases: [core1, core2],
    baselines: badDepBaselines,
    nodeIds: ['client-1'],
    targets: [{ componentId: core2.componentId, version: core2.version }],
    scope: 'client',
    createdBy: 'owner',
    createdAt: '2026-12-11T00:00:00Z',
    prepareTimeoutMs: 30_000,
  }), /bad-dep-plugin.*client-core/)
})

caseTest('disabled catalog-missing client features stay isolated without blocking consumers upgraded to drop them', {
  category: 'unit',
  reason: 'Prevents retired and already-disabled historical client plugins absent from a target-only PROD catalog from poisoning upgraded consumers whose target releases no longer depend on them, while still blocking active unrecorded plugins, missing digests, and targets that still require the disabled provider.',
}, () => {
  const retiredOld = release('retired-adapter', '4')
  const disabledRetired: ComponentState = {
    ...installed(retiredOld),
    enabled: false,
    installation: { ...installed(retiredOld).installation!, enabled: false },
  }
  const consumerOld = release('agent-exec', '5', [{ componentId: 'retired-adapter', range: '>=1.0.0-0 <2.0.0-0' }])
  const consumerNext = { ...release('agent-exec', '5', []), version: '2.0.0', sha256: 'b'.repeat(64) }
  const consumerStillRequires = { ...consumerNext, dependencies: [{ componentId: 'retired-adapter', range: '>=1.0.0-0 <2.0.0-0' }] }

  const planFor = (provider: ComponentState, target: ReleaseManifest) => {
    const baselines = isolateInstallations(
      [
        { nodeId: 'server', role: 'server', components: [] },
        { nodeId: 'client-1', role: 'client', components: [provider, installed(consumerOld)] },
      ],
      [target],
      [target],
      new Set(),
      new Set([`${target.componentId}@${target.version}`]),
      new Set(['client-1']),
      { replaceClientTargetsWithoutHistory: true },
    )
    return createDeploymentPlan({
      catalogRevision: 'a'.repeat(64),
      releases: [target],
      baselines,
      nodeIds: ['client-1'],
      targets: [{ componentId: target.componentId, version: target.version }],
      scope: 'client',
      createdBy: 'owner',
      createdAt: '2026-12-29T00:00:00Z',
      prepareTimeoutMs: 30_000,
    })
  }

  const upgraded = planFor(disabledRetired, consumerNext)
  const host = upgraded.hosts.find(item => item.nodeId === 'client-1')!
  assert.deepEqual(host.components.filter(item => item.change).map(item => item.release.componentId), ['agent-exec'])
  assert.equal(host.isolated?.find(item => item.componentId === 'retired-adapter')?.retainedProvider, true)
  verifyIsolatedMembers(host, [disabledRetired])

  assert.throws(() => planFor(disabledRetired, consumerStillRequires), /agent-exec@2\.0\.0 requires retired-adapter/)

  const enabledUnrecorded: ComponentState = {
    ...disabledRetired,
    enabled: true,
    installation: { ...disabledRetired.installation!, enabled: true },
  }
  assert.throws(() => planFor(enabledUnrecorded, consumerNext), /组件已隔离.*retired-adapter/)

  const missingDigestDisabled: ComponentState = {
    ...disabledRetired,
    installation: { version: retiredOld.version, digest: disabledRetired.installation!.digest, enabled: false },
  }
  const skipped = planFor(missingDigestDisabled, consumerNext)
  assert.equal(skipped.hosts.some(item => item.nodeId === 'client-1'), false)
})
