// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { ComponentDependency } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { DeploymentBaseline } from '../../../../applications/deployment/contracts/deployment-plan.js'
import { analyzeDeploymentPlan } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { latestComponentReleases, releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { validateReleaseSet } from '../../../../../engineering/release/validation/release-set.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import declaredVersions from '../../../../../engineering/release/versions.json' with { type: 'json' }
import accountSource from '../../../../../business/foundation/account-access/manifest.json' with { type: 'json' }
const account = accountSource.client
import accountServerSource from '../../../../../business/foundation/account-access/manifest.json' with { type: 'json' }
const accountServer = accountServerSource.service
import groupsSource from '../../../../../business/foundation/team-groups/manifest.json' with { type: 'json' }
const groups = groupsSource.client
import groupsServerSource from '../../../../../business/foundation/team-groups/manifest.json' with { type: 'json' }
const groupsServer = groupsServerSource.service
import authSource from '../../../../../business/foundation/auth-management/manifest.json' with { type: 'json' }
const auth = authSource.client
import authServerSource from '../../../../../business/foundation/auth-management/manifest.json' with { type: 'json' }
const authServer = authServerSource.service
import dataSource from '../../../../../business/domain/data-access/manifest.json' with { type: 'json' }
const data = dataSource.client
import dataServerSource from '../../../../../business/domain/data-access/manifest.json' with { type: 'json' }
const dataServer = dataServerSource.service
import agentsSource from '../../../../../business/foundation/agent-management/manifest.json' with { type: 'json' }
const agents = agentsSource.client
import toolsSource from '../../../../../business/domain/agent-adapter-opencode/manifest.json' with { type: 'json' }
const tools = toolsSource.client
import configurationSource from '../../../../../business/domain/agent-adapter-codex/manifest.json' with { type: 'json' }
const configuration = configurationSource.client
import piSource from '../../../../../business/domain/agent-adapter-pi/manifest.json' with { type: 'json' }
const pi = piSource.client
import dshSource from '../../../../../business/domain/agent-adapter-dsh/manifest.json' with { type: 'json' }
const dsh = dshSource.client
import claudeCodeSource from '../../../../../business/domain/agent-adapter-claude-code/manifest.json' with { type: 'json' }
const claudeCode = claudeCodeSource.client
import agySource from '../../../../../business/domain/agent-adapter-agy/manifest.json' with { type: 'json' }
const agy = agySource.client
import hooksSource from '../../../../../business/foundation/hook-management/manifest.json' with { type: 'json' }
const hooks = hooksSource.client
import gitHooksSource from '../../../../../business/domain/hook-writer-git/manifest.json' with { type: 'json' }
const gitHooks = gitHooksSource.client
import runtimeSource from '../../../../../business/foundation/agent-execution/manifest.json' with { type: 'json' }
const runtime = runtimeSource.client
import chrysSource from '../../../../../business/domain/agent-adapter-icode/manifest.json' with { type: 'json' }
const chrys = chrysSource.client
const chrysCatalog = chrysSource.service

type Declaration = { id?: string; componentId?: string; hostApi: string; dependencies?: Array<{ componentId: string; range: string; host?: string }> }
function release(declaration: Declaration, version: string): ReleaseManifest {
  const componentId = declaration.id ?? declaration.componentId!
  return { componentId, version, hostApi: declaration.hostApi, dependencies: structuredClone(declaration.dependencies ?? []) as ComponentDependency[],
    source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-09-21T00:00:00Z', publisher: 'icode-teams-official',
    artifact: 'artifact.json', sha256: sha256(Buffer.from(`${componentId}@${version}:${JSON.stringify(declaration.dependencies)}`)) }
}
function revise(original: ReleaseManifest, version: string, ranges: Record<string, string> = {}): ReleaseManifest {
  const dependencies = original.dependencies!.map(dep => ({ ...dep, range: ranges[dep.componentId] ?? dep.range }))
  return { ...original, version, dependencies, source: { ref: version.includes('-') ? 'feature/owner-release' : 'main', commit: 'b'.repeat(40) },
    sha256: sha256(Buffer.from(JSON.stringify({ original: original.sha256, version, dependencies }))) }
}
const changed = (result: ReturnType<typeof analyzeDeploymentPlan>) => result.plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item => `${item.release.componentId}@${item.release.version}`)).sort()
function fixture() {
  const historicalAccount = { ...account, dependencies: account.dependencies.map(dependency => dependency.componentId === 'account-access-server'
    ? { ...dependency, range: '>=1.0.0-0 <3.0.0-0' } : dependency) }
  const historicalServer = { ...accountServer, hostApi: 'server-v2' }
  const historicalGroups = { ...groups, dependencies: groups.dependencies.map(dependency => dependency.componentId === 'account-access'
    ? { ...dependency, range: '>=1.0.0-0 <2.0.0-0' } : dependency.componentId === 'team-groups-server'
      ? { ...dependency, range: '>=1.2.2-0 <2.0.0-0' } : dependency) }
  const historicalGroupsServer = { ...groupsServer, dependencies: groupsServer.dependencies.map(dependency => dependency.componentId === 'account-access-server'
    ? { ...dependency, range: '>=1.0.0-0 <4.0.0-0' } : dependency) }
  const historicalDataServer = { ...dataServer, dependencies: dataServer.dependencies.map(dependency => dependency.componentId === 'team-groups-server'
    ? { ...dependency, range: '>=1.3.0-0 <2.0.0-0' } : dependency) }
  const installed = [release(historicalAccount, '1.0.0'), release(historicalServer, '1.0.0'), release(historicalGroups, '1.2.0'), release(historicalGroupsServer, '1.3.1'),
    release(auth, '1.0.0'), release(authServer, '1.0.0'), release(data, '1.0.0'), release(historicalDataServer, '0.3.0'),
    ...[agents, tools, configuration, pi, dsh, claudeCode, agy, runtime, chrys, chrysCatalog, hooks, gitHooks].map(manifest => release(manifest,
      'id' in manifest && manifest.id.startsWith('agent-adapter-') ? declaredVersions.components[manifest.id as keyof typeof declaredVersions.components]
        : 'id' in manifest && manifest.id === 'agent-execution' ? declaredVersions.components['agent-execution']
        : 'componentId' in manifest && manifest.componentId === 'chrys-release-catalog-server' ? declaredVersions.components['chrys-release-catalog-server'] : '1.0.0')),
    release({ componentId: 'client-core', hostApi: 'component-v1' }, declaredVersions.components['client-core']),
    release({ componentId: 'client-cli', hostApi: 'component-v1' }, declaredVersions.components['client-cli'])]
  const baselines: DeploymentBaseline[] = (['server', 'client'] as const).map(role => ({ nodeId: role, role,
    components: installed.filter(item => (releaseHost(item.hostApi) === 'service') === (role === 'server')).map(release => ({ release,
      installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } })) }))
  const byId = Object.fromEntries(installed.map(item => [item.componentId, item]))
  const input = { catalogRevision: 'a'.repeat(64), createdBy: 'test', createdAt: '2026-09-21T00:00:00Z', prepareTimeoutMs: 60_000,
    releases: installed, baselines, nodeIds: ['client'], targets: [byId['account-access']] }
  const plan = (releases: ReleaseManifest[], targets: ReleaseManifest[], baseline = baselines) => {
    validateReleaseSet(latestComponentReleases(releases, compareReleaseVersions))
    return analyzeDeploymentPlan({ ...input, releases, targets, baselines: baseline })
  }
  return { installed, byId, baselines, plan }
}

