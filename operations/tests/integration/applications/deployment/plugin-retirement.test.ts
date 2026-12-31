// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { businessPluginDisable, retireBusinessPlugins } from '../../../../applications/deployment/install/business/remote.js'
import type { BusinessDeploymentSpec } from '../../../../applications/deployment/install/business/spec.js'
import { ServerBundleHost } from '../../../../../framework/service/business-host/src/host/host.js'
import { createServerInstallationServices } from '../../../../applications/deployment/service/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { observedTestContext } from '../../../../../engineering/testing/observed-operation-flow.js'

import { readFileSync } from 'node:fs'
import { dump } from 'js-yaml'
import { parseBusinessYaml } from '../../../../applications/deployment/install/business/yaml-config.js'
import { compileBusinessYaml } from '../../../../applications/deployment/install/business/deploy.js'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { fixtureRelease as release, fixtureMainCandidate } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { checkedMainCandidate, mainCandidateId } from '../../../../../engineering/release/src/main-candidate.js'
import { checkedPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'
import { checkedDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { pluginRetirementTargets, pluginRetirementReplacements, assertRetiredInstallation } from '../../../../applications/deployment/src/plugin-retirement.js'
import { applyPluginRetirement } from '../../../../../framework/client/integrations/control/src/plugin-retirement.js'
import { createDeploymentController } from '../../../../applications/deployment/src/delivery/deployment-controller.js'
import { createMainRolloutBatch } from '../../../../applications/deployment/src/main-rollout-batch.js'
import { mainEnvironmentTargets, assertMainEnvironmentInstallations } from '../../../../applications/deployment/src/main-targets.js'
import { mainClientTargets } from '../../../../applications/deployment/src/main-client-upgrade.js'
import type { MainRollout } from '../../../../applications/deployment/src/main-admission.js'
import { rolloutMainClientComponents } from '../../../../applications/deployment/src/main-client-rollout.js'
import { isCanonicalBase64, ServiceDeploymentExecutor } from '../../../../applications/deployment/service/src/deployment-executor.js'
import { analyzeDeploymentPlan, hostPreparationId, deploymentPlanId, hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import type { FrozenDeploymentPlan, FrozenHostPlan } from '../../../../applications/deployment/contracts/deployment-plan.js'
import type { StoredDeploymentPreview, StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { ComponentDependency } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pluginInstallSelection } from '../../../../applications/deployment/src/runtime/plugin-selection.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

caseTest('plugin selection expands independent runtime identities and dependency closure while environment disabled remains authoritative', { category: 'unit', reason: 'Exercise the production source projection and existing dependency planner on one eligible catalog.' }, async () => {
  const policy = { disabled: [], config: {} }
  const client: ReleaseManifest = { ...release('agent-management', '1.2.0', [], { hostApi: '5' }), businessScope: { id: 'agent-management', role: 'client', owner: 'teams' } }
  const service: ReleaseManifest = { ...release('chrys-release-catalog-server', '3.1.0'), businessScope: { id: 'agent-management', role: 'server', owner: 'teams' } }
  const selected = await pluginInstallSelection(['agent-management'], [client, service], policy)
  assert.deepEqual(selected.targets, [{ componentId: client.componentId, version: client.version }, { componentId: service.componentId, version: service.version }])
  const optional = release('data-access', '0.1.0', [], { hostApi: '5' }), provider = release('data-access-server', '2.0.0')
  assert.equal((await pluginInstallSelection(['data-access'], [optional, provider], policy)).targets.length, 2)
  await assert.rejects(pluginInstallSelection(['data-access'], [optional, provider], { ...policy, disabled: ['data-access'] }), /disabled by environment/)
  const dependent = { ...client, dependencies: [{ componentId: optional.componentId, range: '>=0.1.0 <1.0.0-0' }] }
  await assert.rejects(pluginInstallSelection(['agent-management'], [dependent, service, optional], { ...policy, disabled: ['data-access'] }), /disabled by environment/)
  await assert.rejects(pluginInstallSelection(['unknown-plugin'], [client, service], policy), /unknown plugin/)
  const linked = { ...optional, dependencies: [{ componentId: provider.componentId, host: 'service' as const, range: '>=1.0.0 <3.0.0-0' }] }
  await assert.rejects(pluginInstallSelection(['data-access'], [linked, provider], policy, { clientOnly: true, services: [] }), /authorized environment administrator/)
  const previous = { ...provider, version: '1.0.0' }
  const clientOnly = await pluginInstallSelection(['data-access'], [linked, previous, provider], policy, { clientOnly: true, services: [component(previous)] })
  assert.equal(clientOnly.targets.find(item => item.componentId === provider.componentId)!.version, previous.version)
  assert.deepEqual(clientOnly.enableTargets, [optional.componentId])
  const serviceOnly = await pluginInstallSelection(['data-access'], [linked, provider], policy, { clientOnly: false, serverOnly: true, services: [] })
  assert.deepEqual(serviceOnly.targets, [{ componentId: provider.componentId, version: provider.version }])
  assert.deepEqual(serviceOnly.enableTargets, [provider.componentId])
  const clientRoot = release('hook-management', '0.1.0', [{ componentId: provider.componentId, host: 'service', range: '>=1.0.0 <3.0.0-0' }], { hostApi: '5' })
  assert.deepEqual(await pluginInstallSelection(['hook-management'], [clientRoot, optional, provider], policy, { clientOnly: false, serverOnly: true, services: [] }), { targets: [{ componentId: provider.componentId, version: provider.version }] })
  assert.deepEqual(await pluginInstallSelection(['hook-management'], [{ ...clientRoot, dependencies: [] }], policy, { clientOnly: false, serverOnly: true, services: [] }), { targets: [] })
})

caseTest('environment configuration apply automatically starts Control disable and repeated apply preserves disabled state and data', { category: 'harness', reason: 'Exercise the configuration consumer through a CLI child, including preview without mutation, automatic start, offline observation, and measured completion. The real Control/native lifecycle is covered below.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'environment-disable-apply-')), id = 'a'.repeat(64), file = join(root, 'state.json')
  const active = (id: string) => ({ id, installation: { enabled: true } })
  const state = { calls: [] as string[][], started: false, waits: 0, retained: { project: 'keep' },
    clients: [{ id: 'offline', components: [active('data-access')] }, { id: 'unrelated', components: [active('tool-management')] }, { id: 'revoked', lifecycle: 'revoked', components: [active('data-access')] }],
    components: [active('data-access-server')] }
  const spec = retirementSpecification()
  spec.plugins = []
  spec.deployment = { strategy: 'latest', components: [], disabled: ['data-access-server'], settings: {}, disabledPlugins: ['data-access'] }
  const input = { staging: root, spec }
  try {
    await writeFile(file, JSON.stringify(state))
    await writeFile(join(root, 'control-cli.js'), `const fs=require('node:fs'), file=${JSON.stringify(file)}, id=${JSON.stringify(id)}, args=process.argv.slice(2), state=JSON.parse(fs.readFileSync(file,'utf8'));
state.calls.push(args); let result;
if(args[0]==='clients') result=state.clients;
else if(args[1]==='preview') result={id,plan:{hosts:[]}};
else if(args[1]==='start') {state.started=true;result={id};}
else if(args[1]==='wait') {
  if(!state.started) throw new Error('disable was not started by apply');
  if(++state.waits===1) {result={timeout:true,deploymentId:id};process.exitCode=4;}
  else {state.components=[];result={requestId:id,hosts:[{phase:'completed'}]};}
} else throw new Error('unexpected Control operation');
fs.writeFileSync(file,JSON.stringify(state));console.log(JSON.stringify(result));`)
    const overview = { deploymentCapabilities: { environmentPlugins: true }, components: state.components }
    const preview = await businessPluginDisable(input, overview, false)
    assert.equal(preview.disablePreviewId, id)
    const planned = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(planned.started, false, 'plan alone cannot authorize mutation')
    assert.equal(planned.clients[0].components[0].installation.enabled, true)
    assert.deepEqual(await businessPluginDisable(input, overview, true), { disableDeploymentId: id, disabled: 'verified', data: 'retained' })
    const applied = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(applied.clients[0].components[0].installation.enabled, true, 'server configuration does not mutate an offline client')
    assert.equal(applied.clients[1].components[0].installation.enabled, true, 'unrelated optional installation is retained')
    assert.deepEqual(applied.retained, state.retained)
    const previews = applied.calls.filter((args: string[]) => args[1] === 'preview')
    assert.ok(previews.every((args: string[]) => !args.includes('--clients') && args[args.indexOf('--scope') + 1] === 'server'))
    assert.equal(applied.calls.some((args: string[]) => args[0] === 'clients'), false)
    assert.deepEqual(applied.calls.filter((args: string[]) => args[0] === 'deployments').map((args: string[]) => args[1]), ['preview', 'preview', 'start', 'wait', 'wait'])
    assert.ok(applied.calls.filter((args: string[]) => ['start', 'wait'].includes(args[1])).every((args: string[]) => args[args.indexOf('--id') + 1] === id))
    assert.deepEqual(await businessPluginDisable(input, { ...overview, components: [] }, true), {})
    assert.equal(JSON.parse(await readFile(file, 'utf8')).calls.filter((args: string[]) => args[1] === 'start').length, 1, 'repeated apply does not reactivate or restart disabled plugins')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('environment configuration apply reuses its frozen disable preview and rejects incomplete or failed Control execution', { category: 'harness', reason: 'Configuration application must start its own operation and cannot report offline deferral, failure, or a different receipt as success.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'environment-disable-errors-')), id = 'b'.repeat(64), calls = join(root, 'calls.json')
  const spec = retirementSpecification()
  spec.deployment = { strategy: 'latest', components: [], disabled: [], settings: {}, disabledPlugins: ['data-access'], disablePlanId: id }
  const input = { staging: root, spec }, overview = { deploymentCapabilities: { environmentPlugins: true }, components: [] }
  try {
    for (const item of [
      { result: { requestId: id, hosts: [{ phase: 'preparing' }] }, code: 0, error: /did not prove completion/ },
      { result: { outcome: 'deferred-offline', deploymentId: id }, code: 0, error: /did not prove completion/ },
      { result: { requestId: 'c'.repeat(64), hosts: [{ phase: 'completed' }] }, code: 0, error: /did not prove completion/ },
      { result: { error: 'host refused disable' }, code: 1, error: /host refused disable/ },
    ]) {
      await writeFile(calls, '[]')
      await writeFile(join(root, 'control-cli.js'), `const fs=require('node:fs'),file=${JSON.stringify(calls)},args=process.argv.slice(2),calls=JSON.parse(fs.readFileSync(file,'utf8'));calls.push(args);fs.writeFileSync(file,JSON.stringify(calls));
if(args[1]==='start') console.log(JSON.stringify({id:${JSON.stringify(id)}}));
else {console.log(${JSON.stringify(JSON.stringify(item.result))});process.exitCode=${item.code};}`)
      await assert.rejects(businessPluginDisable(input, overview, true), item.error)
      const actual = JSON.parse(await readFile(calls, 'utf8'))
      assert.deepEqual(actual.map((args: string[]) => args.slice(0, 2)), [['deployments', 'start'], ['deployments', 'wait']])
      assert.ok(actual.every((args: string[]) => args[args.indexOf('--id') + 1] === id))
    }
    await writeFile(calls, '[]')
    await assert.rejects(businessPluginDisable(input, { components: [] }, true), /Control must support/)
    assert.deepEqual(JSON.parse(await readFile(calls, 'utf8')), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('environment disable uses authorized existing host lifecycle, retains offline clients pending and unban does not reactivate them', { category: 'harness', reason: 'Trace real Control preview/start, durable instruction selection, native lifecycle adapter, service acknowledgement and measured completion without a candidate-bound retirement.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'environment-disable-')), telemetry = setupTelemetry({ serviceName: 'environment-disable' })
  const client = release('data-access', '0.1.0', [{ componentId: 'data-access-server', host: 'service', range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' }), service = release('data-access-server', '1.0.0')
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' })
  const nodes = [{ id: 'offline', hostname: 'offline', userId: 'owner', credentialHash: 'fixture', platform: 'linux' as const, health: 'offline' as const,
    lastSeenAt: new Date(0).toISOString(), pluginRetirement: true, environmentPluginPolicy: true, concurrentDeploymentPlans: true, components: [component(core), component(client)] }]
  let services = [component(service)], policy = { disabled: ['data-access'], config: {} }, mutations = 0
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({ environmentPlugins: () => policy, state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: work => work(), allowAutoConfirmCore: false,
    catalog: async () => ({ revision: 'f'.repeat(64), releases: [client, core, service], baselineReleases: [client, core, service] }), serverComponents: async () => services,
    artifact: async () => { throw Error('disable must not download or replace bytes') }, toolArtifact: async () => { throw Error('unexpected tool') }, artifactUrl: () => 'https://example/artifact',
    business: { disable: async id => { mutations++; services = services.filter(item => item.id !== id) } }, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    await assert.rejects(controller.preview({ nodeIds: ['offline'], targets: [client], scope: 'client' }, 'admin'), /disabled by environment/)
    nodes[0].environmentPluginPolicy = false
    await assert.rejects(controller.preview({ nodeIds: ['offline'], targets: [], scope: 'all', pluginIds: ['data-access'], pluginAction: 'disable' }, 'admin'), /lifecycle support/)
    nodes[0].environmentPluginPolicy = true
    const preview = await controller.preview({ nodeIds: ['offline'], targets: [], scope: 'all', pluginIds: ['data-access'], pluginAction: 'disable' }, 'admin')
    assert.equal(preview.retirementTargets!.length, 2)
    assert.equal(mutations, 0)
    assert.deepEqual(await controller.retirementInstructions('offline'), [])
    await controller.start(preview.id, 'admin')
    await controller.wake()
    const execution = current.deployments.find(item => item.requestId === preview.id)!
    assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.phase, 'preparing', JSON.stringify(execution.hosts))
    assert.equal(execution.hosts.find(item => item.nodeId === 'offline')!.phase, 'preparing')
    assert.equal(mutations, 0)
    assert.equal(services[0].installation!.enabled, true)
    const [instruction] = await controller.retirementInstructions('offline')
    assert.equal(instruction.catalogRevision, 'f'.repeat(64))
    const before = structuredClone(nodes[0].components[1].installation)
    await applyPluginRetirement(instruction, { components: () => nodes[0].components, owns: () => false, observe: telemetry.observe,
      disable: async id => { nodes[0].components.find(item => item.id === id)!.installation!.enabled = false } })
    await controller.recordRetirementReports('offline', [{ requestId: preview.id, catalogRevision: instruction.catalogRevision }])
    await controller.instructions('offline', services)
    await controller.wake()
    assert.equal(mutations, 1)
    assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.phase, 'completed')
    assert.equal(execution.hosts.find(item => item.nodeId === 'offline')!.phase, 'completed')
    assert.deepEqual(nodes[0].components[1].installation, { ...before, enabled: false })
    policy = { ...policy, disabled: [] }
    await controller.wake()
    assert.equal(nodes[0].components[1].installation!.enabled, false)
    assert.deepEqual(services, [])
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('nondefault client selection reuses a ready shared provider and policy changes reject both unstarted and already authorized plans', { category: 'harness', reason: 'Exercise real Control plugin preview, retained provider selection, start authorization and existing withdrawal fences.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'environment-install-')), telemetry = setupTelemetry({ serviceName: 'environment-install' })
  const provider = release('data-access-server', '1.0.0'), newer = release('data-access-server', '2.0.0')
  const client = release('data-access', '0.1.0', [{ componentId: provider.componentId, range: '>=1.0.0 <3.0.0-0', host: 'service' }], { hostApi: '5' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' })
  let policy = { disabled: [] as string[], config: {} }
  const services = [component(provider)], nodes = [{ id: 'device', hostname: 'device', userId: 'owner', credentialHash: 'fixture', platform: 'linux' as const,
    health: 'healthy' as const, lastSeenAt: new Date().toISOString(), components: [component(core)] }]
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({ environmentPlugins: () => policy, state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    catalog: async () => ({ revision: 'f'.repeat(64), releases: [client, core, provider, newer], baselineReleases: [client, core, provider, newer] }), serverComponents: async () => services,
    artifact: async () => { throw Error('preview must not download artifacts') }, toolArtifact: async () => { throw Error('unexpected tool') }, artifactUrl: () => 'https://example/artifact',
    business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  const selection = { nodeIds: ['device'], targets: [], scope: 'client' as const, pluginIds: ['data-access'], pluginAction: 'install' as const }
  try {
    const preview = await controller.preview(selection, 'admin')
    assert.equal(Boolean(preview.blockingReasons?.length), false)
    assert.equal(preview.plan!.hosts.find(host => host.role === 'server')!.components.some(item => item.change), false)
    assert.equal(preview.plan!.hosts.find(host => host.role === 'client')!.components.find(item => item.release.componentId === client.componentId)!.enabled, true)
    policy = { ...policy, disabled: ['data-access'] }
    await assert.rejects(controller.start(preview.id, 'admin'), /disabled by environment/)
    assert.equal(current.deployments.length, 0)
    policy = { ...policy, disabled: [] }
    await controller.start(preview.id, 'admin')
    policy = { ...policy, disabled: ['data-access'] }
    await controller.refreshEligibility()
    assert.ok(current.deployments[0].withdrawnAt)
    assert.equal((await controller.instructions('device', services)).instructions.some(item => item.action === 'prepare' || item.action === 'execute'), false)
    policy = { ...policy, disabled: [] }
    services[0].installation!.enabled = false
    await assert.rejects(controller.preview(selection, 'admin'), /authorized environment administrator/)
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

function retirementSpecification(): BusinessDeploymentSpec {
  return { schema: 1, instance: 'retirement-test', environment: 'test', target: 'root@test-host', release: '1.0.0',
    stackEnvFile: '/private/test.env', registryConfigFile: '/private/registry.json', database: { connectionFile: '/private/database', name: 'teams_test' },
    secrets: [], ingress: { site: 'retirement-test', hostname: 'test.example.com', port: 52480, certificate: '/certs/test/fullchain.pem', certificateKey: '/certs/test/privkey.pem' },
    controlCli: { prefix: '/private/control-cli', version: '1.0.0' }, plugins: [] }
}

const declaration = (id: string, host: 'core' | 'service' = 'core') => ({ componentId: id, host, action: 'disable' as const, reason: 'Product retirement; retain data.' })
const installation = (r: ReleaseManifest, enabled = true) => ({ version: r.version, digest: r.sha256, artifactSha256: r.sha256, enabled })
const component = (r: ReleaseManifest, enabled = true): ComponentState => ({ id: r.componentId, type: r.type!, version: r.version, health: 'healthy', dependencies: r.dependencies, installation: installation(r, enabled) })
function candidate(releases: ReleaseManifest[], retirements = [declaration('retired-plugin')]) {
  const { id: _id, ...body } = fixtureMainCandidate(releases)
  const content = { ...body, retirements }
  return checkedMainCandidate({ ...content, id: mainCandidateId(content) })
}

caseTest('candidate retirement is explicit, immutable and limited to optional plugins', { category: 'unit', reason: 'Validates release identity and lifecycle declarations without publishing or installing artifacts.' }, () => {
  const authored = JSON.parse(readFileSync(new URL('../../../../../engineering/release/plugin-retirements.json', import.meta.url), 'utf8'))
  const versions = JSON.parse(readFileSync(new URL('../../../../../engineering/release/versions.json', import.meta.url), 'utf8'))
  checkedPluginRetirements(authored, new Set(Object.keys(versions.components)))
  assert.ok(authored.some((item: { componentId: string; host: string }) => item.componentId === 'sample-tool-management' && item.host === 'core'))
  assert.ok(authored.some((item: { componentId: string; host: string }) => item.componentId === 'sample-tool-management-server' && item.host === 'service'))
  assert.equal(checkedPluginRetirements([declaration('client-configuration')], new Set()).length, 1)
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' })
  const c = candidate([core])
  assert.deepEqual(c.retirements, [declaration('retired-plugin')])
  assert.throws(() => checkedMainCandidate({ ...c, retirements: [declaration('another-plugin')] }), /digest mismatch/)
  for (const value of [[declaration('client-core')], [declaration('account-access')], [declaration('retired-plugin'), declaration('retired-plugin')], [{ ...declaration('x'), action: 'delete' }], [{ ...declaration('x'), reason: '' }]]) {
    assert.throws(() => checkedPluginRetirements(value, new Set()), /retirement/)
  }
  assert.throws(() => checkedPluginRetirements([declaration('current-plugin')], new Set(['current-plugin'])), /conflicting/)
  const retained = component(release('not-in-candidate', '1.0.0', [], { hostApi: '5' }))
  assert.deepEqual(pluginRetirementTargets(c, [retained], 'core'), [])
})

caseTest('a renamed provider retires although the installed consumer still declares the old id', { category: 'unit', reason: 'A component-id rename leaves the installed consumer declaring the retired old id while the candidate already ships that consumer declaring the new id. The retirement guard must answer "who still needs this provider after the plan completes" from the candidate release declarations, otherwise every rename blocks MAIN deployment forever (enabled consumer prevents retirement). The old installed declaration still governs when no candidate release replaces the consumer, and a consumer the candidate does not replace that still declares the retired id stays blocked.' }, () => {
  const provider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' })
  const renamed = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: provider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: renamed.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const c = candidate([renamed, newConsumer], [declaration(provider.componentId)])
  const installed = [component(provider), component(oldConsumer)]
  const targets = pluginRetirementTargets(c, installed, 'core')
  assert.deepEqual(targets.map(item => item.id), [provider.componentId])
  const replacementOnly = candidate([renamed], [declaration(provider.componentId)])
  assert.throws(() => pluginRetirementTargets(replacementOnly, installed, 'core'), /enabled consumer prevents retirement/)
  assert.throws(() => pluginRetirementTargets({ retirements: [declaration(provider.componentId)],
    components: [{ release: renamed }, { release: oldConsumer }] }, installed, 'core'), /enabled consumer prevents retirement/)
  assert.throws(() => pluginRetirementTargets({ retirements: [declaration(provider.componentId)], components: [] }, installed, 'core'), /enabled consumer prevents retirement/)
  const replacements = pluginRetirementReplacements(c, installed)
  assert.deepEqual(replacements, { [oldConsumer.componentId]: checkedDependencyDeclarations(newConsumer.dependencies, newConsumer.componentId) })
  assert.deepEqual(pluginRetirementTargets({ retirements: [declaration(provider.componentId)], replacements, components: [] }, installed, 'core'), [structuredClone(component(provider))])
})

caseTest('a consumer outside the plan targets keeps its installed declaration in the retirement guard', {
  category: 'unit', reason: 'The candidate declaration governs only consumers the plan actually upgrades: a targeted rollout that upgrades the provider without the consumer leaves the installed consumer live, and answering from the candidate would disable the provider it still requires — an irreversible silent breakage. The guard must fall back to the installed declaration for such consumers, and the frozen replacements must freeze only consumers the plan upgrades so a replay cannot reproduce a decision the plan never authorized.',
}, () => {
  const provider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' })
  const renamed = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: provider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: renamed.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const c = candidate([renamed, newConsumer], [declaration(provider.componentId)])
  const installed = [component(provider), component(oldConsumer)]
  assert.deepEqual(pluginRetirementTargets(c, installed, 'core', new Set([newConsumer.componentId])).map(item => item.id), [provider.componentId])
  assert.throws(() => pluginRetirementTargets(c, installed, 'core', new Set([renamed.componentId])), /enabled consumer prevents retirement/)
  assert.deepEqual(pluginRetirementReplacements(c, installed, new Set([renamed.componentId])), {}, 'an out-of-target consumer stays out of the frozen set')
  const replacements = pluginRetirementReplacements(c, installed, new Set([newConsumer.componentId]))
  assert.deepEqual(replacements, { [oldConsumer.componentId]: checkedDependencyDeclarations(newConsumer.dependencies, newConsumer.componentId) }, 'an upgraded consumer is frozen')
  assert.throws(() => pluginRetirementTargets({ retirements: [declaration(provider.componentId)], replacements: pluginRetirementReplacements(c, installed, new Set([renamed.componentId])), components: [] }, installed, 'core'),
    /enabled consumer prevents retirement/)
  assert.deepEqual(pluginRetirementTargets({ retirements: [declaration(provider.componentId)], replacements, components: [] }, installed, 'core')
    .map(item => item.id), [provider.componentId], 'the upgraded consumer\'s frozen declaration still authorizes the replay')
})

caseTest('client retirement preserves exact installation identity, orders consumers first and rejects unsafe scope', { category: 'unit', reason: 'Executes the production lifecycle adapter against controlled native installation facts, checking guards and replay; native data storage is not simulated as an installation test.' }, async () => {
  const provider = component(release('retired-provider', '1.0.0', [], { hostApi: '5' }))
  const consumer = component(release('retired-consumer', '1.0.0', [{ componentId: provider.id, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' }))
  const c = candidate([release('current-server')], [declaration(provider.id), declaration(consumer.id)])
  const facts = [provider, consumer], disabled: string[] = [], telemetry = setupTelemetry({ serviceName: 'retirement-unit' })
  const input = { requestId: '1'.repeat(64), candidateId: c.id, retirements: c.retirements!, installations: Object.fromEntries(facts.map(item => [item.id, structuredClone(item.installation!)])) }
  const host = { components: () => facts, owns: () => false, observe: telemetry.observe,
    disable: async (id: string) => { disabled.push(id); facts.find(item => item.id === id)!.installation!.enabled = false } }
  try {
    await assert.rejects(applyPluginRetirement(input, { ...host, owns: () => true }), /active deployment/)
    assert.deepEqual(disabled, [])
    const unrelated = component(release('retained-consumer', '1.0.0', [{ componentId: provider.id, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' }))
    await assert.rejects(applyPluginRetirement(input, { ...host, components: () => [...facts, unrelated] }), /enabled consumer/)
    assert.deepEqual(disabled, [])
    await applyPluginRetirement(input, host)
    assert.deepEqual(disabled, [consumer.id, provider.id])
    for (const fact of facts) assert.deepEqual(fact.installation, { ...input.installations[fact.id], enabled: false })
    await applyPluginRetirement(input, host)
    assert.equal(disabled.length, 2)
    facts[0]!.installation!.artifactSha256 = 'c'.repeat(64)
    await assert.rejects(applyPluginRetirement(input, host), /installation changed/)
    assert.equal(disabled.length, 2)
  } finally { await telemetry.shutdown() }
})

caseTest('a frozen drift replacement lets the client replay retire a renamed provider and a mismatched replacement still blocks', { category: 'unit', reason: 'The instruction replays without the candidate; without the frozen replacement the installed old declaration would re-block the rename forever, while a replacement that does not cover the local drift consumer must still fail explicitly instead of falling back to installed declarations.' }, async () => {
  const provider = component(release('renamed-provider', '1.0.0', [], { hostApi: '5' }))
  const drifted = component(release('drift-consumer', '1.0.0', [{ componentId: provider.id, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' }))
  const facts = [provider, drifted], disabled: string[] = [], telemetry = setupTelemetry({ serviceName: 'retirement-replay' })
  const candidateDeclarations = [{ componentId: 'agent-adapter-icode', range: '>=1.0.0 <2.0.0-0' }]
  const input = { requestId: '1'.repeat(64), candidateId: 'a'.repeat(64), retirements: [declaration(provider.id)], installations: { [provider.id]: structuredClone(provider.installation!) }, replacements: { [drifted.id]: candidateDeclarations } }
  const host = { components: () => facts, owns: () => false, observe: telemetry.observe,
    disable: async (id: string) => { disabled.push(id); facts.find(item => item.id === id)!.installation!.enabled = false } }
  try {
    await applyPluginRetirement(input, host)
    assert.deepEqual(disabled, [provider.id], 'the frozen candidate declaration answers the guard, so the drifted consumer no longer blocks')
    assert.equal(facts[0]!.installation!.enabled, false)
    assert.equal(facts[1]!.installation!.enabled, true, 'the drifted consumer keeps its own installation untouched')
    const fresh = [structuredClone(provider), structuredClone(drifted)].map(item => ({ ...item, installation: { ...item.installation!, enabled: true } }))
    const mismatched = { ...input, replacements: { 'other-consumer': candidateDeclarations } }
    await assert.rejects(applyPluginRetirement(mismatched, { ...host, components: () => fresh }), /enabled consumer/)
    const invalid = { ...input, replacements: { [drifted.id]: 'not-an-array' as unknown as ComponentDependency[] } }
    await assert.rejects(applyPluginRetirement(invalid, host), /invalid plugin retirement instruction/)
  } finally { await telemetry.shutdown() }
})

caseTest('MAIN retirement freezes per-device prerequisites and independently resumes after verified disabled facts', { category: 'unit', reason: 'Uses real Control preview, authorization, heartbeat instruction selection and per-device execution with controlled fleet facts; no native installation or Registry access.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-controller-')), telemetry = setupTelemetry({ serviceName: 'retirement-controller' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), oldCore = release('client-core', '0.9.0', [], { type: 'platform', hostApi: 'component-v1' })
  const server = release('current-server'), retired = release('retired-plugin', '1.0.0', [], { hostApi: '5' }), c = candidate([core, server])
  const nodes = ['waiting', 'unrelated', 'withdrawn', 'corrupt'].map(id => ({ id, userId: 'owner', credentialHash: 'fixture', hostname: id, platform: 'linux' as const,
    health: 'healthy' as const, lastSeenAt: new Date().toISOString(), concurrentDeploymentPlans: true, pluginRetirement: true,
    components: [component(oldCore), ...(id !== 'unrelated' ? [component(retired)] : [])],
    pluginRetirementReports: [] as import('../../../../applications/deployment/contracts/plugin-retirement.js').StoredPluginRetirementReport[] }))
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  let accepted = true, validationNodeIds: string[] = []
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    mainInstance: true, mainClientAdmission: async () => ({ candidate: c, accepted, validationNodeIds }), executionReleases: async () => [core, oldCore, server, retired],
    catalog: async () => ({ candidate: c, revision: 'f'.repeat(64), releases: [core, server], baselineReleases: [core, oldCore, server, retired] }),
    serverComponents: async () => [component(server)], artifact: async () => { throw Error('unexpected download') }, toolArtifact: async () => { throw Error('unexpected tool') },
    artifactUrl: () => 'http://127.0.0.1/artifact', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    const selection = await controller.preview({ scope: 'client', nodeIds: ['waiting', 'unrelated'], targets: [], allLatest: true, mainRollout: true }, 'admin')
    assert.ok(selection.plan)
    assert.equal(selection.retirementTargets!.length, 1)
    assert.deepEqual(await controller.retirementInstructions('waiting'), [])
    await controller.start(selection.id, 'admin', undefined, 'independent')
    const first = await controller.retirementInstructions('waiting')
    assert.equal(first[0]!.requestId, selection.id)
    await controller.mainHold('acquire', c.id, 'admin')
    assert.deepEqual(await controller.retirementInstructions('waiting'), [])
    await controller.mainHold('release', c.id, 'admin')
    accepted = false
    assert.deepEqual(await controller.retirementInstructions('waiting'), [])
    validationNodeIds = ['waiting']
    assert.deepEqual(await controller.retirementInstructions('waiting'), [], 'a mixed ordinary/validation plan still waits for acceptance')
    validationNodeIds = ['waiting', 'unrelated']
    assert.equal((await controller.retirementInstructions('waiting'))[0]!.requestId, selection.id, 'a fixed validation-only plan can retire before acceptance')
    validationNodeIds = []
    accepted = true
    nodes[0]!.pluginRetirement = false
    assert.deepEqual(await controller.retirementInstructions('waiting'), [])
    nodes[0]!.pluginRetirement = true
    const cancelled = await controller.preview({ scope: 'client', nodeIds: ['withdrawn'], targets: [], allLatest: true }, 'admin')
    await controller.start(cancelled.id, 'admin', undefined, 'independent')
    await controller.withdraw(cancelled.id, 'admin')
    assert.deepEqual(await controller.retirementInstructions('withdrawn'), [])
    const corrupt = await controller.preview({ scope: 'client', nodeIds: ['corrupt'], targets: [], allLatest: true }, 'admin')
    await controller.start(corrupt.id, 'admin', undefined, 'independent')
    nodes.find(node => node.id === 'corrupt')!.components.find(item => item.id === retired.componentId)!.installation!.artifactSha256 = 'c'.repeat(64)
    await controller.wake()
    await controller.instructions('corrupt', [component(server)])
    assert.match(current.deployments.find(item => item.requestId === corrupt.id)!.error!, /retirement installation changed/)
    assert.equal(current.deployments.find(item => item.requestId === corrupt.id)!.hosts.find(host => host.nodeId === 'corrupt')!.phase, 'failed')
    nodes.find(node => node.id === 'corrupt')!.components.find(item => item.id === retired.componentId)!.installation!.artifactSha256 = retired.sha256
    const execution = current.deployments.find(item => item.requestId === selection.id)!
    const frozenIdentity = execution.plan.id
    assert.deepEqual(execution.plan, selection.plan)
    assert.equal((await controller.instructions('waiting', [component(server)])).instructions.length, 0)
    const independent = (await controller.instructions('unrelated', [component(server)])).instructions
    assert.equal(independent.length, 1, 'another device in the same batch prepares while retirement waits')
    assert.equal(independent[0]!.action, 'prepare')
    assert.equal(independent[0]!.planId, frozenIdentity)
    const preparationId = independent[0]!.preparationId
    const ready = await controller.receive('unrelated', [{ planId: frozenIdentity, nodeId: 'unrelated', preparationId,
      phase: 'ready', confirmed: true, installations: { [core.componentId]: installation(oldCore) } }])
    assert.deepEqual(ready.errors, [])
    assert.equal((await controller.instructions('unrelated', [component(server)])).instructions[0]!.action, 'execute')
    nodes.find(node => node.id === 'unrelated')!.components = [component(core)]
    const completed = await controller.receive('unrelated', [{ planId: frozenIdentity, nodeId: 'unrelated', preparationId,
      phase: 'completed', confirmed: true, installations: { [core.componentId]: installation(core) } }])
    assert.deepEqual(completed.errors, [])
    assert.equal(execution.hosts.find(host => host.nodeId === 'unrelated')!.phase, 'completed')
    assert.equal(execution.hosts.find(host => host.nodeId === 'waiting')!.phase, 'preparing')
    await controller.recordRetirementReports('waiting', [{ requestId: selection.id, candidateId: c.id }])
    await controller.wake()
    const premature = await controller.receive('waiting', [{ planId: frozenIdentity, nodeId: 'waiting', preparationId: execution.hosts.find(host => host.nodeId === 'waiting')!.preparationId, phase: 'completed', confirmed: true, installations: {} }])
    assert.match(premature.errors[0]!.error, /retirement prerequisite has not been verified/)
    assert.equal((await controller.instructions('waiting', [component(server)])).instructions.length, 0, 'a successful report cannot replace actual disabled installation facts')
    nodes[0]!.components.find(item => item.id === retired.componentId)!.installation!.enabled = false
    await controller.recordRetirementReports('waiting', [{ requestId: selection.id, candidateId: c.id, error: 'native disable verification failed' }])
    await controller.recordRetirementReports('waiting', [])
    await controller.wake()
    assert.equal((await controller.instructions('waiting', [component(server)])).instructions.length, 0)
    assert.equal((await controller.retirementInstructions('waiting'))[0]!.requestId, selection.id)
    await controller.recordRetirementReports('waiting', [{ requestId: selection.id, candidateId: c.id }])
    assert.equal(nodes[0]!.pluginRetirementReports![0]!.lastRecoveredError!.message, 'native disable verification failed')
    await controller.wake()
    const continued = (await controller.instructions('waiting', [component(server)])).instructions
    assert.equal(continued.length, 1)
    assert.equal(continued[0]!.action, 'prepare')
    assert.equal(continued[0]!.planId, frozenIdentity)
    assert.equal(execution.hosts.find(host => host.nodeId === 'waiting')!.retirementVerifiedAt !== undefined, true)
    assert.equal(execution.plan.candidateId, c.id)
    assert.equal(current.deploymentPreviews.find(item => item.id === selection.id)!.childPlanId, execution.plan.id)
    assert.equal(execution.plan.hosts.find(item => item.nodeId === 'waiting')!.components.find(item => item.release.componentId === retired.componentId)!.enabled, false)
    assert.deepEqual(await controller.retirementInstructions('waiting'), [])
    nodes.push({ ...structuredClone(nodes[0]!), id: 'retirement-only', hostname: 'retirement-only', components: [component(core), component(retired)], pluginRetirementReports: [] })
    const retirementOnly = await controller.preview({ scope: 'client', nodeIds: ['retirement-only'], targets: [], allLatest: true }, 'admin')
    await controller.start(retirementOnly.id, 'admin', undefined, 'independent')
    const retirementOnlyExecution = current.deployments.find(item => item.requestId === retirementOnly.id)!
    assert.equal(retirementOnlyExecution.hosts.find(host => host.nodeId === 'retirement-only')!.phase, 'preparing')
    nodes.at(-1)!.components.find(item => item.id === retired.componentId)!.installation!.enabled = false
    assert.equal((await controller.instructions('retirement-only', [component(server)])).instructions.length, 0)
    assert.equal(retirementOnlyExecution.hosts.find(host => host.nodeId === 'retirement-only')!.phase, 'completed')
    assert.equal(retirementOnlyExecution.hosts.find(host => host.nodeId === 'retirement-only')!.receipt, undefined)
    const unchanged = await controller.preview({ scope: 'server', nodeIds: [], targets: [{ componentId: server.componentId, version: server.version }] }, 'admin')
    await controller.start(unchanged.id, 'admin', undefined, 'independent')
    const verified = current.deployments.find(item => item.requestId === unchanged.id)!
    assert.equal(verified.plan.candidateId, c.id)
    assert.ok(verified.hosts.every(host => host.phase === 'completed'))
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MAIN client rollout retires a renamed provider when the instruction replays without the candidate', { category: 'unit', reason: 'Regression for the rename deadlock: the waiting device still declares the retired old provider id, and the instruction replays against a candidate-less guard. Without the frozen replacements the replay falls back to installed declarations and the retirement fails forever, blocking the delivered plan.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-rename-')), telemetry = setupTelemetry({ serviceName: 'retirement-rename' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' })
  const oldProvider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' }), newProvider = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: oldProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: newProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const server = release('current-server'), c = candidate([core, server, newProvider, newConsumer], [declaration(oldProvider.componentId)])
  const nodes = [{ id: 'waiting', userId: 'owner', credentialHash: 'fixture', hostname: 'waiting', platform: 'linux' as const, health: 'healthy' as const,
    lastSeenAt: new Date().toISOString(), concurrentDeploymentPlans: true, pluginRetirement: true, pluginRetirementProtocol: 2,
    components: [component(core), component(oldProvider), component(oldConsumer)],
    pluginRetirementReports: [] as import('../../../../applications/deployment/contracts/plugin-retirement.js').StoredPluginRetirementReport[] }]
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    mainInstance: true, mainClientAdmission: async () => ({ candidate: c, accepted: true, validationNodeIds: [] }), executionReleases: async () => [core, server, oldProvider, newProvider, newConsumer, oldConsumer],
    catalog: async () => ({ candidate: c, revision: 'f'.repeat(64), releases: [core, server, newProvider, newConsumer], baselineReleases: [core, server, oldProvider, oldConsumer] }),
    serverComponents: async () => [component(server)], artifact: async () => { throw Error('unexpected download') }, toolArtifact: async () => { throw Error('unexpected tool') },
    artifactUrl: () => 'http://127.0.0.1/artifact', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    const selection = await controller.preview({ scope: 'client', nodeIds: ['waiting'], targets: [], allLatest: true, mainRollout: true }, 'admin')
    assert.ok(selection.plan)
    assert.equal(selection.retirementTargets!.length, 1)
    assert.deepEqual(selection.retirementTargets![0]!.replacements, { [oldConsumer.componentId]: checkedDependencyDeclarations(newConsumer.dependencies, newConsumer.componentId) })
    await controller.start(selection.id, 'admin', undefined, 'independent')
    const [instruction] = await controller.retirementInstructions('waiting')
    assert.equal(instruction.requestId, selection.id)
    assert.deepEqual(instruction.replacements, { [oldConsumer.componentId]: checkedDependencyDeclarations(newConsumer.dependencies, newConsumer.componentId) })
    const disabled: string[] = []
    await applyPluginRetirement(instruction, { components: () => nodes[0]!.components, owns: () => false, observe: telemetry.observe,
      disable: async id => { disabled.push(id); nodes[0]!.components.find(item => item.id === id)!.installation!.enabled = false } })
    assert.deepEqual(disabled, [oldProvider.componentId])
    await controller.recordRetirementReports('waiting', [{ requestId: selection.id, candidateId: c.id }])
    await controller.wake()
    await controller.instructions('waiting', [component(server)])
    const execution = current.deployments.find(item => item.requestId === selection.id)!
    assert.equal(execution.hosts.find(host => host.nodeId === 'waiting')!.retirementVerifiedAt !== undefined, true)
    assert.deepEqual(await controller.retirementInstructions('waiting'), [], 'the replayed instruction completes instead of failing forever')
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('a MAIN validation client with the retired old adapter stays admissible after the rename candidate freezes its retirement', { category: 'unit', reason: 'Regression for the rename orphan: the dedicated validation client still has agent-adapter-chrys installed and enabled while the candidate retires that id. MAIN admission builds the client target set from candidate platforms plus enabled installed components, so without the retirement declaration the retired id entered belongs() and froze both admission and acceptance. The declaration excludes it from the admission target set; the dedicated pre-upgrade retirement disables it before upgrade roots are computed; acceptance then verifies the converged inventory with the retired adapter disabled.' }, async () => {
  const telemetry = setupTelemetry({ serviceName: 'retirement-main-admission' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), oldCore = release('client-core', '0.9.0', [], { type: 'platform', hostApi: 'component-v1' })
  const oldProvider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' }), newProvider = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: oldProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: newProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const server = release('current-server'), c = candidate([core, server, newProvider, newConsumer], [declaration(oldProvider.componentId)])
  const policy = { disabled: [], config: {} }
  const installed = [component(oldCore), component(oldProvider), component(oldConsumer)]
  try {
    const targets = await mainEnvironmentTargets(c, policy, 'client', installed)
    assert.equal(targets.some(target => target.componentId === oldProvider.componentId), false, 'the retired old adapter stays out of the admission target set')
    assert.ok(targets.every(target => c.components.some(member => member.release.componentId === target.componentId)), 'every admission target belongs to the candidate')
    const orphan = candidate([core, server, newProvider, newConsumer], [])
    await assert.rejects(mainEnvironmentTargets(orphan, policy, 'client', installed), /required client component is disabled or outside candidate: agent-adapter-chrys/)
    const node = { id: 'dedicated-main', health: 'healthy', lastSeenAt: new Date().toISOString(), components: installed }
    assert.throws(() => mainClientTargets(c, node), /enabled main client component is outside candidate: agent-adapter-chrys/, 'an enabled retired component cannot become an upgrade root')
    const retired = { ...node, components: [component(oldCore), component(oldProvider, false), component(oldConsumer)] }
    const upgrade = mainClientTargets(c, retired)
    assert.equal(upgrade.some(target => target.componentId === oldProvider.componentId), false, 'the disabled retired adapter is not a dedicated upgrade root')
    const converged = [component(core), component(newConsumer), component(newProvider), component(oldProvider, false)]
    await assertMainEnvironmentInstallations(c, policy, 'client', converged)
    await assert.rejects(assertMainEnvironmentInstallations(c, policy, 'client', converged.map(item => item.id === oldProvider.componentId ? { ...item, installation: { ...item.installation!, enabled: true } } : item)), /required client plugin disable has not completed/, 'acceptance refuses until the declared retirement completed')
  } finally { await telemetry.shutdown() }
})

caseTest('retirement instructions keep the baseline key set when no drift was frozen', { category: 'unit', reason: 'Baseline-generation clients validate an exact instruction key whitelist (candidateId/catalogRevision, installations, requestId, retirements). Writing an empty replacements object adds a fifth key and those clients reject every instruction, so drift declarations must only enter the wire format when they exist.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-keys-')), telemetry = setupTelemetry({ serviceName: 'retirement-keys' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), oldCore = release('client-core', '0.9.0', [], { type: 'platform', hostApi: 'component-v1' })
  const retired = release('sample-tool-management', '1.0.0', [], { hostApi: '5' })
  const consumer = release('agent-management', '2.0.0', [], { hostApi: '5' })
  const server = release('current-server')
  const c = candidate([core, server, consumer], [declaration(retired.componentId)])
  const nodes = [{ id: 'waiting', userId: 'owner', credentialHash: 'fixture', hostname: 'waiting', platform: 'linux' as const, health: 'healthy' as const,
    lastSeenAt: new Date().toISOString(), concurrentDeploymentPlans: true, pluginRetirement: true,
    components: [component(oldCore), component(retired), component(consumer)],
    pluginRetirementReports: [] as import('../../../../applications/deployment/contracts/plugin-retirement.js').StoredPluginRetirementReport[] }]
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    mainInstance: true, mainClientAdmission: async () => ({ candidate: c, accepted: true, validationNodeIds: [] }), executionReleases: async () => [core, oldCore, server, retired, consumer],
    catalog: async () => ({ candidate: c, revision: 'f'.repeat(64), releases: [core, server, consumer], baselineReleases: [core, oldCore, server, retired, consumer] }),
    serverComponents: async () => [component(server)], artifact: async () => { throw Error('unexpected download') }, toolArtifact: async () => { throw Error('unexpected tool') },
    artifactUrl: () => 'http://127.0.0.1/artifact', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    const selection = await controller.preview({ scope: 'client', nodeIds: ['waiting'], targets: [], allLatest: true, mainRollout: true }, 'admin')
    assert.equal(selection.retirementTargets!.length, 1)
    assert.deepEqual(Object.keys(selection.retirementTargets![0]!).sort(), ['installations', 'nodeId', 'retirements'], 'stored target keeps its own fields')
    await controller.start(selection.id, 'admin', undefined, 'independent')
    const [instruction] = await controller.retirementInstructions('waiting')
    assert.deepEqual(Object.keys(instruction).sort(), ['candidateId', 'installations', 'requestId', 'retirements'], 'baseline clients reject a fifth key')
    assert.equal('replacements' in instruction, false)
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('installed-only client upgrade ships the renamed successor declared by the upgraded consumer', { category: 'unit', reason: 'installed-only batches forbid new members, but a renamed provider leaves the upgraded consumer declaring a successor id that was never installed. The version plan must add the successor release itself (candidate-admitted), otherwise the upgrade completes with a missing provider and the consumer fails as critical. Unrelated undeployed plugins must not join the plan.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-successor-')), telemetry = setupTelemetry({ serviceName: 'retirement-successor' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), oldCore = release('client-core', '0.9.0', [], { type: 'platform', hostApi: 'component-v1' })
  const oldProvider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' }), newProvider = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: oldProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: newProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const unrelated = release('hook-writer-git', '5.0.0', [], { hostApi: '5' })
  const server = release('current-server')
  const c = candidate([core, server, newProvider, newConsumer], [declaration('sample-tool-management')])
  const nodes = [{ id: 'waiting', userId: 'owner', credentialHash: 'fixture', hostname: 'waiting', platform: 'linux' as const, health: 'healthy' as const,
    lastSeenAt: new Date().toISOString(), concurrentDeploymentPlans: true, pluginRetirement: true,
    components: [component(oldCore), component(oldProvider), component(oldConsumer)],
    pluginRetirementReports: [] as import('../../../../applications/deployment/contracts/plugin-retirement.js').StoredPluginRetirementReport[] }]
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    mainInstance: true, mainClientAdmission: async () => ({ candidate: c, accepted: true, validationNodeIds: [] }), executionReleases: async () => [core, oldCore, server, oldProvider, newProvider, newConsumer, oldConsumer],
    catalog: async () => ({ candidate: c, revision: 'f'.repeat(64), releases: [core, server, newProvider, newConsumer], baselineReleases: [core, oldCore, server, oldProvider, oldConsumer] }),
    serverComponents: async () => [component(server)], artifact: async () => { throw Error('unexpected download') }, toolArtifact: async () => { throw Error('unexpected tool') },
    artifactUrl: () => 'http://127.0.0.1/artifact', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    const selection = await controller.preview({ scope: 'client', nodeIds: ['waiting'], targets: [], allLatest: true, mainRollout: true }, 'admin')
    assert.ok(selection.plan)
    const host = selection.plan.hosts.find(item => item.nodeId === 'waiting')!
    const planned = host.components.map(item => `${item.release.componentId}@${item.release.version}`)
    assert.ok(planned.includes(`${newProvider.componentId}@${newProvider.version}`), `successor missing from plan: ${planned.join(', ')}`)
    const retained = host.components.find(item => item.release.componentId === oldProvider.componentId)
    assert.ok(retained, 'the installed old provider stays in the plan as a retained member')
    assert.equal(retained!.change, false, 'the retained provider is not changed by the plan')
    assert.equal(retained!.enabled, true, 'the retained provider is not disabled by the plan')
    assert.equal(planned.includes(`${unrelated.componentId}@${unrelated.version}`), false)
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('protocol-2 heartbeats gate the replacements key while baseline clients keep the four-key instruction', { category: 'unit', reason: 'Baseline-generation clients validate an exact instruction key whitelist and reject the replacements key even when drift exists. Control must consult the heartbeat-advertised pluginRetirementProtocol: only protocol-2 clients replay frozen drift declarations, so a baseline client on the same core version as the candidate still receives exactly the four baseline keys or a preview refusal.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-protocol-')), telemetry = setupTelemetry({ serviceName: 'retirement-protocol' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' })
  const oldProvider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' }), newProvider = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: oldProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: newProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const server = release('current-server'), c = candidate([core, server, newProvider, newConsumer], [declaration(oldProvider.componentId)])
  const makeNode = (id: string, protocol: number | undefined) => ({ id, userId: 'owner', credentialHash: 'fixture', hostname: id, platform: 'linux' as const, health: 'healthy' as const,
    lastSeenAt: new Date().toISOString(), concurrentDeploymentPlans: true, pluginRetirement: true, ...(protocol !== undefined ? { pluginRetirementProtocol: protocol } : {}),
    components: [component(core), component(oldProvider), component(oldConsumer)],
    pluginRetirementReports: [] as import('../../../../applications/deployment/contracts/plugin-retirement.js').StoredPluginRetirementReport[] })
  const nodes = [makeNode('baseline', undefined), makeNode('protocol2', 2)]
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    mainInstance: true, mainClientAdmission: async () => ({ candidate: c, accepted: true, validationNodeIds: [] }), executionReleases: async () => [core, server, oldProvider, newProvider, newConsumer, oldConsumer],
    catalog: async () => ({ candidate: c, revision: 'f'.repeat(64), releases: [core, server, newProvider, newConsumer], baselineReleases: [core, server, oldProvider, newConsumer] }),
    serverComponents: async () => [component(server)], artifact: async () => { throw Error('unexpected download') }, toolArtifact: async () => { throw Error('unexpected tool') },
    artifactUrl: () => 'http://127.0.0.1/artifact', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    const selection = await controller.preview({ scope: 'client', nodeIds: ['protocol2'], targets: [], allLatest: true, mainRollout: true }, 'admin')
    assert.ok(selection.plan)
    const refusal = await controller.preview({ scope: 'client', nodeIds: ['baseline'], targets: [], allLatest: true, mainRollout: true }, 'admin').then(() => undefined, error => error)
    assert.match(refusal!.message, /pre-rename core/)
    assert.equal(selection.retirementTargets!.length, 1)
    assert.deepEqual(selection.retirementTargets![0]!.replacements, { [oldConsumer.componentId]: checkedDependencyDeclarations(newConsumer.dependencies, newConsumer.componentId) }, 'protocol-2 clients carry the frozen drift declarations')
    await controller.start(selection.id, 'admin', undefined, 'independent')
    const baseline = (await controller.retirementInstructions('baseline'))[0]
    assert.equal(baseline, undefined, 'no instruction is issued for the refused baseline preview')
    const protocol2 = (await controller.retirementInstructions('protocol2'))[0]
    assert.ok(protocol2.replacements, 'the protocol-2 instruction freezes the drift declarations')
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('a core upgrade defers the rename retirement to the switched core', { category: 'unit', reason: 'A baseline-generation client cannot replay frozen drift declarations, but when the same request upgrades its core past the rename protocol generation the replay after the core switch lands on a protocol-2 core that accepts them. The preview must admit the retirement with frozen replacements instead of refusing, and no instruction may be issued before the switched core reports the accepting protocol: the replay must not gate the very switch that makes it possible.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-core-upgrade-')), telemetry = setupTelemetry({ serviceName: 'retirement-core-upgrade' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), oldCore = release('client-core', '0.9.0', [], { type: 'platform', hostApi: 'component-v1' })
  const oldProvider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' }), newProvider = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: oldProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: newProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const server = release('current-server'), c = candidate([core, server, newProvider, newConsumer], [declaration(oldProvider.componentId)])
  const nodes = [{ id: 'baseline', userId: 'owner', credentialHash: 'fixture', hostname: 'baseline', platform: 'linux' as const, health: 'healthy' as const,
    lastSeenAt: new Date().toISOString(), concurrentDeploymentPlans: true, pluginRetirement: true, pluginRetirementProtocol: undefined as number | undefined,
    components: [component(oldCore), component(oldProvider), component(oldConsumer)],
    pluginRetirementReports: [] as import('../../../../applications/deployment/contracts/plugin-retirement.js').StoredPluginRetirementReport[] }]
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    mainInstance: true, mainClientAdmission: async () => ({ candidate: c, accepted: true, validationNodeIds: [] }), executionReleases: async () => [core, oldCore, server, oldProvider, newProvider, newConsumer, oldConsumer],
    catalog: async () => ({ candidate: c, revision: 'f'.repeat(64), releases: [core, server, newProvider, newConsumer], baselineReleases: [core, oldCore, server, oldProvider, oldConsumer] }),
    serverComponents: async () => [component(server)], artifact: async () => { throw Error('unexpected download') }, toolArtifact: async () => { throw Error('unexpected tool') },
    artifactUrl: () => 'http://127.0.0.1/artifact', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    const selection = await controller.preview({ scope: 'client', nodeIds: ['baseline'], targets: [], allLatest: true, mainRollout: true }, 'admin')
    assert.ok(selection.plan)
    assert.equal(selection.retirementTargets!.length, 1)
    assert.deepEqual(selection.retirementTargets![0]!.replacements, { [oldConsumer.componentId]: checkedDependencyDeclarations(newConsumer.dependencies, newConsumer.componentId) }, 'the core-upgrading request freezes the drift declarations')
    await controller.start(selection.id, 'admin', undefined, 'independent')
    assert.deepEqual(await controller.retirementInstructions('baseline'), [], 'the baseline core receives no replay it can only fail')
    nodes.find(node => node.id === 'baseline')!.pluginRetirementProtocol = 2
    assert.deepEqual(await controller.retirementInstructions('baseline'), [], 'protocol support alone does not release retirement before the platform receipt')
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

for (const hasHistory of [true, false]) caseTest(hasHistory
  ? 'a core-upgrading rename rollout defers the retirement replay to the switched core and still completes'
  : 'a core-upgrading rename rollout verifies measured retirement identities without inventing missing historical releases', { category: 'unit', reason: 'A baseline core cannot replay frozen drift declarations, so a rename retirement must not gate the deployment that switches that core: the platform stage has to run first, the replay lands on the protocol-2 core, and only then may business components activate. Gating every instruction on an impossible replay deadlocks the device in preparing forever.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-deferred-')), telemetry = setupTelemetry({ serviceName: 'retirement-deferred' })
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), oldCore = release('client-core', '0.9.0', [], { type: 'platform', hostApi: 'component-v1' })
  const oldProvider = release('agent-adapter-chrys', '1.0.0', [], { hostApi: '5' }), newProvider = release('agent-adapter-icode', '1.0.0', [], { hostApi: '5' })
  const oldConsumer = release('agent-management', '2.0.0', [{ componentId: oldProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const newConsumer = release('agent-management', '3.0.0', [{ componentId: newProvider.componentId, range: '>=1.0.0 <2.0.0-0' }], { hostApi: '5' })
  const server = release('current-server'), c = candidate([core, server, newProvider, newConsumer], [declaration(oldProvider.componentId)])
  const nodes = [{ id: 'baseline', userId: 'owner', credentialHash: 'fixture', hostname: 'baseline', platform: 'linux' as const, health: 'healthy' as const,
    lastSeenAt: new Date().toISOString(), concurrentDeploymentPlans: true, pluginRetirement: true, pluginRetirementProtocol: undefined as number | undefined,
    components: [component(oldCore), component(oldProvider), component(oldConsumer)],
    pluginRetirementReports: [] as import('../../../../applications/deployment/contracts/plugin-retirement.js').StoredPluginRetirementReport[] }]
  const current = { nodes, deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const catalogQueries: Array<Array<{ componentId: string; version: string }>> = []
  let catalogDrift = false
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state: { current, withStore: async work => work(), save: async () => {} }, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false,
    mainInstance: true, mainClientAdmission: async () => ({ candidate: c, accepted: true, validationNodeIds: [] }), executionReleases: async () => [core, oldCore, server, ...(hasHistory ? [oldProvider] : []), newProvider, newConsumer, oldConsumer],
    catalog: async references => {
      catalogQueries.push(structuredClone(references ?? []))
      const historyRequested = references?.some(ref => ref.componentId === oldProvider.componentId && ref.version === oldProvider.version)
      const historical = hasHistory && historyRequested ? [oldProvider] : []
      return { candidate: c, revision: (catalogDrift && historyRequested ? 'e' : 'f').repeat(64), releases: [core, server, newProvider, newConsumer], baselineReleases: [core, oldCore, server, oldConsumer, ...historical] }
    },
    serverComponents: async () => [component(server)], artifact: async () => { throw Error('unexpected download') }, toolArtifact: async () => { throw Error('unexpected tool') },
    artifactUrl: () => 'http://127.0.0.1/artifact', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  const node = () => nodes.find(item => item.id === 'baseline')!
  const execution = () => current.deployments.find(item => item.requestId === selection!.id)!
  let selection: StoredDeploymentPreview | undefined
  const facts = () => Object.fromEntries(node().components.map(item => [item.id, item.installation ?? null]))
  const stageReceipt = (child: StoredDeploymentExecution, phase: 'ready' | 'completed') => {
    const host = child.plan.hosts.find(item => item.nodeId === 'baseline')!
    return { planId: child.plan.id, nodeId: 'baseline', preparationId: hostPreparationId(child.plan, 'baseline'), phase, confirmed: true,
      installations: Object.fromEntries(hostTransactionComponents(host).map(item => [item.release.componentId, phase === 'completed'
        ? { version: item.release.version, digest: item.release.sha256, artifactSha256: item.release.sha256, enabled: item.enabled } : facts()[item.release.componentId] ?? null])) }
  }
  const deliver = async (receipt: ReturnType<typeof stageReceipt>) => {
    const result = await controller.receive('baseline', [receipt])
    assert.deepEqual(result.errors, [], `stage receipt must be accepted: ${JSON.stringify(result.errors)}`)
  }
  try {
    catalogDrift = true
    await assert.rejects(controller.preview({ scope: 'client', nodeIds: ['baseline'], targets: [], allLatest: true }, 'admin'), error => error instanceof HttpError && error.status === 409 && /catalog changed during retirement baseline capture/.test(error.message))
    assert.equal(current.deploymentPreviews.length, 0, 'changed catalog metadata cannot freeze an executable preview')
    catalogDrift = false
    await assert.rejects(controller.preview({ scope: 'client', nodeIds: ['baseline'], targets: [{ componentId: core.componentId, version: core.version }] }, 'admin'), error => error instanceof HttpError && error.status === 409 && /enabled consumer prevents retirement/.test(error.message), 'platform-only migration must expose the dependency conflict without bypassing it')
    catalogQueries.length = 0
    selection = await controller.preview({ scope: 'client', nodeIds: ['baseline'], targets: [], allLatest: true, mainRollout: true }, 'admin')
    assert.ok(selection.plan)
    assert.ok(catalogQueries.some(refs => refs.some(ref => ref.componentId === oldProvider.componentId && ref.version === oldProvider.version)), 'retirement explicitly queries the measured old version before deciding whether history exists')
    assert.deepEqual(selection.retirementTargets![0]!.installations[oldProvider.componentId], node().components.find(item => item.id === oldProvider.componentId)!.installation)
    if (!hasHistory) {
      assert.equal(selection.plan.hosts.find(host => host.nodeId === 'baseline')!.components.some(item => item.release.componentId === oldProvider.componentId), false, 'missing publication metadata must not be fabricated')
    }
    assert.equal(selection.plan.hosts.find(host => host.nodeId === 'baseline')!.requiresConfirmation, true, 'ordinary migration retains local Core confirmation')
    await controller.start(selection.id, 'admin', undefined, 'independent')
    assert.deepEqual(await controller.retirementInstructions('baseline'), [], 'the baseline core must not receive a retirement it can only fail')
    const prepare = (await controller.instructions('baseline', [])).instructions[0]!
    assert.equal(prepare.action, 'prepare', 'the deferred retirement must not gate the deployment that switches the core')
    assert.equal(prepare.host.stagedUpdate!.phase, 'platform')
    const stage = execution().clientStages![0]!
    await deliver(stageReceipt(stage.platform, 'ready'))
    const execute = (await controller.instructions('baseline', [])).instructions[0]!
    assert.equal(execute.action, 'execute')
    assert.equal(execute.host.stagedUpdate!.phase, 'platform')
    node().components = [component(core), component(oldProvider), component(oldConsumer)]
    node().pluginRetirementProtocol = 2
    const switching = await controller.receive('baseline', [{ ...stageReceipt(stage.platform, 'ready'), phase: 'switching' }])
    assert.deepEqual(switching.errors, [])
    const [query] = (await controller.instructions('baseline', [])).instructions
    assert.equal(query?.action, 'query', 'platform settlement remains available after Core starts advertising the new protocol')
    assert.equal(query?.planId, stage.platform.plan.id)
    assert.deepEqual(await controller.retirementInstructions('baseline'), [], 'retirement waits for the durable platform receipt')
    await deliver(stageReceipt(stage.platform, 'completed'))
    assert.deepEqual((await controller.instructions('baseline', [])).instructions, [], 'business components must not activate before the retirement replays')
    const [retirement] = await controller.retirementInstructions('baseline')
    assert.ok(retirement, 'the switched core now receives the deferred instruction')
    assert.deepEqual(retirement!.replacements, { [oldConsumer.componentId]: checkedDependencyDeclarations(newConsumer.dependencies, newConsumer.componentId) }, 'the replay carries the frozen drift declarations')
    const disabled: string[] = []
    if (!hasHistory) {
      const original = structuredClone(node().components)
      node().components.find(item => item.id === oldProvider.componentId)!.installation!.digest = 'b'.repeat(64)
      await assert.rejects(applyPluginRetirement(retirement!, { components: () => node().components, owns: () => false, observe: telemetry.observe,
        disable: async id => { disabled.push(id) } }), /retirement installation changed/)
      assert.deepEqual(disabled, [], 'changed measured retirement identity must not be disabled')
      node().components = original
    }
    await applyPluginRetirement(retirement!, { components: () => node().components, owns: () => false, observe: telemetry.observe,
      disable: async id => { disabled.push(id); node().components.find(item => item.id === id)!.installation!.enabled = false } })
    assert.deepEqual(disabled, [oldProvider.componentId])
    assert.deepEqual(node().components.find(item => item.id === oldProvider.componentId)!.installation, { ...retirement!.installations[oldProvider.componentId], enabled: false })
    await controller.recordRetirementReports('baseline', [{ requestId: selection.id, candidateId: retirement!.candidateId }])
    const business = (await controller.instructions('baseline', [])).instructions[0]!
    assert.equal(business.action, 'prepare', 'the verified retirement releases the business stage')
    assert.equal(business.host.stagedUpdate!.phase, 'business')
    await deliver(stageReceipt(stage.business, 'ready'))
    assert.equal((await controller.instructions('baseline', [])).instructions[0]!.action, 'execute')
    node().components = [component(core), component(oldProvider, false), component(newConsumer), component(newProvider)]
    await deliver(stageReceipt(stage.business, 'completed'))
    assert.equal(execution().hosts.find(item => item.nodeId === 'baseline')!.phase, 'completed', 'the deferred rollout converges')
    assert.equal(node().components.find(item => item.id === oldProvider.componentId)!.installation!.enabled, false)
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('unrelated consumer drift stays out of the frozen replacements set', { category: 'unit', reason: 'The frozen replacements exist so a replay can reproduce the retirement decision for consumers that still declare a retired provider. A consumer whose installed declarations drift on an unrelated dependency neither blocks nor replays any retirement decision, so freezing it only widens the instruction and can push a baseline client past its key-set whitelist.' }, async () => {
  const oldProvider = { componentId: 'agent-adapter-chrys', dependencies: [{ componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' }] }
  const driftedUnrelated = { componentId: 'hook-management', dependencies: [{ componentId: 'agent-adapter-chrys', range: '>=1.0.0-0 <2.0.0-0' }, { componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' }] }
  const components = [
    { id: oldProvider.componentId, type: 'feature' as const, version: '1.0.0', health: 'healthy' as const, dependencies: oldProvider.dependencies,
      installation: { version: '1.0.0', digest: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), enabled: true } },
    { id: driftedUnrelated.componentId, type: 'feature' as const, version: '0.9.0', health: 'healthy' as const, dependencies: driftedUnrelated.dependencies,
      installation: { version: '0.9.0', digest: 'c'.repeat(64), artifactSha256: 'd'.repeat(64), enabled: true } },
  ]
  const candidateShape = { retirements: [declaration(oldProvider.componentId)], components: [
    { release: { componentId: 'agent-adapter-icode', dependencies: [{ componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' }] } },
    { release: { componentId: 'hook-management', dependencies: [{ componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0' }, { componentId: 'account-access', range: '>=2.0.0-0 <3.0.0-0' }] } }] }
  const replacements = pluginRetirementReplacements(candidateShape, components)
  assert.deepEqual(Object.keys(replacements), [driftedUnrelated.componentId])
  const untouched = pluginRetirementReplacements({ retirements: [declaration('some-other-provider')], components: candidateShape.components }, components)
  assert.deepEqual(untouched, {}, 'drift that never references a retired provider stays unfrozen')
})

caseTest('Service execution retains an already disabled retired plugin without reactivation or dependency failure', { category: 'unit', reason: 'Runs the production Service executor and its durable prepare/execute inventory using controlled installed facts; no artifact activation is requested.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'retirement-service-')), telemetry = setupTelemetry({ serviceName: 'retirement-service' })
  const retired = release('retired-server', '1.0.0', [{ componentId: 'absent-retired-provider', range: '>=1.0.0 <2.0.0-0' }])
  const fact = component(retired, false), host: FrozenHostPlan = { nodeId: 'server', role: 'server', requiresConfirmation: false,
    transactionComponentIds: [], components: [{ release: retired, baseline: fact.installation!, enabled: false, change: false }] }
  const body: Omit<FrozenDeploymentPlan, 'id'> = { schemaVersion: 2, catalogRevision: 'f'.repeat(64), createdBy: 'admin', createdAt: new Date().toISOString(), prepareDeadline: new Date(Date.now() + 60_000).toISOString(), hosts: [host] }
  const plan = { ...body, id: deploymentPlanId(body) }, preparationId = hostPreparationId(plan, 'server')
  const executor = new ServiceDeploymentExecutor(root, { observe: telemetry.observe, components: () => [fact], validate: () => { throw Error('unexpected artifact') },
    requiresColdActivation: () => false, activate: async () => { throw Error('unexpected cold activation') },
    begin: async () => {}, end: () => {}, recoverOperation: async () => {}, execute: async () => { throw Error('unexpected mutation') } })
  try {
    await executor.prepare({ planId: plan.id, preparationId, host, holdUntilReleased: false, artifacts: {} })
    const changedHost = { ...host, components: host.components.map(item => ({ ...item, change: true })) }
    const changedBody = { ...body, hosts: [changedHost] }, changedPlan = { ...changedBody, id: deploymentPlanId(changedBody) }
    await assert.rejects(executor.prepare({ planId: changedPlan.id, preparationId: hostPreparationId(changedPlan, 'server'), host: changedHost, holdUntilReleased: false, artifacts: {} }), /cannot change disabled/)
    assert.equal((await executor.execute(preparationId)).phase, 'completed')
    assert.equal(fact.installation!.enabled, false)
    const restarted = new ServiceDeploymentExecutor(root, { observe: telemetry.observe, components: () => [fact], validate: () => {}, requiresColdActivation: () => false, activate: async () => { throw Error('unexpected cold activation') }, begin: async () => {}, end: () => {}, recoverOperation: async () => {}, execute: async () => { throw Error('unexpected mutation') } })
    assert.equal((await restarted.query(preparationId)).phase, 'completed')
  } finally { await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MAIN rollout reports retirement waits per device and retains the original request when starting fails', { category: 'unit', reason: 'Exercises the CLI adapter contract with controlled Control responses; admission is supplied by the fake boundary, not asserted as real business acceptance.' }, async () => {
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), c = candidate([core])
  const old = component(release('retired-plugin', '1.0.0', [], { hostApi: '5' }))
  const nodeIds = ['offline', 'old-core', 'capable']
  const createdAt = new Date().toISOString()
  const retirement = { retirements: c.retirements!, installations: { [old.id]: old.installation! } }
  const body: Omit<FrozenDeploymentPlan, 'id'> = { schemaVersion: 2, candidateId: c.id, catalogRevision: 'f'.repeat(64), createdBy: 'admin', createdAt,
    prepareDeadline: new Date(Date.now() + 60_000).toISOString(), hosts: [
      { nodeId: 'server', role: 'server', requiresConfirmation: false, components: [] },
      ...nodeIds.map(nodeId => ({ nodeId, role: 'client' as const, requiresConfirmation: false, retirement,
        components: [{ release: core, baseline: installation(core), enabled: true, change: false }] })),
    ] }
  const plan = { ...body, id: deploymentPlanId(body) }, id = plan.id
  const execution: StoredDeploymentExecution = { plan, requestId: id, serverOperations: [], hosts: plan.hosts.map(host => ({ nodeId: host.nodeId,
    phase: host.role === 'server' ? 'completed' : 'preparing', preparationId: hostPreparationId(plan, host.nodeId), updatedAt: createdAt })) }
  const preview: StoredDeploymentPreview = { id, createdBy: 'admin', createdAt: new Date().toISOString(), candidateId: c.id,
    plan, catalogRevision: 'f'.repeat(64), releaseSnapshotId: 'a'.repeat(64), predecessorIds: [], predecessorHosts: [], hostTargets: [], desiredTargets: [],
    selection: { scope: 'client', nodeIds, targets: [], mainRollout: true, mainValidationNodeIds: ['dedicated'], allLatest: true },
    retirementTargets: nodeIds.map(nodeId => ({ nodeId, ...retirement })) }
  preview.authorizedAt = createdAt
  const current = { mainRollouts: [{ candidateId: c.id, nodeIds, validationNodeIds: ['dedicated'], previewId: id, status: 'previewed' }] as MainRollout[] }
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), readStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const saved = new Map<string, unknown>(), starts: string[] = []
  let failStart = false
  const nodes = nodeIds.map(nodeId => ({ id: nodeId, components: [component(core), old], health: nodeId === 'offline' ? 'offline' : 'healthy', pluginRetirement: nodeId === 'capable', pluginRetirementReports: [] as Array<{ requestId: string; candidateId: string; error?: string }> }))
  const batch = createMainRolloutBatch({ state, candidate: async () => c, assertAccepted: async () => {}, validationNodeIds: ['dedicated'], sideValidationNodeIds: [], nodes: async () => nodes, original: async () => preview,
    findDevice: async () => { throw new Error('legacy authorized request must not be replaced') }, preview: async () => { throw new Error('unexpected new request') },
    start: async requestId => { if (failStart) throw new Error('retained start failure'); starts.push(requestId); return preview }, record: async () => ({ preview, execution }) })
  const control = {
    async command<T>(args: string[]) {
      let value: unknown
      if (args.join(' ') === 'server identity') value = { purpose: 'main', channel: 'test', origin: 'https://main.example' }
      else if (args.join(' ') === 'deployments main-admission') value = { candidateId: c.id, validationNodeIds: ['dedicated'],
        acceptance: { candidateId: c.id, sourceCommit: c.sourceCommit, origin: 'https://main.example', client: { nodeId: 'dedicated' } } }
      else if (args[1] === 'main-rollout') value = await batch(args[args.indexOf('--candidate') + 1]!, args.includes('--start'), { userId: 'admin', type: 'session' })
      else throw Error('unexpected command '+args.join(' '))
      return { exitCode: 0 as const, value: value as T }
    },
    async request<T>() { return nodes as T },
  }
  const run = () => rolloutMainClientComponents({ candidate: c, expectedOrigin: 'https://main.example', validationNodeId: 'dedicated', control,
    journal: { read: async <T>(name: string) => saved.get(name) as T | undefined, save: async (name, value) => { saved.set(name, value) } } })
  const result = await run()
  assert.equal(result.status, 'pending')
  assert.equal(result.stage, 'execution')
  assert.equal(result.started, true)
  assert.deepEqual('devices' in result ? result.devices.map(item => item.status) : [], ['deferred-offline', 'awaiting-client-update', 'retiring'])
  assert.deepEqual(starts, [id])
  saved.delete('record'); failStart = true
  await assert.rejects(run(), /retained start failure/)
  assert.ok(saved.has('record'))
  assert.deepEqual(starts, [id])
  failStart = false
  nodes.find(node => node.id === 'capable')!.pluginRetirementReports.push({ requestId: id, candidateId: c.id, error: 'native disable failed' })
  await assert.rejects(run(), /MAIN rollout failed/)
  assert.equal((saved.get('summary') as { status: string }).status, 'failed')
})

caseTest('environment YAML refuses an unknown retired plugin instead of silently removing requested activation and configuration', { category: 'harness', reason: 'Unknown source plugin IDs require explicit configuration migration before any deployment effects.' }, () => {
  const source = readFileSync(new URL('../../../../applications/deployment/install/business/environment.example.yaml', import.meta.url), 'utf8')
  assert.throws(() => parseBusinessYaml(source.replace(/plugins:[\s\S]*$/, 'plugins:\n  disabled: [sample-tool-management]\n  config: {}\n'), { REGISTRY_TOKEN: 'fixture', CHRYS_ARCHIVE_SIGNING_KEY: 'a'.repeat(43), CHRYS_ARCHIVE_SERVICE_TOKEN: 'fixture-archive-service-token', PG_CONNECTION: 'fixture', ADMIN_PASSWORD: 'fixture' }), /unknown environment plugin/)
  assert.throws(() => parseBusinessYaml(source.replace(/plugins:[\s\S]*$/, 'plugins:\n  defaults: [account-access]\n  disabled: []\n  config: {}\n'), { REGISTRY_TOKEN: 'fixture', CHRYS_ARCHIVE_SIGNING_KEY: 'a'.repeat(43), CHRYS_ARCHIVE_SERVICE_TOKEN: 'fixture-archive-service-token', PG_CONNECTION: 'fixture', ADMIN_PASSWORD: 'fixture' }), /plugins\.defaults is removed/)
})

caseTest('Service retirement verifies the real host removal and preserves revision bytes and data across restart', {
  category: 'harness', reason: 'Executes the installer through a controlled CLI bridge to the real Service host; exercises its distinct durable disable contract without a PostgreSQL business fixture.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-service-retirement-'))
  const { context } = observedTestContext('business-service-retirement')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const componentId = 'retired-service', version = '1.0.0', candidateId = 'a'.repeat(64)
  const bytes = Buffer.from(JSON.stringify({ componentId, version, featureId: componentId, hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json', files: {
    'business.mjs': `export const version = ${JSON.stringify(version)}; export default ctx => ctx.provide(${JSON.stringify(componentId)}, {version, health: () => true, call: async () => version});`, 'contract.json': '{}',
  } }))
  const release: ReleaseManifest = { componentId, version, type: 'feature', hostApi: 'server-v1', publisher: 'test', artifact: 'artifact.json', sha256: createHash('sha256').update(bytes).digest('hex') }
  const server = createServer((request, response) => {
    void (async () => {
      if (request.url === '/disable') { await host.disable(componentId); return { componentId, disabled: true } }
      return { selection: 'deployment-only', candidateId, components: host.components() }
    })().then(value => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)) }, () => { response.writeHead(500); response.end() })
  })
  try {
    await host.apply(release, bytes)
    const before = host.components()[0]
    const data = join(root, 'plugins', componentId, 'data', 'retained.json')
    await mkdir(join(data, '..'), { recursive: true })
    await writeFile(data, '{"keep":true}')
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing retirement bridge address')
    await writeFile(join(root, 'control-cli.js'), `const args=process.argv.slice(2);fetch('http://127.0.0.1:${address.port}/'+(args[0]==='components'?'disable':'overview')).then(async response=>{if(!response.ok)throw new Error('bridge failed');console.log(await response.text())}).catch(()=>{process.exitCode=1});`)
    const input = { staging: root, spec: { ...retirementSpecification(), purpose: 'main' as const, candidate: { source: '/fixture/candidate.json', id: candidateId } } }
    assert.deepEqual(await retireBusinessPlugins(input, [before]), [{ componentId, installation: before.installation, status: 'disabled', data: 'retained' }])
    assert.deepEqual(host.components(), [])
    assert.deepEqual(JSON.parse(await readFile(join(root, 'server-components', 'active.json'), 'utf8')), [])
    assert.throws(() => assertRetiredInstallation(before, undefined), /preserve the disabled installation/, 'Core still requires a disabled installation record')
    await host.close()
    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await host.restore()
    assert.deepEqual(host.components(), [], 'retired plugin must stay inactive after restart')
    assert.deepEqual(await host.revision(componentId, version), { componentId, version, sha256: release.sha256 })
    assert.deepEqual(await readFile(join(root, 'server-components', componentId, version, '.host', 'artifact.json')), bytes)
    assert.equal(await readFile(data, 'utf8'), '{"keep":true}')
  } finally {
    await closeTestServer(server)
    await host.close(); await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Service retirement rejects unacknowledged disable and a remaining active registration', {
  category: 'harness', reason: 'Controlled CLI responses exercise false completion and candidate mismatch rejection at the installer boundary.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'business-retirement-rejections-')), candidateId = 'a'.repeat(64)
  const before = { id: 'retired-service', type: 'feature' as const, version: '1.0.0', health: 'healthy' as const, installation: { version: '1.0.0', enabled: true, digest: 'b'.repeat(64), artifactSha256: 'b'.repeat(64) } }
  const input = { staging: root, spec: { ...retirementSpecification(), purpose: 'main' as const, candidate: { source: '/fixture/candidate.json', id: candidateId } } }
  const ack = { componentId: before.id, disabled: true }
  const overview = { selection: 'deployment-only', candidateId, components: [] }
  try {
    for (const item of [
      { ack: {}, overview, error: /not acknowledged/ },
      { ack: { ...ack, componentId: 'other' }, overview, error: /not acknowledged/ },
      { ack: { ...ack, disabled: false }, overview, error: /not acknowledged/ },
      { ack, overview: { ...overview, components: [before] }, error: /remains registered/ },
      { ack, overview: { ...overview, components: [{ ...before, installation: { ...before.installation, enabled: false } }] }, error: /remains registered/ },
      { ack, overview: { ...overview, candidateId: 'c'.repeat(64) }, error: /fixed MAIN candidate/ },
    ]) {
      await writeFile(join(root, 'control-cli.js'), `console.log(JSON.stringify(process.argv[2]==='components'?${JSON.stringify(item.ack)}:${JSON.stringify(item.overview)}));`)
      await assert.rejects(retireBusinessPlugins(input, [before]), item.error)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('isCanonicalBase64 matches strict round-trip validation and ServiceDeploymentExecutor rejects non-canonical artifact encoding', {
  category: 'unit', reason: 'Verifies the zero-allocation base64 validator used during Service preparation keeps exact canonical base64 semantics without extra buffer round-trips.',
}, async () => {
  const canonicalSamples = [
    '',
    Buffer.from([0]).toString('base64'),
    Buffer.from([0, 1]).toString('base64'),
    Buffer.from([0, 1, 2]).toString('base64'),
    Buffer.from(Array.from({ length: 256 }, (_, index) => index)).toString('base64'),
  ]
  for (const sample of canonicalSamples) {
    assert.equal(isCanonicalBase64(sample), true, `expected canonical base64: ${sample}`)
    assert.equal(Buffer.from(sample, 'base64').toString('base64') === sample, true)
  }
  const invalidSamples = [
    'YQ',
    'YQ=',
    'YQ==\n',
    ' YQ==',
    'Y Q==',
    'YR==',
    'YWF=',
    '====',
    'YWJj=',
    'YW-j',
    'YW_j',
  ]
  for (const sample of invalidSamples) {
    assert.equal(isCanonicalBase64(sample), false, `expected invalid base64: ${JSON.stringify(sample)}`)
    assert.equal(Buffer.from(sample, 'base64').toString('base64') === sample, false)
  }
  const root = await mkdtemp(join(tmpdir(), 'canonical-b64-service-')), telemetry = setupTelemetry({ serviceName: 'canonical-b64-service' })
  const payload = Buffer.from('{"ok":true}')
  const target = { ...release('service-b64', '1.0.0', [], { hostApi: 'server-v1' }), sha256: createHash('sha256').update(payload).digest('hex') }
  const host: FrozenHostPlan = { nodeId: 'server', role: 'server', requiresConfirmation: false, transactionComponentIds: [target.componentId], components: [{ release: target, baseline: null, enabled: true, change: true }] }
  const body: Omit<FrozenDeploymentPlan, 'id'> = { schemaVersion: 2, catalogRevision: 'f'.repeat(64), createdBy: 'admin', createdAt: new Date().toISOString(), prepareDeadline: new Date(Date.now() + 60_000).toISOString(), hosts: [host] }
  const plan = { ...body, id: deploymentPlanId(body) }
  const executor = new ServiceDeploymentExecutor(root, {
    observe: telemetry.observe, components: () => [], validate: () => {},
    requiresColdActivation: () => false, activate: async () => { throw Error('unexpected cold activation') },
    begin: async () => {}, end: async () => {}, recoverOperation: async () => {}, execute: async () => { throw Error('unexpected mutation') },
  })
  try {
    await assert.rejects(
      executor.prepare({ planId: plan.id, preparationId: hostPreparationId(plan, 'server'), host, holdUntilReleased: false, artifacts: { [target.sha256]: `${payload.toString('base64')}\n` } }),
      /Service preparation artifact digest mismatch/,
    )
  } finally { await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('signed private business releases expand by declared ownership without guessing component suffixes', {
  category: 'unit', reason: 'Exercise dynamic roots, mixed versions and conflicts in the Control deployment planner.',
}, async () => {
  const policy = { disabled: [], config: {} }
  const publisher = '@teams-private-example/plugins'
  const service: ReleaseManifest = { ...release('example-storage', '1.0.0'), publisher, businessScope: { id: 'example-notes', role: 'server' } }
  const client: ReleaseManifest = { ...release('example-desktop', '2.1.0', [
    { componentId: 'example-storage', host: 'service', range: '>=1.0.0-0 <2.0.0-0' },
  ], { hostApi: '4' }), publisher, businessScope: { id: 'example-notes', role: 'client' } }
  const eligible = [client, service, { ...service, version: '1.1.0' }]
  const plan = await pluginInstallSelection(['example-notes'], eligible, policy)
  assert.deepEqual(plan.targets.map(item => item.componentId + '@' + item.version).sort(), ['example-desktop@2.1.0', 'example-storage@1.1.0'])
  const server = await pluginInstallSelection(['example-notes'], eligible, policy, { clientOnly: false, services: [], serverOnly: true })
  assert.deepEqual(server.targets, [{ componentId: 'example-storage', version: '1.1.0' }])
  await assert.rejects(pluginInstallSelection(['example-notes'], [...eligible, { ...service, componentId: 'example-conflict' }], policy), /conflicting plugin component/)
  const handedOff = await pluginInstallSelection(['account-access'], [{ ...client, componentId: 'account-access', dependencies: [], businessScope: { id: 'account-access', role: 'client' } }], policy)
  assert.deepEqual(handedOff.targets, [{ componentId: 'account-access', version: '2.1.0' }])
  await assert.rejects(pluginInstallSelection(['missing-plugin'], eligible, policy), /unknown plugin/)
})

caseTest('explicit server plugin disable resolves isolated installations while non-disable retirement and mismatches still fail closed', {
  category: 'unit', reason: 'Verifies analyzeDeploymentPlan and the deployment controller allow explicit disable of an isolated server plugin without weakening candidate retirement or installation identity guards.',
}, async () => {
  const isolatedServer = release('data-access-server', '0.1.0')
  const catalogServer = release('data-access-server', '0.2.0')
  const core = release('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' })
  const serverDecl = declaration('data-access-server', 'service')
  const nowIso = new Date().toISOString()
  const baseBaselines = [{
    nodeId: 'server',
    role: 'server' as const,
    components: [],
    isolated: [{
      componentId: isolatedServer.componentId,
      version: isolatedServer.version,
      reason: 'unrecorded server plugin version',
      installed: {
        id: isolatedServer.componentId,
        type: 'feature' as const,
        version: isolatedServer.version,
        installation: installation(isolatedServer),
        dependencies: [],
      },
    }],
  }]
  const retirementTarget = {
    nodeId: 'server',
    retirement: {
      retirements: [serverDecl],
      installations: { [isolatedServer.componentId]: installation(isolatedServer) },
    },
  }
  const planned = analyzeDeploymentPlan({
    catalogRevision: 'f'.repeat(64),
    releases: [catalogServer, core],
    baselines: baseBaselines,
    nodeIds: [],
    targets: [],
    scope: 'server',
    disableTargets: [isolatedServer.componentId],
    retirementTargets: [retirementTarget],
    createdBy: 'admin',
    createdAt: nowIso,
    prepareTimeoutMs: 60_000,
  })
  const serverPlan = planned.plan.hosts.find(host => host.nodeId === 'server')!
  assert.deepEqual(serverPlan.retirement?.retirements.map(item => item.componentId), [isolatedServer.componentId])
  assert.equal(serverPlan.isolated?.some(item => item.componentId === isolatedServer.componentId) ?? false, false)

  const serverCandidate = candidate([core], [serverDecl])
  assert.throws(() => analyzeDeploymentPlan({
    candidate: serverCandidate,
    catalogRevision: 'f'.repeat(64),
    releases: [core],
    baselines: baseBaselines,
    nodeIds: [],
    targets: [],
    scope: 'server',
    retirementTargets: [retirementTarget],
    createdBy: 'admin',
    createdAt: nowIso,
    prepareTimeoutMs: 60_000,
  }), /retirement installation changed/)

  assert.throws(() => analyzeDeploymentPlan({
    catalogRevision: 'f'.repeat(64),
    releases: [catalogServer, core],
    baselines: [{ nodeId: 'server', role: 'server', components: [] }],
    nodeIds: [],
    targets: [],
    scope: 'server',
    disableTargets: [isolatedServer.componentId],
    retirementTargets: [retirementTarget],
    createdBy: 'admin',
    createdAt: nowIso,
    prepareTimeoutMs: 60_000,
  }), /retirement installation changed/)

  assert.throws(() => analyzeDeploymentPlan({
    catalogRevision: 'f'.repeat(64),
    releases: [catalogServer, core],
    baselines: baseBaselines,
    nodeIds: [],
    targets: [],
    scope: 'server',
    disableTargets: [isolatedServer.componentId],
    retirementTargets: [{
      nodeId: 'server',
      retirement: {
        retirements: [serverDecl],
        installations: { [isolatedServer.componentId]: { ...installation(isolatedServer), digest: '0'.repeat(64) } },
      },
    }],
    createdBy: 'admin',
    createdAt: nowIso,
    prepareTimeoutMs: 60_000,
  }), /retirement installation changed/)

  const root = await mkdtemp(join(tmpdir(), 'isolated-server-disable-'))
  const telemetry = setupTelemetry({ serviceName: 'isolated-server-disable' })
  let services = [component(isolatedServer)]
  let disabledCount = 0
  const current = { nodes: [], deploymentPreviews: [] as StoredDeploymentPreview[], deployments: [] as StoredDeploymentExecution[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const controller = createDeploymentController({
    environmentPlugins: () => ({ disabled: ['data-access'], config: {} }),
    state: { current, withStore: async work => work(), save: async () => {} },
    dataDir: root,
    prepareTimeoutMs: 60_000,
    offlineAfterMs: 30_000,
    now: Date.now,
    observe: telemetry.observe,
    runAdvance: work => work(),
    allowAutoConfirmCore: false,
    catalog: async () => ({ revision: 'f'.repeat(64), releases: [catalogServer, core], baselineReleases: [catalogServer, core] }),
    serverComponents: async () => services,
    artifact: async () => { throw new Error('disable must not download bytes') },
    toolArtifact: async () => { throw new Error('unexpected tool') },
    artifactUrl: () => 'https://example/artifact',
    business: { disable: async id => { disabledCount++; services = services.filter(item => item.id !== id) } },
    prepareHosts: async () => 'ready',
    advanceHosts: async () => 'completed',
  })
  try {
    const preview = await controller.preview({ nodeIds: [], targets: [], scope: 'server', pluginIds: ['data-access'], pluginAction: 'disable' }, 'admin')
    assert.equal(Boolean(preview.blockingReasons?.length), false)
    assert.equal(preview.retirementTargets?.length, 1)
    assert.equal(preview.retirementTargets![0]!.nodeId, 'server')
    await controller.start(preview.id, 'admin')
    await controller.wake()
    const execution = current.deployments.find(item => item.requestId === preview.id)!
    assert.equal(execution.hosts.find(item => item.nodeId === 'server')!.phase, 'completed')
    assert.equal(disabledCount, 1)
    assert.deepEqual(services, [])
  } finally {
    await controller.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
