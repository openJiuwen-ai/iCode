// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createMainRolloutBatch } from '../../../../applications/deployment/src/main-rollout-batch.js'
import type { MainRollout } from '../../../../applications/deployment/src/main-admission.js'
import { createAdminDeploymentService } from '../../../../applications/deployment/src/admin/deployments.js'
import { fixtureRelease as release, fixtureMainCandidate as candidate, fixtureCurrentMainCandidate as currentCandidate } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import { createDeploymentPlan } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { initializeClientStages } from '../../../../applications/deployment/src/delivery/client-upgrade-stages.js'
import { startDeployment } from '../../../../applications/deployment/src/delivery/deployment-execution.js'
import { createDeploymentController } from '../../../../applications/deployment/src/delivery/deployment-controller.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'

const installation = (r: ReleaseManifest) => ({ version: r.version, digest: r.sha256, artifactSha256: r.sha256, enabled: true })

caseTest('MAIN client switches permit compatible maintenance without completing or replacing their original transaction', {
  category: 'unit', reason: 'Exercises the actual maintenance fence, dependency closure, serialized restart and late original receipt with controlled immutable release facts.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-offline-maintenance-')), telemetry = setupTelemetry({ serviceName: 'main-offline-maintenance' })
  const f = clientWaitFixture(), core = f.releases.find(item => item.componentId === 'client-core')!, old = f.baselines[1]!.components[0]!
  const oldServer = release('feature-server', '0.9.0')
  const baselines = f.baselines.map(host => host.role === 'server' ? { ...host, components: [{ release: oldServer, installation: installation(oldServer) }] } : host)
  const plan = createDeploymentPlan({ candidate: f.c, catalogRevision: 'f'.repeat(64), releases: f.releases, baselines,
    scope: 'all', nodeIds: ['client'], targets: [core, f.releases.find(item => item.componentId === 'feature-client')!, f.releases.find(item => item.componentId === 'feature-server')!], createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
  const execution: StoredDeploymentExecution = { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [] }
  for (const host of execution.hosts) host.phase = host.nodeId === 'client' ? 'switching' : 'completed'
  const node = { id: 'client', userId: 'owner', credentialHash: 'fixture', hostname: 'offline-client', platform: 'linux' as const,
    lastSeenAt: new Date(Date.now() - 60_000).toISOString(), health: 'offline' as const,
    components: [{ id: old.release.componentId, type: 'platform' as const, version: old.release.version, health: 'healthy' as const, installation: old.installation }] as ComponentState[] }
  const extra = release('indirect-server', '1.0.0')
  const provider = release('feature-server', '1.1.0', [{ componentId: extra.componentId, range: '>=1.0.0 <2.0.0-0' }])
  const next = candidate([...f.releases.filter(item => item.componentId !== provider.componentId), provider, extra])
  let selected = f.c, target = next
  const history = [...f.releases, old.release, oldServer, provider, extra]
  const current = { nodes: [node], deployments: [execution], deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const make = () => createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: root, prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now,
    observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
    mainClientAdmission: async () => ({ candidate: selected, accepted: true, validationNodeIds: [] }), executionReleases: async () => history,
    executionCandidates: async () => [selected, target], catalog: async () => ({ candidate: selected, revision: 'f'.repeat(64), releases: selected.components.map(item => item.release), baselineReleases: history }),
    serverComponents: async () => [], artifact: async () => { throw new Error('unexpected download') }, toolArtifact: async () => { throw new Error('unexpected tool download') }, artifactUrl: () => 'http://127.0.0.1/fixture',
    business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  let controller = make()
  try {
    const frozen = structuredClone(execution)
    await controller.mainHold('acquire', next.id, 'admin')
    assert.deepEqual(execution, frozen, 'maintenance does not fabricate completion, withdraw or rebind the client')
    await controller.close(); Object.assign(current, JSON.parse(JSON.stringify(current))); controller = make()
    assert.ok((await controller.instructions('client', [])).instructions.every(item => item.action === 'query'), 'durable maintenance permits receipt queries but no new execution')
    const pending = current.deployments[0]!.hosts.find(item => item.nodeId === 'client')!
    pending.receipt = { planId: plan.id, preparationId: pending.preparationId, nodeId: 'client', phase: 'ready', confirmed: true, installations: {} }
    assert.deepEqual((await controller.instructions('client', [])).instructions.map(item => item.action), ['query'], 'an unacknowledged execute from a cross-end plan is not reissued while held')
    node.lastSeenAt = new Date().toISOString()
    selected = next
    await controller.mainHold('release', next.id, 'admin')
    const retained = current.deployments[0]!, client = retained.hosts.find(item => item.nodeId === 'client')!, host = retained.plan.hosts.find(item => item.nodeId === 'client')!
    assert.equal(retained.plan.id, frozen.plan.id); assert.equal(client.preparationId, frozen.hosts.find(item => item.nodeId === 'client')!.preparationId)
    const receipt = { planId: retained.plan.id, nodeId: 'client', preparationId: client.preparationId, phase: 'completed' as const, confirmed: true,
      installations: Object.fromEntries(host.components.map(item => [item.release.componentId, installation(item.release)])) }
    assert.match((await controller.receive('client', [receipt])).errors[0]!.error, /heartbeat installation/)
    current.nodes[0]!.components = host.components.map(item => ({ id: item.release.componentId, version: item.release.version, type: item.release.type!, health: 'healthy', installation: installation(item.release) }))
    assert.deepEqual((await controller.receive('client', [receipt])).errors, [])
    assert.equal(client.phase, 'completed', 'only the late original receipt completes the task')
    client.phase = 'switching'; delete client.receipt
    current.nodes[0]!.lastSeenAt = new Date(Date.now() - 60_000).toISOString()
    const incompatible = release(provider.componentId, '2.0.0')
    const newConsumer = release('feature-client', '2.0.0', [{ componentId: provider.componentId, range: '>=2.0.0 <3.0.0-0', host: 'service' }], { hostApi: '5' })
    target = candidate([...next.components.map(item => item.release).filter(item => ![provider.componentId, newConsumer.componentId].includes(item.componentId)), incompatible, newConsumer])
    await controller.mainHold('acquire', target.id, 'admin')
    await controller.mainHold('cancel', target.id, 'admin')
    selected = f.c; target = structuredClone(next); target.components = target.components.filter(item => item.release.componentId !== extra.componentId)
    await controller.mainHold('acquire', target.id, 'admin')
    await controller.mainHold('cancel', target.id, 'admin')
    target = next; selected = f.c
    const prior = release('feature-client', '0.9.0', [{ componentId: 'legacy-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }], { hostApi: '5' })
    const changed = host.components.find(item => item.release.componentId === prior.componentId)!
    changed.baseline = installation(prior); history.push(prior)
    await controller.mainHold('acquire', next.id, 'admin')
    await controller.mainHold('cancel', next.id, 'admin')
    changed.baseline = null
    current.nodes[0]!.components[0]!.installation!.artifactSha256 = '0'.repeat(64)
    await controller.mainHold('acquire', next.id, 'admin')
    await controller.mainHold('cancel', next.id, 'admin')
    current.nodes[0]!.components = [{ id: old.release.componentId, type: 'platform', version: old.release.version, health: 'healthy', installation: installation(old.release) }]
    delete current.nodes[0]!.components[0]!.installation
    await controller.mainHold('acquire', next.id, 'admin')
    await controller.mainHold('cancel', next.id, 'admin')
    current.nodes[0]!.components[0]!.installation = installation(old.release)
    current.nodes[0]!.lastSeenAt = new Date().toISOString()
    await controller.mainHold('acquire', next.id, 'admin')
    assert.equal(client.phase, 'switching', 'online presence also does not complete or conflict with a compatible client task')
    initializeClientStages(retained)
    const stages = retained.clientStages![0]!, platformState = stages.platform.hosts.find(item => item.nodeId === 'client')!, businessState = stages.business.hosts.find(item => item.nodeId === 'client')!
    platformState.phase = 'switching'; platformState.receipt = { ...receipt, planId: stages.platform.plan.id, preparationId: platformState.preparationId, phase: 'ready' }
    assert.deepEqual((await controller.instructions('client', [])).instructions.map(item => item.action), ['query'], 'maintenance also suppresses staged execute retries')
    platformState.phase = 'completed'; businessState.phase = 'ready'
    assert.deepEqual((await controller.instructions('client', [])).instructions, [], 'maintenance cannot advance a completed platform stage into business execution')
    delete retained.clientStages
    await controller.mainHold('cancel', next.id, 'admin')
    current.nodes[0]!.lastSeenAt = 'invalid'
    await controller.mainHold('acquire', next.id, 'admin')
    await controller.mainHold('cancel', next.id, 'admin')
    current.nodes[0]!.lastSeenAt = new Date(Date.now() - 60_000).toISOString()
    retained.hosts.find(item => item.nodeId === 'server')!.phase = 'switching'
    await assert.rejects(controller.mainHold('acquire', next.id, 'admin'), /Service transaction/)
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
function clientWaitFixture() {
  const server = release('feature-server'), core = release('client-core', '1.0.0', [], { hostApi: 'component-v1', type: 'platform' })
  const feature = release('feature-client', '1.0.0', [{ componentId: server.componentId, range: '>=1.0.0 <2.0.0-0', host: 'service' }], { hostApi: '5' })
  const oldCore = release('client-core', '0.9.0', [], { hostApi: 'component-v1', type: 'platform' })
  const releases = [server, core, feature], c = candidate(releases)
  const baselines = [{ nodeId: 'server', role: 'server' as const, components: [{ release: server, installation: installation(server) }] },
    { nodeId: 'client', role: 'client' as const, components: [{ release: oldCore, installation: installation(oldCore) }] }]
  return { c, releases, baselines, nodes: [{ id: 'client', lastSeenAt: new Date().toISOString() }] }
}

async function serverMaintenanceFixture(crossEnd = false, exactHistory = false) {
  const root = await mkdtemp(join(tmpdir(), 'main-service-maintenance-')), telemetry = setupTelemetry({ serviceName: 'main-service-maintenance' })
  const f = clientWaitFixture(), oldCore = f.baselines[1]!.components[0]!
  const priorService = release('feature-server', '0.9.0')
  const baselines = f.baselines.map(host => crossEnd && host.role === 'server' ? { ...host, components: [{ release: priorService, installation: installation(priorService) }] } : host)
  const plan = createDeploymentPlan({ candidate: f.c, catalogRevision: 'f'.repeat(64), releases: f.releases, baselines,
    scope: crossEnd ? 'all' : 'client', nodeIds: ['client'], targets: crossEnd ? f.releases : f.releases.filter(item => item.hostApi !== 'server-v3'),
    createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
  const execution: StoredDeploymentExecution = { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [], clientPreparationOnly: true }
  execution.hosts.find(host => host.nodeId === 'client')!.phase = 'switching'
  execution.hosts.find(host => host.nodeId === 'server')!.phase = 'completed'
  const auxiliary = release('indirect-server', '1.0.0', [], { sha256: 'd'.repeat(64) })
  const provider = release('feature-server', '1.1.0', [{ componentId: auxiliary.componentId, range: '>=1.0.0 <2.0.0-0' }], { sha256: 'e'.repeat(64) })
  let selected = candidate([...f.releases.filter(item => item.componentId !== provider.componentId), provider, auxiliary])
  const history = [...f.releases, oldCore.release, priorService, provider, auxiliary]
  const missing = new Set<string>(), withdrawn = new Set<string>()
  const requested: Array<Array<{ componentId: string; version: string }>> = []
  const current = { nodes: ['client', 'validation', 'independent'].map(id => ({ id, userId: 'owner', credentialHash: 'fixture', hostname: id, platform: 'linux' as const,
    lastSeenAt: new Date(Date.now() - 60_000).toISOString(), health: 'offline' as const, components: [{ id: oldCore.release.componentId,
      version: oldCore.release.version, type: 'platform', health: 'healthy', installation: installation(oldCore.release) }] as ComponentState[] })),
    deployments: [execution], deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const services: ComponentState[] = f.baselines[0]!.components.map(item => ({ id: item.release.componentId, version: item.release.version,
    type: item.release.type!, health: 'healthy', installation: item.installation }))
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const make = () => createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: root,
    prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
    mainClientAdmission: async () => ({ candidate: selected, accepted: false, validationNodeIds: ['validation'] }), executionReleases: async releases => {
      requested.push(structuredClone(releases ?? []))
      if (!exactHistory) return history
      return history.filter(item => !missing.has(`${item.componentId}@${item.version}`) && !withdrawn.has(`${item.componentId}@${item.version}`)
        && releases?.some(ref => ref.componentId === item.componentId && ref.version === item.version))
    },
    executionCandidates: async () => [f.c, selected], catalog: async references => ({ candidate: selected, revision: 'f'.repeat(64), releases: selected.components.map(item => item.release),
      baselineReleases: exactHistory ? history.filter(item => selected.components.some(member => member.release.componentId === item.componentId && member.release.version === item.version)
        || references?.some(ref => ref.componentId === item.componentId && ref.version === item.version)) : history }),
    serverComponents: async () => services, artifact: async () => { throw new Error('unexpected download') }, toolArtifact: async () => { throw new Error('unexpected download') },
    artifactUrl: () => 'http://127.0.0.1/fixture', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  return { current, history, services, make, missing, withdrawn, requested, selected: () => selected, select: (value: typeof selected) => { selected = value },
    close: async () => { await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) } }
}

caseTest('MAIN compatible in-flight clients survive maintenance through server preview and authorization after restart', {
  category: 'unit', reason: 'Runs the production maintenance, preview and start chain with immutable release facts; it does not claim a native installation.',
}, async () => {
  for (const phase of ['switching', 'restoring', 'preparing'] as const) for (const online of [false, true]) for (const crossEnd of [false, true]) {
    const f = await serverMaintenanceFixture(crossEnd); let controller = f.make()
    try {
      const original = f.current.deployments[0]!
      original.hosts.find(host => host.nodeId === 'client')!.phase = phase
      if (phase === 'preparing') delete original.clientPreparationOnly
      if (online) f.current.nodes[0]!.lastSeenAt = new Date().toISOString()
      const frozen = structuredClone(original)
      const validation = await controller.preview({ scope: 'client', nodeIds: ['validation'], targets: [{ componentId: 'client-core', version: '1.0.0' }] }, 'admin')
      await controller.start(validation.id, 'admin')
      assert.deepEqual(f.current.deployments[0], frozen, 'a completed historical Service stage cannot block another validation device')
      await controller.mainHold('acquire', f.selected().id, 'admin')
      assert.deepEqual(f.current.deployments[0], frozen, 'maintenance does not read or redefine the client transaction')
      await assert.rejects(controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'admin'), /installation is held/)
      await controller.close(); Object.assign(f.current, JSON.parse(JSON.stringify(f.current))); controller = f.make()
      await controller.mainHold('release', f.selected().id, 'admin')
      const preview = await controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'admin')
      assert.ok(preview.plan); assert.deepEqual(preview.predecessorIds, [])
      const server = preview.plan!.hosts.find(host => host.role === 'server')!
      assert.ok(server.components.some(item => item.change && item.release.componentId === 'feature-server'))
      await controller.start(preview.id, 'admin')
      assert.ok(f.current.deployments.some(item => item.requestId === preview.id))
      assert.deepEqual(f.current.deployments[0], frozen, 'server authorization never completes, withdraws or rebinds the original client')
      await assert.rejects(controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'admin'), /active deployment/, 'a real server transaction still serializes MAIN')
      await assert.rejects(controller.preview({ scope: 'client', nodeIds: ['independent'], targets: [{ componentId: 'client-core', version: '1.0.0' }] }, 'admin'), /active deployment/, 'client admission does not ignore an unfinished Service stage')
    } finally { await controller.close(); await f.close() }
  }
})

caseTest('MAIN server maintenance ignores client recovery metadata and still blocks the actual local server transaction', {
  category: 'unit', reason: 'Exercises acquire, preview and start against missing client heartbeat, installation and historical records while preserving the original task.',
}, async () => {
  for (const stage of ['preview', 'start'] as const) for (const activeServer of [false, true]) {
    const f = await serverMaintenanceFixture(), controller = f.make()
    try {
      f.current.nodes[0]!.lastSeenAt = 'invalid'; delete f.current.nodes[0]!.components[0]!.installation
      f.history.splice(f.history.findIndex(item => item.componentId === 'client-core' && item.version === '0.9.0'), 1)
      const original = f.current.deployments[0]!, retained = structuredClone(original)
      const selection = { scope: 'server' as const, nodeIds: [], targets: [], allLatest: true }
      const preview = stage === 'start' ? await controller.preview(selection, 'admin') : undefined
      if (activeServer) {
        original.hosts.find(host => host.nodeId === 'server')!.phase = 'switching'
        await assert.rejects(controller.mainHold('acquire', f.selected().id, 'admin'), /Service transaction/)
        await assert.rejects(preview ? controller.start(preview.id, 'admin') : controller.preview(selection, 'admin'), /active deployment/)
      } else {
        const reads = f.requested.length
        await controller.mainHold('acquire', f.selected().id, 'admin')
        assert.equal(f.requested.length, reads, 'installation hold needs no old client catalog')
        await controller.mainHold('release', f.selected().id, 'admin')
        const selected = preview ?? await controller.preview(selection, 'admin')
        await controller.start(selected.id, 'admin')
        assert.deepEqual(original, retained)
        assert.deepEqual(selected.plan!.hosts.map(host => host.nodeId), ['server'])
      }
    } finally { await controller.close(); await f.close() }
  }
})

caseTest('manual MAIN clients retain their frozen targets across compatible Service upgrades and incompatible devices wait independently', {
  category: 'unit', reason: 'Uses production plans, receipts, admission and scheduling with controlled installed facts; it does not execute a native upgrade.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-manual-service-waits-')), telemetry = setupTelemetry({ serviceName: 'main-manual-service-waits' })
  const f = clientWaitFixture(), core = f.releases.find(item => item.componentId === 'client-core')!
  const oldCore = f.baselines[1]!.components.find(item => item.release.componentId === 'client-core')!
  const nodes = ['dependent', 'independent', 'later'].map(id => ({ ...f.nodes[0]!, id, userId: 'owner', credentialHash: 'fixture', hostname: id,
    platform: 'linux' as const, health: 'healthy' as const, components: [{ id: core.componentId, type: 'platform' as const, version: oldCore.release.version, health: 'healthy' as const, installation: oldCore.installation }] }))
  const freeze = (nodeId: string, dependent: boolean) => createDeploymentPlan({ candidate: f.c, catalogRevision: 'f'.repeat(64), releases: f.releases,
    baselines: [f.baselines[0]!, { nodeId, role: 'client', components: [oldCore] }], scope: 'client', nodeIds: [nodeId],
    targets: [core, ...(dependent ? [f.releases.find(item => item.componentId === 'feature-client')!] : [])],
    createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
  const executions: StoredDeploymentExecution[] = ['dependent', 'independent'].map(id => {
    const plan = freeze(id, id === 'dependent')
    return { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [] }
  })
  const original = structuredClone(executions.map(item => item.plan)), services: ComponentState[] = f.baselines[0]!.components.map(item => ({
    id: item.release.componentId, version: item.release.version, type: item.release.type!, health: 'healthy', installation: item.installation,
  }))
  const auxiliary = release('auxiliary-server', '1.0.0', [], { sha256: 'd'.repeat(64) })
  const provider = release('feature-server', '1.1.0', [{ componentId: auxiliary.componentId, range: '>=1.0.0 <2.0.0-0' }], { sha256: 'b'.repeat(64) })
  const next = candidate([...f.releases.filter(item => item.componentId !== provider.componentId), provider, auxiliary])
  let selected = f.c, accepted = true
  const current = { nodes, deployments: executions, deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const history = [...f.releases, oldCore.release, provider, auxiliary]
  const controller = createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: root, prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now,
    observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
    mainClientAdmission: async () => ({ candidate: selected, accepted, validationNodeIds: [] }), executionReleases: async () => history,
    catalog: async () => ({ candidate: selected, revision: 'f'.repeat(64), releases: selected.components.map(item => item.release), baselineReleases: history }),
    serverComponents: async () => services, artifact: async () => { throw new Error('unexpected download') }, toolArtifact: async () => { throw new Error('unexpected tool download') },
    artifactUrl: () => 'http://127.0.0.1/fixture', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  const ready = async (nodeId: string, confirmed: boolean) => {
    const execution = executions.find(item => item.plan.hosts.some(host => host.nodeId === nodeId))!, host = execution.plan.hosts.find(host => host.nodeId === nodeId)!
    return controller.receive(nodeId, [{ planId: execution.plan.id, preparationId: execution.hosts.find(item => item.nodeId === nodeId)!.preparationId,
      nodeId, phase: 'ready', confirmed, installations: Object.fromEntries(host.components.map(item => [item.release.componentId, item.baseline])) }])
  }
  try {
    assert.match((await ready('dependent', false)).errors[0]!.error, /local confirmation/)
    await controller.mainHold('acquire', next.id, 'admin')
    for (const node of nodes) assert.deepEqual((await controller.instructions(node.id, services)).instructions, [])
    selected = next; accepted = false
    services.splice(services.findIndex(item => item.id === provider.componentId), 1,
      { id: provider.componentId, type: provider.type!, version: provider.version, health: 'healthy', installation: installation(provider) })
    services.push({ id: auxiliary.componentId, type: auxiliary.type!, version: auxiliary.version, health: 'healthy', installation: installation(auxiliary) })
    await controller.mainHold('release', next.id, 'admin')
    assert.equal((await ready('dependent', true)).errors.length, 0)
    assert.equal((await ready('independent', true)).errors.length, 0)
    assert.deepEqual((await controller.instructions('dependent', services)).instructions, [], 'new candidate acceptance remains mandatory')
    accepted = true
    const actual = services.find(item => item.id === provider.componentId)!, indirect = services.find(item => item.id === auxiliary.componentId)!
    actual.installation!.artifactSha256 = '0'.repeat(64)
    assert.deepEqual((await controller.instructions('dependent', services)).instructions, [], 'compatible versions cannot mask an unverified provider digest')
    actual.installation = installation(provider); actual.health = 'critical'
    assert.deepEqual((await controller.instructions('dependent', services)).instructions, [])
    actual.health = 'healthy'; indirect.installation!.artifactSha256 = '0'.repeat(64)
    assert.deepEqual((await controller.instructions('dependent', services)).instructions, [], 'transitive Service dependencies are checked too')
    assert.match(executions[0]!.error!, /auxiliary-server/)
    const incompatible = release(provider.componentId, '2.0.0', [], { sha256: 'e'.repeat(64) })
    const newConsumer = release('feature-client', '2.0.0', [{ componentId: provider.componentId, range: '>=2.0.0 <3.0.0-0', host: 'service' }], { hostApi: '5' })
    selected = candidate([...next.components.map(item => item.release).filter(item => ![provider.componentId, newConsumer.componentId].includes(item.componentId)), incompatible, newConsumer])
    actual.version = incompatible.version; actual.installation = installation(incompatible)
    assert.deepEqual((await controller.instructions('dependent', services)).instructions, [])
    assert.equal((await controller.instructions('independent', services)).instructions[0]!.action, 'execute', 'an unrelated device progresses while the dependent client waits')
    selected = next; actual.version = provider.version; actual.installation = installation(provider); indirect.installation = installation(auxiliary)
    const later = await controller.preview({ scope: 'client', nodeIds: ['later'], targets: [{ componentId: core.componentId, version: core.version }] }, 'admin')
    assert.ok(later.plan, 'an executing client does not globally block a different device')
    await controller.start(later.id, 'admin', undefined, 'independent')
    assert.equal(current.deployments.at(-1)!.clientPreparationOnly, true)
    const resumed = (await controller.instructions('dependent', services)).instructions[0]!
    assert.equal(resumed.action, 'execute'); assert.equal(resumed.planId, original[0]!.id)
    assert.deepEqual(executions.slice(0, 2).map(item => item.plan), original, 'waiting never rewrites targets, hashes, candidate identity or local confirmation')
    await controller.mainHold('acquire', next.id, 'admin')
    assert.ok((await controller.instructions('dependent', services)).instructions.every(item => item.action === 'query'), 'compatible in-flight clients retain ownership while maintenance suppresses new execution')
    await controller.mainHold('cancel', next.id, 'admin')
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MAIN client preparation fencing persists and queued client waits do not block maintenance', {
  category: 'unit', reason: 'Exercises real controller authorization and a serialized restart, including the existing early-switch capability and durable maintenance fences.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-client-preparation-fence-')), telemetry = setupTelemetry({ serviceName: 'main-client-preparation-fence' })
  const a = release('independent-a', '1.0.0', [], { hostApi: '5' }), b = release('independent-b', '1.0.0', [], { hostApi: '5' }), selected = candidate([a, b])
  const current = { nodes: [{ id: 'client', userId: 'owner', credentialHash: 'fixture', hostname: 'client', platform: 'linux' as const,
    lastSeenAt: new Date().toISOString(), health: 'healthy' as const, components: [] as ComponentState[] }], deployments: [] as StoredDeploymentExecution[],
    deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const make = () => createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: root, prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now,
    observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
    mainClientAdmission: async () => ({ candidate: selected, accepted: false, validationNodeIds: ['client'] }), executionReleases: async () => [a, b],
    catalog: async () => ({ candidate: selected, revision: 'f'.repeat(64), releases: [a, b], baselineReleases: [a, b] }), serverComponents: async () => [],
    artifact: async () => { throw new Error('unexpected download') }, toolArtifact: async () => { throw new Error('unexpected tool download') }, artifactUrl: () => 'http://127.0.0.1/fixture',
    business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  let controller = make()
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [a, b] }, 'admin')
    await controller.start(preview.id, 'admin', undefined, 'independent')
    assert.equal(current.deployments[0]!.clientPreparationOnly, true)
    const instruction = (await controller.instructions('client', [])).instructions[0]!
    assert.equal(instruction.action, 'prepare'); assert.equal(instruction.allowIndependentPreparationSwitch, undefined)
    await controller.close()
    Object.assign(current, JSON.parse(JSON.stringify(current)))
    controller = make()
    const queued: StoredDeploymentPreview = { ...structuredClone(preview), id: 'b'.repeat(64), plan: undefined, childPlanId: undefined, authorizedAt: new Date().toISOString(), switchPolicy: 'independent' }
    current.deploymentPreviews.push(queued)
    await controller.mainHold('acquire', selected.id, 'admin')
    await controller.wake()
    assert.equal(queued.childPlanId, undefined, 'queued client work cannot freeze or start during maintenance')
    assert.deepEqual((await controller.instructions('client', [])).instructions, [])
    await controller.mainHold('release', selected.id, 'admin')
    delete current.deployments[0]!.clientPreparationOnly
    await controller.mainHold('acquire', selected.id, 'admin')
    assert.deepEqual((await controller.instructions('client', [])).instructions, [], 'legacy early-switch tasks with proven independence also pause new preparation')
    await controller.mainHold('cancel', selected.id, 'admin')
    current.deployments[0]!.clientPreparationOnly = true
    queued.desiredTargets.push({ nodeId: 'server', targets: [{ componentId: 'service', version: '1.0.0' }] })
    await assert.rejects(controller.mainHold('acquire', selected.id, 'admin'), /active deployment work/, 'queued Service work still blocks maintenance')
    queued.desiredTargets.pop()
    for (const host of current.deployments[0]!.hosts) host.phase = 'completed'
    current.nodes[0]!.components = [{ id: a.componentId, type: 'feature', version: a.version, health: 'healthy', installation: installation(a) }]
    await controller.wake()
    assert.ok(queued.childPlanId, 'the original queued validation request freezes before acceptance once its predecessor finishes')
    assert.equal(queued.id, 'b'.repeat(64))
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MAIN fixed validation clients prepare and execute before acceptance while ordinary mixed stale and held plans wait', {
  category: 'unit', reason: 'Uses real frozen plans, controller instructions and receipts to prevent candidate acceptance from waiting on its own validation upgrade.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-validation-before-acceptance-')), telemetry = setupTelemetry({ serviceName: 'main-validation-before-acceptance' })
  const f = clientWaitFixture(), core = f.releases.find(item => item.componentId === 'client-core')!, old = f.baselines[1]!.components[0]!
  let selected = f.c, accepted = false, validationNodeIds = ['validation']
  const nodes = ['validation', 'ordinary'].map(id => ({ id, userId: 'owner', credentialHash: 'fixture', hostname: id, platform: 'linux' as const,
    lastSeenAt: new Date().toISOString(), health: 'healthy' as const, components: [{ id: core.componentId, type: 'platform' as const,
      version: old.release.version, health: 'healthy' as const, installation: old.installation }] }))
  const freeze = (ids: string[]) => createDeploymentPlan({ candidate: f.c, catalogRevision: 'f'.repeat(64), releases: f.releases,
    baselines: [f.baselines[0]!, ...ids.map(nodeId => ({ nodeId, role: 'client' as const, components: [old] }))], scope: 'client', nodeIds: ids,
    targets: [core], createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
  const plans = [freeze(['validation']), freeze(['ordinary'])]
  const executions: StoredDeploymentExecution[] = plans.map(plan => ({ ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [], clientPreparationOnly: true }))
  const current = { nodes, deployments: executions, deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const services: ComponentState[] = f.baselines[0]!.components.map(item => ({ id: item.release.componentId, version: item.release.version,
    type: item.release.type!, health: 'healthy', installation: item.installation }))
  const controller = createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: root, prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now,
    observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
    mainClientAdmission: async () => ({ candidate: selected, accepted, validationNodeIds }), executionReleases: async () => [...f.releases, old.release],
    catalog: async () => ({ candidate: selected, revision: 'f'.repeat(64), releases: f.releases, baselineReleases: [...f.releases, old.release] }),
    serverComponents: async () => services, artifact: async () => { throw new Error('unexpected download') }, toolArtifact: async () => { throw new Error('unexpected download') },
    artifactUrl: () => 'http://127.0.0.1/fixture', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    assert.equal((await controller.instructions('validation', services)).instructions[0]!.action, 'prepare')
    assert.deepEqual((await controller.instructions('ordinary', services)).instructions, [])
    validationNodeIds = []
    assert.deepEqual((await controller.instructions('validation', services)).instructions, [], 'missing membership never opens validation')
    validationNodeIds = ['validation']
    const original = executions[0]!
    executions[0] = { ...original, plan: freeze(['validation', 'ordinary']) }
    assert.deepEqual((await controller.instructions('validation', services)).instructions, [], 'mixed plans cannot borrow one validation identity')
    executions[0] = original
    await controller.mainHold('acquire', selected.id, 'admin')
    assert.deepEqual((await controller.instructions('validation', services)).instructions, [], 'maintenance holds validation clients too')
    await controller.mainHold('release', selected.id, 'admin')
    selected = candidate([...f.releases, release('another-server')])
    assert.deepEqual((await controller.instructions('validation', services)).instructions, [], 'validation cannot authorize an old candidate')
    selected = f.c
    const status = original.hosts.find(host => host.nodeId === 'validation')!
    assert.deepEqual((await controller.receive('validation', [{ planId: original.plan.id, preparationId: status.preparationId, nodeId: 'validation',
      phase: 'ready', confirmed: true, installations: { [core.componentId]: old.installation } }])).errors, [])
    assert.equal((await controller.instructions('validation', services)).instructions[0]!.action, 'execute', 'acceptance must not wait on its own validation upgrade')
    assert.deepEqual(original.plan, plans[0], 'resuming keeps the original plan, hashes and confirmation policy')
    accepted = true
    assert.equal((await controller.instructions('ordinary', services)).instructions[0]!.action, 'prepare')
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MAIN batch upgrades clients without old artifact proof and queues only occupied devices', {
  category: 'unit', reason: 'Exercises the automatic server batch and real controller, including immutable per-device queued intent; native installation is outside this test.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-batch-isolation-')), telemetry = setupTelemetry({ serviceName: 'main-batch-isolation' })
  const f = clientWaitFixture(), actor = { userId: 'admin', type: 'session' as const }, core = f.baselines[1]!.components[0]!
  const nextCore = release('client-core', '2.0.0', [], { hostApi: 'component-v1', type: 'platform' })
  const nextReleases = [...f.releases.filter(item => item.componentId !== nextCore.componentId), nextCore], selected = candidate(nextReleases)
  const nodes = ['healthy', 'queued', 'missing-proof', 'offline'].map(id => ({ ...f.nodes[0]!, id, userId: 'owner', credentialHash: 'fixture', hostname: id,
    platform: 'linux' as const, health: id === 'offline' ? 'offline' as const : 'healthy' as const, components: [{ id: core.release.componentId, type: 'platform' as const,
      version: id === 'missing-proof' ? '0.8.0' : core.release.version, health: 'healthy' as const, installation: { ...core.installation, ...(id === 'missing-proof' ? { version: '0.8.0', artifactSha256: undefined } : {}) } }] }))
  const old = createDeploymentPlan({ candidate: f.c, catalogRevision: 'f'.repeat(64), releases: f.releases, baselines: [f.baselines[0]!, { ...f.baselines[1]!, nodeId: 'queued' }],
    scope: 'client', nodeIds: ['queued'], targets: [f.releases.find(item => item.componentId === 'client-core')!], createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
  const predecessor: StoredDeploymentExecution = { ...startDeployment(old, 'independent'), requestId: old.id, serverOperations: [], clientPreparationOnly: true }
  const current = { nodes, deployments: [predecessor], mainRollouts: [] as MainRollout[], deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), readStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const history = [...f.releases, core.release, nextCore]
  let archivedMain = false, candidateEligible = true
  const makeController = () => createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: root, prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now, observe: telemetry.observe,
    runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
    ...(archivedMain ? { mainValidationNodeIds: ['dedicated'] } : { mainClientAdmission: async () => ({ candidate: selected, accepted: true, validationNodeIds: ['dedicated'] }) }),
    executionCandidates: async () => candidateEligible ? [selected, f.c] : [f.c],
    executionReleases: async () => history, catalog: async () => ({ candidate: selected, revision: 'f'.repeat(64), releases: nextReleases, baselineReleases: history }),
    serverComponents: async () => f.baselines[0]!.components.map(item => ({ id: item.release.componentId, version: item.release.version, type: item.release.type!, health: 'healthy', installation: item.installation })),
    artifact: async () => { throw new Error('unexpected download') }, toolArtifact: async () => { throw new Error('unexpected tool download') }, artifactUrl: () => 'http://127.0.0.1/fixture', business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  let controller = makeController()
  const admin = createAdminDeploymentService({ deployments: controller, state, managementGroups: async () => { throw new Error('unexpected groups') } })
  let accepted = true, loseResponse = true
  const make = () => createMainRolloutBatch({ state, candidate: async () => selected, assertAccepted: async () => { if (!accepted) throw new Error('candidate is not accepted') }, validationNodeIds: ['dedicated'], sideValidationNodeIds: [], nodes: async () => nodes,
    original: async () => undefined, findDevice: async (parent, node) => current.deploymentPreviews.find(item => item.selection.mainRolloutParentId === parent && item.selection.nodeIds[0] === node),
    preview: async (selection, actor) => { const result = await admin.preview(selection, actor); if (loseResponse) { loseResponse = false; throw new Error('response lost after preview committed') }; return result },
    start: (id, actor) => admin.start(id, actor, 'independent'), record: admin.record })
  try {
    accepted = false
    await assert.rejects(make()(selected.id, true, actor), /not accepted/); assert.equal(current.mainRollouts.length, 0)
    accepted = true
    await assert.rejects(make()(selected.id, false, actor), /response lost/)
    const result = await make()(selected.id, true, actor)
    assert.equal(result.status, 'pending'); assert.equal(result.started, true)
    const device = (id: string) => result.devices.find(item => item.nodeId === id)!
    assert.equal(device('healthy').status, 'awaiting-confirmation'); assert.equal(device('offline').status, 'deferred-offline')
    assert.equal(device('queued').status, 'queued'); assert.equal(device('missing-proof').status, 'awaiting-confirmation')
    assert.equal(current.deploymentPreviews.length, 4)
    const repair = current.deploymentPreviews.find(item => item.id === device('missing-proof').requestId)!
    assert.equal(history.some(item => item.componentId === 'client-core' && item.version === '0.8.0'), false, 'the selected baseline has no historical catalog record')
    assert.equal(repair.plan!.hosts.find(host => host.nodeId === 'missing-proof')!.components[0]!.baseline!.artifactSha256, undefined)
    assert.deepEqual(repair.isolated, [], 'a selected replacement is not a retained local installation')
    assert.equal(repair.impact!.clients.devices[0]!.status, 'confirmation-required', 'missing history and proof do not turn Core confirmation into a blocked upgrade')
    const queued = current.deploymentPreviews.find(item => item.id === device('queued').requestId)!
    assert.ok(queued.authorizedAt); assert.equal(queued.plan, undefined)
    assert.ok(current.deployments.some(item => item.requestId === device('healthy').requestId))
    assert.ok(current.deployments.some(item => item.requestId === device('missing-proof').requestId))
    nodes.push({ ...structuredClone(nodes[0]!), id: 'later' })
    const repeated = await make()(selected.id, true, actor)
    assert.deepEqual(repeated.devices.map(item => item.requestId), result.devices.map(item => item.requestId)); assert.deepEqual(repeated.nodeIds, result.nodeIds)
    await assert.rejects(make()(selected.id, true, { ...actor, userId: 'other' }), /authorization differs/)
    for (const host of predecessor.hosts) host.phase = 'completed'
    nodes.find(item => item.id === 'queued')!.components[0]!.installation = installation(f.releases.find(item => item.componentId === 'client-core')!)
    nodes.find(item => item.id === 'queued')!.components[0]!.version = f.releases.find(item => item.componentId === 'client-core')!.version
    await controller.close(); Object.assign(current, structuredClone(current)); archivedMain = true; controller = makeController()
    const retainedState = structuredClone(current)
    candidateEligible = false
    await controller.wake()
    assert.match(current.deploymentPreviews.find(item => item.id === queued.id)!.error!, /target was withdrawn/)
    assert.ok(!current.deployments.some(item => item.requestId === queued.id), 'an ineligible historical candidate cannot acquire a new executable plan')
    await controller.close(); Object.assign(current, retainedState); candidateEligible = true; controller = makeController()
    await controller.wake()
    const execution = current.deployments.find(item => item.requestId === queued.id)!
    if (!execution) assert.fail(queued.error ?? 'queued execution did not freeze')
    assert.ok(execution); assert.equal(execution.clientPreparationOnly, true)
    assert.equal(execution.plan.candidateId, selected.id, 'archive MAIN restart retains the original queued candidate identity')
    assert.ok(execution.plan.hosts.filter(host => host.role === 'client').every(host => host.requiresConfirmation))
    assert.ok(execution.plan.hosts.filter(host => host.role === 'server').every(host => host.components.every(item => !item.change)))
    const failed = current.deployments.find(item => item.requestId === device('healthy').requestId)!.hosts.find(host => host.nodeId === 'healthy')!
    const completedWithError = current.deployments.find(item => item.requestId === device('healthy').requestId)!
    failed.phase = 'completed'; completedWithError.error = 'unresolved original request error'
    assert.equal((await make()(selected.id, false, actor)).devices.find(item => item.nodeId === 'healthy')!.status, 'blocked')
    completedWithError.errorHistory = [{ targetNodeId: 'healthy', message: completedWithError.error, observedAt: new Date().toISOString() }]
    assert.match((await make()(selected.id, false, actor)).devices.find(item => item.nodeId === 'healthy')!.error!, /unresolved original/)
    completedWithError.errorHistory[0]!.targetNodeId = 'another-device'
    assert.equal((await make()(selected.id, false, actor)).devices.find(item => item.nodeId === 'healthy')!.status, 'completed', 'other-device errors cannot erase this original receipt')
    delete completedWithError.error; delete completedWithError.errorHistory
    failed.phase = 'rolled-back'; failed.error = 'real device error'
    const final = await make()(selected.id, false, actor)
    assert.equal(final.status, 'failed'); assert.equal(final.devices.find(item => item.nodeId === 'healthy')!.status, 'rolled-back')
    assert.equal(final.devices.find(item => item.nodeId === 'missing-proof')!.status, 'awaiting-confirmation')
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MAIN server no-op completes with unrelated client isolation while selected-host isolation still blocks', {
  category: 'unit', reason: 'Reproduces the production installer follow-up through the real controller and frozen server plan; no native upgrade is simulated.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-server-noop-')), telemetry = setupTelemetry({ serviceName: 'main-server-noop' })
  const f = clientWaitFixture(), provider = f.releases.find(item => item.componentId === 'feature-server')!
  const feature = f.releases.find(item => item.componentId === 'feature-client')!
  const local: ComponentState = { id: feature.componentId, type: 'feature', version: feature.version, health: 'healthy',
    installation: { ...installation(feature), artifactSha256: undefined }, dependencies: feature.dependencies }
  const services: ComponentState[] = [{ id: provider.componentId, type: 'feature', version: provider.version, health: 'healthy',
    installation: installation(provider), dependencies: provider.dependencies }]
  const current = { nodes: [{ id: 'ordinary', userId: 'owner', credentialHash: 'fixture', hostname: 'ordinary', platform: 'linux' as const,
    health: 'healthy' as const, lastSeenAt: new Date().toISOString(), components: [local] }], deployments: [] as StoredDeploymentExecution[],
    deploymentPreviews: [] as StoredDeploymentPreview[], deploymentReleaseSnapshots: [], deploymentAuditRecords: [] }
  const oldPlan = createDeploymentPlan({ candidate: f.c, catalogRevision: 'f'.repeat(64), releases: f.releases, baselines: f.baselines,
    scope: 'client', nodeIds: ['client'], targets: [f.releases.find(item => item.componentId === 'client-core')!], createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
  const oldExecution: StoredDeploymentExecution = { ...startDeployment(oldPlan), requestId: oldPlan.id, serverOperations: [] }
  for (const host of oldExecution.hosts) host.phase = host.nodeId === 'server' ? 'completed' : 'switching'
  current.deployments.push(oldExecution)
  const state = { current, withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  const controller = createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: root, prepareTimeoutMs: 60_000, offlineAfterMs: 30_000, now: Date.now,
    observe: telemetry.observe, runAdvance: async () => {}, allowAutoConfirmCore: false, mainInstance: true,
    mainClientAdmission: async () => ({ candidate: f.c, accepted: false, validationNodeIds: ['dedicated'] }),
    executionReleases: async references => { if (references?.some(item => item.componentId === 'client-core')) throw new Error('retained client registry unavailable'); return f.releases },
    catalog: async () => ({ candidate: f.c, revision: 'f'.repeat(64), releases: f.releases, baselineReleases: f.releases }),
    serverComponents: async () => services, artifact: async () => { throw new Error('no-op must not download artifacts') },
    toolArtifact: async () => { throw new Error('no-op must not download tools') }, artifactUrl: () => 'http://127.0.0.1/fixture',
    business: {}, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed' })
  try {
    const before = structuredClone(current.nodes)
    const preview = await controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'admin')
    assert.deepEqual(preview.isolated, [], 'server inspection excludes unrelated client installation metadata')
    assert.deepEqual(preview.plan!.hosts.map(host => host.nodeId), ['server'])
    assert.equal(preview.plan!.hosts.flatMap(host => host.components.filter(item => item.change)).length, 0)
    const started = await controller.start(preview.id, 'admin')
    await controller.wake()
    const execution = current.deployments.find(item => item.requestId === preview.id)!
    assert.equal(started.childPlanId, preview.plan!.id)
    assert.deepEqual(execution.hosts.map(host => [host.nodeId, host.phase]), [['server', 'completed']])
    assert.deepEqual(execution.serverOperations, [])
    assert.deepEqual(current.nodes, before, 'unselected personal devices remain unchanged')
    assert.equal((await controller.start(preview.id, 'admin')).childPlanId, started.childPlanId)
    assert.equal(current.deployments.length, 2, 'recovery reuses the original server request and retains the old client task')
    assert.equal(oldExecution.plan.id, oldPlan.id)
    assert.equal(oldExecution.hosts.find(item => item.nodeId === 'client')!.phase, 'switching')
    assert.match(oldExecution.error!, /client release eligibility could not be verified/, 'unavailable client history is explicitly recorded independently')
    const selectedLocal = { ...structuredClone(local), id: 'local-server', dependencies: [] }
    services.push(selectedLocal)
    await assert.rejects(controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'admin'), /main cannot retain unproved installations: server/)
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