caseTest('owner ranges A D: compatible account minor upgrade retains actual installed consumers despite newer releases and refs', {
  category: 'unit', reason: 'Real owner manifests and the pure deployment graph distinguish declared compatibility from available consumer versions.',
}, () => {
  const f = fixture(), nextAccount = revise(f.byId['account-access'], '1.1.0-test.1')
  const before = f.plan([...f.installed, nextAccount], [nextAccount])
  assert.deepEqual(changed(before), ['account-access@1.1.0-test.1'])
  const newer = ['team-groups', 'auth-management', 'data-access', 'agent-management'].map(id => revise(f.byId[id], '1.1.0-test.1'))
  const after = f.plan([...f.installed, nextAccount, ...newer], [nextAccount])
  assert.deepEqual(after.plan.hosts, before.plan.hosts)
  assert.deepEqual(after.compatibilityWarnings, [])
  for (const id of newer.map(item => item.componentId)) assert.equal(after.plan.hosts.find(host => host.nodeId === 'client')!.components.find(item => item.release.componentId === id)!.release.version, id === 'team-groups' ? '1.2.0' : '1.0.0')
})

caseTest('owner ranges A D: account major upgrade within authored ranges does not move consumers', {
  category: 'unit', reason: 'Explicit hypothetical owner declarations test semver range authority; main consumers currently cap account below 2.',
}, () => {
  const f = fixture()
  const wide = f.installed.map(item => item.dependencies!.some(dep => dep.componentId === 'account-access')
    ? revise(item, item.version, { 'account-access': '>=1.0.0-0 <3.0.0-0' }) : item)
  const baselines = f.baselines.map(host => ({ ...host, components: host.components.map(item => {
    const release = wide.find(candidate => candidate.componentId === item.release.componentId)!
    return { release, installation: { ...item.installation, digest: release.sha256, artifactSha256: release.sha256 } }
  }) }))
  const major = revise(f.byId['account-access'], '2.0.0')
  const newerConsumers = wide.filter(item => item.dependencies!.some(dep => dep.componentId === 'account-access')).map(item => revise(item, '1.1.0'))
  const result = f.plan([...wide, major, ...newerConsumers], [major], baselines)
  assert.deepEqual(changed(result), ['account-access@2.0.0'])
  assert.deepEqual(result.compatibilityWarnings, [])
})

caseTest('explicit dependency set B upgrades account, server and reverse consumers through real edges only', {
  category: 'unit', reason: 'Real owner dependencies require an explicitly compatible Chrys consumer; unrelated Agent configuration and runtime releases remain installed.',
}, () => {
  const f = fixture()
  const account2 = revise(f.byId['account-access'], '2.0.0', { 'account-access-server': '>=2.0.0-0 <3.0.0-0' })
  const server2 = revise(f.byId['account-access-server'], '2.0.0')
  const groups2 = revise(f.byId['team-groups'], '2.0.0', { 'account-access': '>=2.0.0-0 <3.0.0-0', 'team-groups-server': '>=2.0.0-0 <3.0.0-0' })
  const groupsServer2 = revise(f.byId['team-groups-server'], '2.0.0')
  const data2 = revise(f.byId['data-access'], '2.0.0', { 'account-access': '>=2.0.0-0 <3.0.0-0' })
  const dataServer2 = revise(f.byId['data-access-server'], '0.4.0', { 'team-groups-server': '>=2.0.0-0 <3.0.0-0' })
  const [chrysMajor, chrysMinor] = f.byId['agent-adapter-icode'].version.split('.').map(Number)
  const chrysNext = revise(f.byId['agent-adapter-icode'], `${chrysMajor}.${chrysMinor! + 1}.0`, { 'account-access': '>=2.0.0-0 <3.0.0-0' })
  const authWide = revise(f.byId['auth-management'], '1.0.0', { 'account-access': '>=1.0.0-0 <3.0.0-0' })
  const runtimeWide = revise(f.byId['agent-execution'], f.byId['agent-execution'].version, { 'account-access': '>=1.0.0-0 <3.0.0-0' })
  const wideAdapters = new Map(['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-claude-code', 'agent-adapter-agy']
    .filter(id => f.byId[id].dependencies?.some(dep => dep.componentId === 'account-access'))
    .map(id => [id, revise(f.byId[id], f.byId[id].version, { 'account-access': '>=1.0.0-0 <3.0.0-0' })]))
  const installed = f.installed.map(item =>
    item.componentId === authWide.componentId ? authWide
    : item.componentId === runtimeWide.componentId ? runtimeWide
    : wideAdapters.get(item.componentId) ?? item,
  )
  const baselines = f.baselines.map(host => ({ ...host, components: host.components.map(item => { const authored = installed.find(release => release.componentId === item.release.componentId)!; return { release: authored, installation: { ...item.installation, digest: authored.sha256, artifactSha256: authored.sha256 } } }) }))
  const releases = [...installed, account2, server2, groups2, groupsServer2, data2, dataServer2, chrysNext,
    ...['agent-management', 'agent-adapter-opencode', 'agent-adapter-codex', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy', 'agent-execution', 'auth-management'].map(id => revise(installed.find(item => item.componentId === id)!, '1.1.0'))]
  assert.throws(() => f.plan(releases, [account2], baselines), /account-access@2\.0\.0 requires account-access-server/)
  assert.throws(() => f.plan(releases, [account2, server2, groups2, groupsServer2, data2, dataServer2], baselines), new RegExp(`agent-adapter-icode@${declaredVersions.components['agent-adapter-icode'].replaceAll('.', '\\.')} requires account-access`))
  const result = f.plan(releases, [account2, server2, groups2, groupsServer2, data2, dataServer2, chrysNext], baselines)
  assert.deepEqual(result.compatibilityWarnings, [])
  assert.deepEqual(changed(result), ['account-access-server@2.0.0', 'account-access@2.0.0', `agent-adapter-icode@${chrysNext.version}`, 'data-access-server@0.4.0', 'data-access@2.0.0', 'team-groups-server@2.0.0', 'team-groups@2.0.0'])
  for (const id of ['auth-management', 'agent-management', 'agent-adapter-opencode', 'agent-adapter-codex', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy', 'agent-execution']) {
    const selected = result.plan.hosts.find(host => host.nodeId === 'client')!.components.find(item => item.release.componentId === id)!
    assert.equal(selected.change, false)
    assert.equal(selected.release.version, installed.find(item => item.componentId === id)!.version)
  }
})

function candidates() {
  const f = fixture()
  const ids = ['account-access', 'account-access-server', 'data-access', 'data-access-server', 'team-groups-server']
  const installed = f.installed.filter(item => ids.includes(item.componentId))
  const baselines = f.baselines.map(host => ({ ...host, components: host.components.filter(item => ids.includes(item.release.componentId)) }))
  const account2 = revise(f.byId['account-access'], '2.0.0'), account3 = revise(f.byId['account-access'], '3.0.0')
  const data2 = revise(f.byId['data-access'], '2.0.0', { 'account-access': '>=2.0.0-0 <3.0.0-0' })
  const data3 = revise(f.byId['data-access'], '3.0.0', { 'account-access': '>=3.0.0-0 <4.0.0-0' })
  return { ...f, installed, baselines, account2, account3, data2, data3 }
}

caseTest('explicit selection C requires compatible data2 and ignores newer incompatible data3', {
  category: 'unit', reason: 'Paired globally-valid catalogs prove exact owner selection without substituting the newest consumer.',
}, () => {
  const f = candidates()
  assert.throws(() => f.plan([...f.installed, f.account2, f.data2], [f.account2], f.baselines), /data-access@1\.0\.0 requires account-access/)
  const before = f.plan([...f.installed, f.account2, f.data2], [f.account2, f.data2], f.baselines)
  assert.deepEqual(changed(before), ['account-access@2.0.0', 'data-access@2.0.0'])
  const newer = [...f.installed, f.account2, f.data2, f.account3, f.data3]
  assert.throws(() => f.plan(newer, [f.account2], f.baselines), /data-access@1\.0\.0 requires account-access/)
  const explicit = f.plan(newer, [f.account2, f.data2], f.baselines)
  assert.deepEqual(changed(explicit), ['account-access@2.0.0', 'data-access@2.0.0'])
  assert.equal(explicit.plan.hosts.find(host => host.nodeId === 'client')!.components.find(item => item.release.componentId === 'account-access')!.release.version, '2.0.0')
})

caseTest('necessary conflicts C: no compatible upgrade and incompatible explicit consumers remain visible failures', {
  category: 'unit', reason: 'Contrast the latest-only limitation with genuine lack of candidates and unsatisfiable pinned consumers; explicit account2 is never replaced.',
}, () => {
  const f = candidates()
  assert.throws(() => f.plan([...f.installed, f.account2, f.account3, f.data3], [f.account2], f.baselines), /data-access@1.0.0 requires account-access@.*selected 2.0.0/)
  const auth2 = revise(f.byId['auth-management'], '2.0.0', { 'account-access': '>=2.0.0-0 <3.0.0-0' })
  const auth3 = revise(f.byId['auth-management'], '3.0.0', { 'account-access': '>=3.0.0-0 <4.0.0-0' })
  const releases = [...f.installed, f.account2, f.account3, f.data2, f.data3, f.byId['auth-management-server'], auth2, auth3]
  assert.throws(() => f.plan(releases, [f.account2, f.data2, auth3], f.baselines), /auth-management@3.0.0 requires account-access@.*selected 2.0.0/)
})

caseTest('isolation C D: installed compatible data2 is retained even when latest data3 requires account3', {
  category: 'unit', reason: 'Actual installed declaration satisfaction takes precedence over newer candidate availability.',
}, () => {
  const f = candidates()
  const installedAccount2 = revise(f.account2, '2.0.0')
  const accountPatch = revise(f.account2, '2.1.0')
  const baselines = f.baselines.map(host => ({ ...host, components: host.components.map(item => {
    const release = item.release.componentId === 'account-access' ? installedAccount2 : item.release.componentId === 'data-access' ? f.data2 : item.release
    return { release, installation: { ...item.installation, version: release.version, digest: release.sha256, artifactSha256: release.sha256 } }
  }) }))
  const releases = [...f.installed, installedAccount2, accountPatch, f.account3, f.data2, f.data3]
  const result = f.plan(releases, [accountPatch], baselines)
  assert.deepEqual(changed(result), ['account-access@2.1.0'])
  assert.deepEqual(result.compatibilityWarnings, [])
  assert.equal(result.plan.hosts.find(host => host.nodeId === 'client')!.components.find(item => item.release.componentId === 'data-access')!.release.version, '2.0.0')
})

caseTest('explicit selection C freezes a simultaneous Service change with a compatible nonlatest consumer', {
  category: 'unit', reason: 'The compatible owner-selected consumer remains in the frozen Service and client plan.',
}, () => {
  const f = candidates()
  const account2 = revise(f.account2, '2.0.0', { 'account-access-server': '>=2.0.0-0 <3.0.0-0' })
  const server2 = revise(f.byId['account-access-server'], '2.0.0')
  const result = f.plan([...f.installed, account2, server2, f.account3, f.data2, f.data3], [account2, server2, f.data2], f.baselines)
  assert.deepEqual(changed(result), ['account-access-server@2.0.0', 'account-access@2.0.0', 'data-access@2.0.0'])
  assert.deepEqual(result.plan.hosts.map(host => host.nodeId), ['client', 'server'])
  assert.deepEqual(result.compatibilityWarnings, [])
})

caseTest('isolation V08: excluding withdrawn newer releases cannot implicitly downgrade an unpinned consumer', {
  category: 'unit', reason: 'The planner receives eligible releases separately from installed history; withdrawal does not rewrite installed facts.',
}, () => {
  const f = candidates()
  const baselines = f.baselines.map(host => ({ ...host, components: host.components.map(item => {
    const release = item.release.componentId === 'account-access' ? f.account3 : item.release.componentId === 'data-access' ? f.data3 : item.release
    return { release, installation: { ...item.installation, version: release.version, digest: release.sha256, artifactSha256: release.sha256 } }
  }) }))
  const eligible = [...f.installed, f.account2, f.data2]
  assert.throws(() => f.plan(eligible, [f.account2], baselines), /data-access@3.0.0 requires account-access@.*selected 2.0.0/)
  const explicitRollback = f.plan(eligible, [f.account2, f.data2], baselines)
  assert.deepEqual(changed(explicitRollback), ['account-access@2.0.0', 'data-access@2.0.0'])
  const consumer = explicitRollback.plan.hosts.find(host => host.nodeId === 'client')!.components.find(item => item.release.componentId === 'data-access')!
  assert.equal(consumer.baseline!.version, '3.0.0')
  assert.equal(consumer.release.version, '2.0.0')
  assert.deepEqual(explicitRollback.compatibilityWarnings, [])
})

caseTest('current policy G06: disabled required providers reject while disabled and absent consumers are not enabled or installed', {
  category: 'unit', reason: 'Characterizes enabled installation facts without defining a new auto-enable, uninstall or consumer installation policy.',
}, () => {
  const f = candidates()
  const disabledProvider = f.baselines.map(host => ({ ...host, components: host.components.map(item => item.release.componentId === 'account-access-server'
    ? { ...item, installation: { ...item.installation, enabled: false } } : item) }))
  assert.throws(() => f.plan([...f.installed, f.account2, f.data2], [f.account2], disabledProvider), /required provider is disabled: account-access-server/)
  const disabledConsumer = f.baselines.map(host => ({ ...host, components: host.components.map(item => item.release.componentId === 'data-access'
    ? { ...item, installation: { ...item.installation, enabled: false } } : item) }))
  const disabled = f.plan([...f.installed, f.account2, f.data2], [f.account2], disabledConsumer)
  assert.deepEqual(changed(disabled), ['account-access@2.0.0'])
  const retained = disabled.plan.hosts.find(host => host.nodeId === 'client')!.components.find(item => item.release.componentId === 'data-access')!
  assert.equal(retained.enabled, false)
  assert.equal(retained.release.version, '1.0.0')
  const absent = disabledConsumer.map(host => ({ ...host, components: host.components.filter(item => item.release.componentId !== 'data-access') }))
  const missing = f.plan([...f.installed, f.account2, f.data2], [f.account2], absent)
  assert.deepEqual(changed(missing), ['account-access@2.0.0'])
  assert.equal(missing.plan.hosts.some(host => host.components.some(item => item.release.componentId === 'data-access')), false)
})
