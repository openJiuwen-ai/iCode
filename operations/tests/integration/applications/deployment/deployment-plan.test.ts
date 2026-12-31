// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createProductRelease } from '../../../../../engineering/release/src/product-release.js'
import { createMainClientUpdateBatch, type MainRollout } from '../../../../applications/deployment/src/main-rollout-batch.js'
import { createClientUpdateDelivery } from '../../../../applications/deployment/src/delivery/client-update-delivery.js'
import { fixtureCurrentMainCandidate, fixtureMainCandidate, fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'
import { deploymentHealthImpact } from '../../../../../framework/client/integrations/control/src/deployment-health.js'
import { mainClientConfirmationPlanId, upgradeMainClientComponents, type MainClientControl, type MainClientState } from '../../../../applications/deployment/src/main-client-upgrade.js'
import { deploymentStatus } from '../../../../applications/deployment/src/delivery/deployment-archive.js'
import { CliRegistry } from '../../../../../framework/shared/cli/cli-registry.js'
import { registerControlCommands } from '../../../../../console/src/cli/commands.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { initializeClientStages, activeClientStage, clientStageInstruction, synchronizeClientStages } from '../../../../applications/deployment/src/delivery/client-upgrade-stages.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import assert from 'node:assert/strict'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { DeploymentBaseline, FrozenDeploymentPlan, HostPlanReceipt } from '../../../../applications/deployment/contracts/deployment-plan.js'
import { analyzeDeploymentPlan, createDeploymentPlan, deploymentPlanId, hostPreparationId, hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import { cancelUnstartedClientsAfterServerFailure, deploymentInstruction, deploymentServiceRequirements, receiveDeploymentReceipt, recordDeploymentError, startDeployment, supersedeDeploymentHost, withdrawDeployment } from '../../../../applications/deployment/src/delivery/deployment-execution.js'
import { computePreviewImpact } from '../../../../applications/deployment/src/delivery/deployment-analysis.js'
import { createDeploymentController, serviceConsumers, deploymentBaselineNodes, reconcileStoredDeploymentError, snapshotActiveServerDeployments, verifyDeploymentReconciliationState } from "../../../../applications/deployment/src/delivery/deployment-controller.js";
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import { assertArchivedClient, retainValidationInventory, completeArchivedClient, bootstrapValidationPlatform, validateEnvironment, waitForValidationClient } from '../../../../applications/deployment/environment-validation.js'
import type { ClientUpdateResult } from '../../../../applications/deployment/contracts/client-update.js'
import { releaseMetadataSha256 } from '../../../../../engineering/release/src/release-combination.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { mainTaskJournal } from '../../../../applications/deployment/src/main-task-journal.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createControlCatalog } from '../../../../applications/deployment/src/catalog.js'
import { admitProtocolOneClientUpdate } from '../../../../applications/deployment/src/delivery/deployment-client-admission.js'
import { assertClientVersionCompatibility } from '../../../../applications/deployment/src/delivery/client-version-compatibility.js'
import { checkedInstallArtifact } from '../../../../../framework/client/installation/src/install-plan.js'
import { baseUpdatePlanId, checkedBaseUpdatePlan } from '../../../../../framework/client/updates/src/base-update-plan.js'
import { signedArchiveUrl, verifyArchiveUrl } from '../../../../../engineering/release/src/artifact-archive.js'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'

const at = '2026-09-16T00:00:00.000Z', deadline = '2026-09-16T00:01:00.000Z'

caseTest('MCP resource deployment requires the distribution-capable Service before or with the client', {
  category: 'unit', reason: 'Use historical releases only as old baselines and the authored versions as deployment targets. The local updater does not check cross-host dependencies.',
}, async () => {
  const resource = JSON.parse(await readFile(new URL('../../../../../business/domain/agent-resources/manifest.json', import.meta.url), 'utf8')).client
  const versions = JSON.parse(await readFile(new URL('../../../../../engineering/release/versions.json', import.meta.url), 'utf8')).components as Record<string, string>
  const fixture = JSON.parse(await readFile(new URL('../../../../../business/tests/integration/agent-management/fixtures/resource-provider-compatibility.json', import.meta.url), 'utf8'))
  const history = fixture.releaseProfiles as Array<{ sourceCommit: string; versions: Record<string, string> }>
  const dependency = resource.dependencies.find((item: { componentId: string }) => item.componentId === 'agent-resources-server')
  assert.ok(dependency)
  assert.ok(history.some(row => row.sourceCommit === fixture.preMcpResource.sourceCommit))
  const service = (version: string) => fixtureRelease(dependency.componentId, version, [], { hostApi: 'server-v4' })
  const installed = (release: ReleaseManifest) => ({ release, installation: { enabled: true, version: release.version, digest: release.sha256, artifactSha256: release.sha256 } })
  for (const previous of history) for (const suffix of ['', '-test.1']) {
    const oldService = service(previous.versions[dependency.componentId]! + suffix)
    const newService = service(versions[dependency.componentId]! + suffix)
    const baseline = previous.sourceCommit === fixture.preMcpResource.sourceCommit ? fixture.preMcpResource : fixture.previousResource
    const oldClient = fixtureRelease(resource.id, baseline.version + suffix, [], { hostApi: resource.hostApi })
    const newClient = fixtureRelease(resource.id, versions[resource.id]! + suffix, [dependency], { hostApi: resource.hostApi })
    const server = { nodeId: 'server', role: 'server' as const, components: [installed(oldService)] }
    const upgraded = { ...server, components: [installed(newService)] }
    const client = { nodeId: 'client', role: 'client' as const, components: [installed(oldClient)] }
    const input = { catalogRevision: 'a'.repeat(64), createdBy: 'compatibility-test', createdAt: at, prepareTimeoutMs: 60_000,
      releases: [oldService, newService, oldClient, newClient], targets: [newClient], nodeIds: ['client'], baselines: [server, client] }
    assert.throws(() => createDeploymentPlan(input), /agent-resources-server/, `旧资源服务 ${oldService.version} 不能与新客户端混装`)
    assert.doesNotThrow(() => createDeploymentPlan({ ...input, targets: [newClient, newService] }))
    assert.doesNotThrow(() => createDeploymentPlan({ ...input, targets: [newService] }))
    assert.doesNotThrow(() => createDeploymentPlan({ ...input, baselines: [upgraded, client] }))
    const versionPlan = createDeploymentPlan({ ...input, scope: 'client', clientValidationMode: 'version' })
    const nodes = [{ id: 'client', components: [{ id: oldClient.componentId, type: 'feature' as const,
      version: oldClient.version, health: 'healthy' as const, installation: installed(oldClient).installation }] }]
    assert.throws(() => assertClientVersionCompatibility(versionPlan, nodes, input.releases, server, []), /agent-resources-server/)
    assert.doesNotThrow(() => assertClientVersionCompatibility(versionPlan, nodes, input.releases, upgraded, []))
  }
})

caseTest('MAIN client adapter consumes the real CLI compact offline status before full original completion', { category: 'unit', reason: 'Runs production CLI wait over controlled HTTP with production deploymentStatus projection. A mocked full execution concealed the actual compact deferred-offline wire contract.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'main-compact-wait-'))
  const core = fixtureRelease('client-core', '2.0.0', [], { type: 'platform', hostApi: 'component-v1' }), candidate = fixtureMainCandidate([core])
  const targets = [{ componentId: core.componentId, version: core.version }]
  const plan = createDeploymentPlan({ candidate, releases: [core], catalogRevision: 'f'.repeat(64), scope: 'client', nodeIds: ['dedicated'], targets,
    autoConfirmCore: true, baselines: [{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'dedicated', role: 'client', components: [] }],
    createdBy: 'admin', createdAt: new Date().toISOString(), prepareTimeoutMs: 60_000 })
  const preview: StoredDeploymentPreview = { id: plan.id, plan, candidateId: candidate.id, createdBy: plan.createdBy, createdAt: plan.createdAt,
    catalogRevision: plan.catalogRevision, releaseSnapshotId: 'a'.repeat(64), selection: { scope: 'client', nodeIds: ['dedicated'], targets, autoConfirmCore: true },
    hostTargets: [], desiredTargets: [], predecessorIds: [], predecessorHosts: [] }
  const completed: StoredDeploymentExecution = { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [] }
  completed.hosts.forEach(host => { host.phase = 'completed' })
  const pending = structuredClone(completed); pending.hosts.find(host => host.nodeId === 'dedicated')!.phase = 'switching'
  const actual: MainClientState = { id: 'dedicated', health: 'healthy', lastSeenAt: new Date().toISOString(), components: [{ id: core.componentId,
    type: 'platform', version: core.version, health: 'healthy', installation: { enabled: true, version: core.version, digest: core.sha256, artifactSha256: core.sha256 } }] }
  const node = { ...actual, components: actual.components.map(item => ({ ...item, version: '1.0.0', installation: { ...item.installation!, version: '1.0.0' } })) }
  const saved = new Map<string, unknown>(), commands: string[][] = [], requests: string[] = [], failures: unknown[] = []
  let statuses = 0, reads = 0
  const server = createServer((request, response) => {
    try {
      requests.push(request.url!)
      const value = request.url === `/api/deployments/${plan.id}/status`
        ? deploymentStatus({ deployments: [++statuses === 1 ? pending : completed], deploymentPreviews: [preview] }, plan.id)
        : request.url === '/api/nodes' ? [{ ...node, health: 'offline' }]
          : request.url === `/api/deployments/${plan.id}/record` ? { preview, execution: completed } : undefined
      if (!value || request.method !== 'GET') throw Error('unexpected CLI fixture request')
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    } catch (error) { failures.push(error); response.writeHead(500).end() }
  })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const config = join(root, 'control.json'), address = server.address() as import('node:net').AddressInfo
    await writeFile(config, JSON.stringify({ current: 'fixture', contexts: { fixture: { server: `http://127.0.0.1:${address.port}/`, environment: 'main', accessToken: 'fixture-only' } } }), { mode: 0o600 })
    const cli = new CliRegistry(); await registerControlCommands(cli, config)
    const control: MainClientControl = {
      async command<T>(args: string[]) {
        commands.push(args)
        if (args[1] !== 'wait') return { exitCode: 0, value: (args[1] === 'preview' ? preview : completed) as T }
        const result = await cli.run([...args, '--json'], 'icode-teams-control')
        assert.equal(result.exitCode, 0)
        return { exitCode: 0, value: result.value as T }
      },
      async request<T>() { reads++; assert.equal(statuses, 2, 'offline cannot authorize final installed-state verification'); return [actual] as T },
    }
    const result = await upgradeMainClientComponents({ candidate, node, control, save: async (name, value) => { saved.set(name, value) } })
    assert.equal(result.deploymentId, plan.id); assert.equal(result.status, 'completed'); assert.equal(reads, 1)
    const deferred = [...saved].find(([name]) => name.startsWith('wait-offline-'))![1] as { execution: { plan: { hosts: unknown[] } } }
    assert.ok(deferred)
    assert.equal(Object.hasOwn(deferred.execution.plan.hosts[0]!, 'components'), false, 'exercise the real compact status, not a full-plan mock')
    assert.deepEqual(saved.get('execution'), completed)
    assert.equal(commands.filter(args => args[1] === 'preview').length, 1); assert.equal(commands.filter(args => args[1] === 'start').length, 1)
    assert.equal(requests.filter(path => path.endsWith('/record')).length, 1)
    assert.deepEqual(failures, [])
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
})

caseTest('validation readiness waits for fresh healthy facts without replaying business or accepting another installation', {
  category: 'unit', reason: 'Reproduces the transient unhealthy Fleet observation after MAIN restart/login; exact-version acceptance remains independent of readiness.',
}, async () => {
  const core = { ...release('client-core', '2.0.0'), hostApi: 'component-v1', type: 'platform' as const }
  const node = { id: 'dedicated', health: 'healthy', lastSeenAt: new Date().toISOString(), components: [{ id: core.componentId, type: 'platform' as const, version: core.version,
    health: 'healthy' as const, installation: { enabled: true, version: core.version, digest: core.sha256, artifactSha256: core.sha256 } }] }
  const states = [{ ...node, lastSeenAt: new Date(Date.now() - 120_000).toISOString() }, { ...node, health: 'pending' }, node]
  let reads = 0
  const reader = { async request<T>(path: string) { assert.equal(path, '/api/nodes'); return [states[Math.min(reads++, states.length - 1)]!] as T } }
  assert.deepEqual(await waitForValidationClient(node.id, reader, { pollIntervalMs: 0 }), node)
  assert.equal(reads, 3)
  for (const health of ['critical', 'pending']) {
    const transitional = { ...node, health }, control = { async request<T>() { return [transitional] as T } }
    assert.deepEqual(await waitForValidationClient(node.id, control, { readiness: 'online', timeoutMs: 0 }), transitional)
    await assert.rejects(waitForValidationClient(node.id, control, { timeoutMs: 0 }), /offline or unhealthy/)
    assert.throws(() => assertArchivedClient([core], transitional), /offline or unhealthy/)
  }
  for (const unavailable of [{ ...node, health: 'offline' }, { ...node, health: 'critical', lastSeenAt: new Date(Date.now() - 120_000).toISOString() }]) {
    await assert.rejects(waitForValidationClient(node.id, { async request<T>() { return [unavailable] as T } }, { readiness: 'online', timeoutMs: 0 }), /offline/)
  }
  await assert.rejects(waitForValidationClient(node.id, { async request<T>() { return [{ ...node, lastSeenAt: 'invalid' }] as T } }, { readiness: 'online', timeoutMs: 0 }), /heartbeat is invalid/)
  await assert.rejects(waitForValidationClient(node.id, { async request<T>() { return [{ ...node, health: 'offline' }] as T } }, { timeoutMs: 0 }), /offline or unhealthy/)
  await assert.rejects(waitForValidationClient(node.id, { async request<T>() { return [] as T } }), /is missing/)
  const failure = new Error('Control transport failed')
  await assert.rejects(waitForValidationClient(node.id, { async request<T>(): Promise<T> { throw failure } }), error => error === failure)
  const preview: ClientUpdateResult = { id: 'a'.repeat(64), ownerUserId: 'fixture-admin', createdAt: '2026-01-01T00:00:00.000Z', releaseSnapshotId: 'b'.repeat(64), catalogRevision: 'c'.repeat(64), outcome: 'prepared',
    selection: { requestKey: 'd'.repeat(64), requestExpiresAt: '2026-12-01T00:00:00Z', nodeIds: [node.id], targets: [{ componentId: core.componentId, version: core.version }], validation: true },
    releases: [{ componentId: core.componentId, version: core.version, sha256: core.sha256, metadataSha256: releaseMetadataSha256(core) }],
    devices: [{ nodeId: node.id, status: 'applied', targetId: 'e'.repeat(64), revision: 1 }] }
  const wrong = structuredClone(node); wrong.components[0]!.installation.artifactSha256 = '0'.repeat(64)
  await assert.rejects(completeArchivedClient([core], node.id, preview, {
    async request<T>() { return [wrong] as T }, async command<T>(): Promise<{ exitCode: 0; value: T }> { throw new Error('completed target must not be restarted') },
  }), /installation differs/)
})

caseTest('environment validation upgrades an online incompatible client and resumes its original healthy receipt', {
  category: 'harness', reason: 'Runs the real validation entry, pinned CLI process adapter, durable request and explicit restart acknowledgement against isolated command fixtures; no native installation or business Trace is simulated.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'validation-incompatible-'))
  try {
    const cli = join(root, 'control.cjs'), stateFile = join(root, 'state.json'), restart = join(root, 'restart.cjs')
    await writeFile(cli, `const fs = require('node:fs'), file = process.env.ICODE_TEAMS_CONTROL_CONFIG, state = JSON.parse(fs.readFileSync(file, 'utf8')), args = process.argv.slice(2);
const argument = name => args[args.indexOf(name) + 1]; state.calls.push(args); let value;
switch (args.slice(0, 2).join(' ')) {
  case 'server identity': value = { purpose: 'dev', channel: 'test', origin: 'https://validation.example' }; break;
  case 'server overview': value = { components: state.server }; break;
  case 'plugins policy': value = { disabled: [], config: {} }; break;
  case 'clients list': state.node.lastSeenAt = new Date().toISOString(); value = [state.node]; break;
  case 'deployments show': value = { execution: state.execution }; break;
  case 'deployments client-update-preview':
    if (argument('--clients') !== state.node.id || !args.includes('--validation')) throw Error('wrong dedicated target');
    state.preUpgradeHealth = state.node.health;
    value = state.preview = { ...state.preview, selection: { validation: true, nodeIds: [state.node.id], targets: argument('--targets').split(',').map(item => { const [componentId, version] = item.split('@'); return { componentId, version }; }), requestKey: argument('--request-key'), requestExpiresAt: argument('--request-expires-at') } }; break;
  case 'deployments client-update':
    if (argument('--id') !== state.preview.id) throw Error('replacement target');
    if (args.includes('--start') && !state.preview.authorizedAt) { state.authorizations++; state.preview.authorizedAt = new Date().toISOString(); }
    value = { ...state.preview, outcome: 'prepared', devices: [{ nodeId: state.node.id, status: state.restarts ? 'applied' : 'prepared', targetId: 'e'.repeat(64), revision: 1 }] }; break;
  default: throw Error('unexpected command');
}
fs.writeFileSync(file, JSON.stringify(state)); console.log(JSON.stringify(value));`)
    const selected = fixtureCurrentMainCandidate([
      fixtureRelease('control-cli', '1.0.0', [], { hostApi: 'operator-cli-v1', sha256: sha256(await readFile(cli)) }),
      fixtureRelease('client-core', '2.0.0', [], { hostApi: 'component-v1', type: 'platform', clientUpdateProtocol: 1 }),
      fixtureRelease('team-groups', '2.0.0', [{ componentId: 'team-groups-server', host: 'service', range: '>=2.0.0 <3.0.0-0' }], { hostApi: '5' }),
      fixtureRelease('team-groups-server', '2.0.0'),
    ], [], 'catalog').components.map(item => item.release)
    const installation = (r: ReleaseManifest) => ({ enabled: true, version: r.version, digest: r.sha256, artifactSha256: r.sha256 })
    const server = selected.filter(r => r.hostApi === 'server-host-v1' || r.componentId === 'team-groups-server')
    const plan = createDeploymentPlan({ catalogRevision: 'c'.repeat(64), createdBy: 'fixture', createdAt: at, prepareTimeoutMs: 60_000,
      releases: selected, scope: 'server', nodeIds: [], targets: server, baselines: [{ nodeId: 'server', role: 'server', components: server.map(release => ({ release, installation: installation(release) })) }] })
    const execution: StoredDeploymentExecution = { ...startDeployment(plan), requestId: plan.id, serverOperations: [] }
    for (const host of execution.hosts) host.phase = 'completed'
    const clients = selected.filter(r => ['client-core', 'team-groups'].includes(r.componentId))
    const components = clients.map(r => ({ id: r.componentId, type: r.type!, version: r.version, health: 'healthy', installation: installation(r) }))
    await writeFile(stateFile, JSON.stringify({ calls: [], restarts: 0, authorizations: 0, execution, server: server.map(r => ({ id: r.componentId, version: r.version, health: 'healthy', installation: installation(r) })),
      node: { id: 'dedicated', health: 'critical', clientUpdateProtocol: 1, components: components.map(item => ({ ...item, version: '1.0.0', health: item.id === 'team-groups' ? 'critical' : 'healthy', installation: { ...item.installation, version: '1.0.0', artifactSha256: '0'.repeat(64) } })) },
      preview: { id: 'a'.repeat(64), releaseSnapshotId: 'b'.repeat(64), catalogRevision: 'c'.repeat(64), outcome: 'preview',
        releases: clients.map(r => ({ componentId: r.componentId, version: r.version, sha256: r.sha256, metadataSha256: releaseMetadataSha256(r) })), devices: [{ nodeId: 'dedicated', status: 'preview' }] } }))
    await writeFile(restart, `const fs = require('node:fs'), file = process.argv[2], state = JSON.parse(fs.readFileSync(file, 'utf8'));
if (process.env.ICODE_VALIDATION_NODE_ID !== state.node.id || process.env.ICODE_VALIDATION_TARGET_ID !== 'e'.repeat(64)) throw Error('wrong restart target');
state.restarts++; state.node.health = 'healthy'; state.node.components = ${JSON.stringify(components)};
fs.writeFileSync(file, JSON.stringify(state)); console.log(JSON.stringify({ accepted: true, nodeId: state.node.id, targetId: process.env.ICODE_VALIDATION_TARGET_ID }));`)
    const input = join(root, 'input.json'), releasesFile = join(root, 'releases.json'), output = join(root, 'validation')
    await writeFile(input, JSON.stringify({ testClient: { nodeId: 'dedicated', origin: 'https://validation.example' }, controlCli: cli, controlConfig: stateFile, context: 'test', clientRestartCommand: { executable: process.execPath, args: [restart, stateFile] } }), { mode: 0o600 })
    await writeFile(releasesFile, JSON.stringify(selected), { mode: 0o600 })
    await writeFile(`${releasesFile}.products.json`, '{}', { mode: 0o600 })
    const first = await validateEnvironment('client', releasesFile, input, plan.id, output)
    assert.equal(first.status, 'verified'); assert.equal('outcome' in first && first.outcome, 'completed')
    assert.deepEqual(await validateEnvironment('client', releasesFile, input, plan.id, output), first)
    const state = JSON.parse(await readFile(stateFile, 'utf8'))
    assert.equal(state.preUpgradeHealth, 'critical'); assert.equal(state.restarts, 1)
    assert.equal(state.calls.filter((args: string[]) => args[1] === 'client-update-preview').length, 1)
    assert.equal(state.authorizations, 1)
    assertArchivedClient(selected, { ...state.node, lastSeenAt: new Date().toISOString() })
    const staleCli = join(root, 'stale-cli.cjs'); await writeFile(staleCli, 'module.exports = {}\n', { mode: 0o600 })
    const staleInput = join(root, 'stale-input.json')
    await writeFile(staleInput, JSON.stringify({ testClient: { nodeId: 'dedicated', origin: 'https://validation.example' }, controlCli: staleCli, controlConfig: stateFile, context: 'test', clientRestartCommand: { executable: process.execPath, args: [restart, stateFile] } }), { mode: 0o600 })
    await assert.rejects(validateEnvironment('client', releasesFile, staleInput, plan.id, join(root, 'standalone-stale', 'client')), /frozen published Control CLI/)
    const taskRoot = join(root, 'prepared-task'), prefix = join(root, 'cli-prefix'), payloadDir = join(prefix, 'node_modules/@icode-teams/component-control-cli/payload')
    await mkdir(join(taskRoot, 'prepared'), { recursive: true, mode: 0o700 }); await mkdir(payloadDir, { recursive: true })
    await writeFile(join(payloadDir, 'icode-teams-control.js'), await readFile(cli), { mode: 0o600 })
    await writeFile(join(taskRoot, 'prepared/compiled.json'), JSON.stringify({ controlCli: { prefix } }), { mode: 0o600 })
    const resolvedFromPrepared = await validateEnvironment('client', releasesFile, staleInput, plan.id, join(taskRoot, 'client-validation'))
    assert.equal(resolvedFromPrepared.status, 'verified', 'prepared task Control CLI overrides stale static host configuration when sha256 matches frozen selection')
    const testClient = { nodeId: 'dedicated', origin: 'https://validation.example' }
    const inventory = await retainValidationInventory(join(root, 'oss-inventory'), selected, {}, { ...testClient, deploymentId: plan.id }, clients)
    const config = join(root, 'oss.json')
    await writeFile(config, JSON.stringify({ controlCli: cli, controlConfig: stateFile, context: 'test', testClient, testEdition: 'oss' }), { mode: 0o600 })
    const validate = (name: string) => validateEnvironment('client', inventory.releasesFile, config, plan.id, join(root, name))
    state.preview.devices[0].status = 'already-target'
    delete state.preview.authorizedAt
    state.node.components.find((item: ComponentState) => item.id === 'team-groups').installation.enabled = false
    await writeFile(stateFile, JSON.stringify(state))
    await assert.rejects(validate('missing-device'), /requires the dedicated validation device/)
    state.node.components = components
    await writeFile(stateFile, JSON.stringify(state))
    const current = await validate('current')
    assert.equal('outcome' in current && current.outcome, 'already-target')
    const verified = JSON.parse(await readFile(stateFile, 'utf8'))
    assert.equal(verified.restarts, state.restarts)
    assert.equal(verified.authorizations, state.authorizations)
    verified.node.components.push({ ...components[1], id: 'outside-edition' })
    await writeFile(stateFile, JSON.stringify(verified))
    await assert.rejects(validate('current'), /inventory differs/)
    assert.equal(JSON.parse(await readFile(join(root, 'current/result.json'), 'utf8')).status, 'failed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('retained deployment eligibility reads only exact release identities and still honors withdrawals', {
  category: 'unit', reason: 'Unrelated historical manifests must not be loaded for each heartbeat; selected corrupt metadata and fresh withdrawals must remain visible.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'eligibility-catalog-'))
  const selected = fixtureRelease('mechanism', '2.0.0', [], { hostApi: '5' })
  const captured: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: 'b'.repeat(64), platform: {}, bootstrap: {}, features: {}, combinations: {}, releases: { mechanism: { '2.0.0': selected } } }
  let remote: ReleaseCatalogSnapshot | undefined
  const exported: string[] = []
  const unexpected = async (): Promise<never> => { throw new Error('unexpected artifact export') }
  const catalog = createControlCatalog({ options: {}, releaseDir: root, deploymentEnvironment: 'test',
    remoteCatalog: async () => remote, businessIdentity: unexpected,
    artifacts: { signedDownloadsAvailable: true, toolArchiveConfigured: false,
      signArtifactUrl: digest => `http://localhost/artifacts/${digest}`, npmExport: unexpected, npmDownload: unexpected, exportTool: unexpected,
      archiveArtifact: async (file, digest) => { assert(digest); exported.push(file); return { url: `http://localhost/artifacts/${digest}`, file, digest } } } })
  const references = [{ componentId: selected.componentId, version: selected.version }]
  try {
    for (const version of ['1.0.0', '2.0.0']) await mkdir(join(root, 'mechanism', version), { recursive: true })
    await writeFile(join(root, 'mechanism', '1.0.0', 'manifest.json'), '{unrelated invalid historical manifest')
    await writeFile(join(root, 'mechanism', '2.0.0', 'manifest.json'), JSON.stringify(selected))
    assert.deepEqual((await catalog.listReleases(undefined, undefined, references)).map(item => item.version), ['2.0.0'])
    assert.equal(exported.length, 1)
    assert.deepEqual(await catalog.listReleases(undefined, undefined, []), [])
    await assert.rejects(catalog.listReleases(), /JSON|property name/)
    remote = captured
    Object.defineProperty(captured.releases.mechanism!, '1.0.0', { enumerable: true, get() { throw new Error('unrelated historical manifest was read') } })
    assert.deepEqual((await catalog.listReleases(undefined, captured, references)).map(item => item.version), ['2.0.0'])
    captured.withdrawn = [{ channel: 'test', componentId: 'mechanism', version: '2.0.0', reason: 'withdrawn by test', at }]
    assert.deepEqual(await catalog.listReleases(undefined, captured, references), [])
    captured.withdrawn = []
    captured.releases.mechanism!['2.0.0'] = { ...selected, sha256: '' }
    await assert.rejects(catalog.listReleases(undefined, captured, references))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('explicit legacy validation upgrades all six platform artifacts and resumes the original public deployment', {
  category: 'unit', reason: 'Composes actual catalog signed URL projection, immutable platform planning and the bootstrap adapter; covers all six members, incompatible retained business health, frozen metadata tampering, durable request reuse and terminal failure guards.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'validation-platform-')), journal = await mainTaskJournal(root)
  const platform = (id: string, version: string): ReleaseManifest => ({
    ...fixtureRelease(id, version, [], { type: 'platform', hostApi: 'component-v1', sha256: sha256(Buffer.from(`${id}@${version}`)) }),
    publicationExtension: { owner: 'platform', nested: { artifact: 'immutable-extension.json' } },
  } as ReleaseManifest)
  const targets = clientPlatformIds.map(id => platform(id, '2.0.0')), old = clientPlatformIds.map(id => platform(id, '1.0.0')), retained = fixtureRelease('retained-business', '1.0.0', [], { hostApi: '5' })
  const captured: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: 'b'.repeat(64), platform: {}, bootstrap: {}, features: {}, combinations: {}, releases: {} }
  for (const item of [...old, ...targets, retained]) (captured.releases[item.componentId] ??= {})[item.version] = item
  const signingKey = 'S'.repeat(43), signedAt = Date.parse(at)
  const unexpected = async (): Promise<never> => { throw new Error('bootstrap metadata projection must not export or download artifacts') }
  const catalog = createControlCatalog({ options: {}, releaseDir: root, deploymentEnvironment: 'test', npmRegistry: { registry: targets[0]!.npmArtifact!.registry },
    remoteCatalog: async () => captured, businessIdentity: unexpected,
    artifacts: { signedDownloadsAvailable: true, toolArchiveConfigured: false,
      signArtifactUrl: digest => signedArchiveUrl('https://main.example', signingKey, `/artifacts/sha256/${digest}`, signedAt),
      npmExport: unexpected, npmDownload: unexpected, archiveArtifact: unexpected, exportTool: unexpected } })
  const projected = await catalog.listReleases(undefined, captured)
  const transported = (r: ReleaseManifest) => projected.find(item => item.componentId === r.componentId && item.version === r.version)!
  for (const frozen of targets) {
    const actual = transported(frozen)
    assert.equal(verifyArchiveUrl(new URL(actual.artifact), signingKey, signedAt), true)
    assert.notEqual(releaseMetadataSha256(actual), releaseMetadataSha256(frozen), 'real catalog transport projection changes the full-JSON metadata hash')
    assert.deepEqual({ ...actual, artifact: frozen.artifact }, frozen, 'only the top-level artifact URL is projected')
  }
  const installation = (r: ReleaseManifest) => ({ enabled: true, version: r.version, digest: r.sha256, artifactSha256: r.sha256 })
  const plan = createDeploymentPlan({ catalogRevision: 'b'.repeat(64), createdBy: 'admin', createdAt: at, prepareTimeoutMs: 60_000,
    releases: projected, nodeIds: ['dedicated'], scope: 'client', autoConfirmCore: true, targets: targets.map(transported),
    baselines: [{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'dedicated', role: 'client', platform: 'linux', components: [...old, retained].map(release => ({ release: transported(release), installation: installation(release) })) }] })
  const node = { id: 'dedicated', health: 'critical', clientUpdateProtocol: 1 as const, lastSeenAt: new Date().toISOString(),
    components: [...targets, retained].map(r => ({ id: r.componentId, type: r.type!, version: r.version,
      health: r.componentId === retained.componentId ? 'critical' as const : 'healthy' as const, installation: installation(r) })) }
  let preview: StoredDeploymentPreview, execution: StoredDeploymentExecution | undefined, previews = 0, starts = 0, waits = 0
  const control = {
    async request<T>(path: string) {
      if (path === '/api/nodes') return [node] as T
      assert.equal(path, `/api/deployments/${plan.id}/record`)
      return { preview, execution } as T
    },
    async command<T>(args: string[]): Promise<{ exitCode: 0 | 4; value: T }> {
      if (args[1] === 'preview') {
        previews++
        const request = (await journal.read<{ key: string; expiresAt: string }>('legacy-platform-request'))!
        assert.ok(args.includes('--auto-confirm-core')); assert.equal(args[args.indexOf('--request-key') + 1], request.key)
        assert.deepEqual(new Set(args[args.indexOf('--targets') + 1]!.split(',')), new Set(targets.map(r => `${r.componentId}@${r.version}`)))
        const selection = { scope: 'client' as const, nodeIds: [node.id], targets: targets.map(({ componentId, version }) => ({ componentId, version })), autoConfirmCore: true, requestKey: request.key, requestExpiresAt: request.expiresAt }
        preview = { id: plan.id, createdBy: 'admin', createdAt: at, catalogRevision: plan.catalogRevision, releaseSnapshotId: 'c'.repeat(64),
          selection, requestSelection: selection, hostTargets: [], desiredTargets: [{ nodeId: node.id, targets: selection.targets }], predecessorIds: [], predecessorHosts: [], plan }
        return { exitCode: 0, value: structuredClone(preview) as T }
      }
      assert.equal(args[3], plan.id)
      if (args[1] === 'start') { starts++; preview!.authorizedAt = at; return { exitCode: 0, value: structuredClone(preview!) as T } }
      assert.equal(args[1], 'wait')
      if (++waits === 1) return { exitCode: 4, value: { timeout: true, deploymentId: plan.id } as T }
      execution ??= { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [] }
      for (const host of execution.hosts) host.phase = 'completed'
      return { exitCode: 0, value: execution as T }
    },
  }
  try {
    await assert.rejects(bootstrapValidationPlatform(targets.filter(r => r.componentId !== 'client-ui'), node.id, control, journal), /all six.*client-ui/)
    assert.equal(previews, 0)
    const first = await bootstrapValidationPlatform(targets, node.id, control, journal, { pollIntervalMs: 0 })
    assert.equal(first.deploymentId, plan.id); assert.equal(first.node.components.find(c => c.id === 'client-ui')!.version, '2.0.0')
    assert.equal((await bootstrapValidationPlatform(targets, node.id, control, journal)).deploymentId, first.deploymentId)
    assert.equal(previews, 1); assert.equal(starts, 1, 'a retained completed bootstrap never authorizes a replacement request')
    assert.equal(first.node.health, 'critical', 'old business health does not block the verified platform transition')
    assert.throws(() => assertArchivedClient(targets, node), /offline or unhealthy/, 'platform completion cannot substitute final healthy acceptance')
    node.components[0]!.health = 'critical'
    await assert.rejects(bootstrapValidationPlatform(targets, node.id, control, journal), /installation differs/, 'platform health is still required')
    node.components[0]!.health = 'healthy'
    const client = plan.hosts.find(host => host.nodeId === node.id)!
    assert.equal(client.components.find(item => item.release.componentId === retained.componentId)!.change, false)
    const originalPreview = (await journal.read<StoredDeploymentPreview>('legacy-platform-selection'))!
    const mutations: Array<[string, (release: ReleaseManifest & Record<string, unknown>) => void]> = [
      ['digest', item => { item.sha256 = '0'.repeat(64) }],
      ['version', item => { item.version = '2.0.1' }],
      ['source', item => { item.source!.buildNumber = '999' }],
      ['dependencies', item => { item.dependencies = [{ componentId: retained.componentId, range: '>=1.0.0 <2.0.0' }] }],
      ['nested artifact URL', item => { item.npmArtifact!.tarball = 'https://main.example/another-package.tgz' }],
      ['unknown field addition', item => { item.unrecognizedPublicationField = 'unexpected' }],
      ['unknown nested field change', item => { (item.publicationExtension as { nested: { artifact: string } }).nested.artifact = 'changed.json' }],
      ['unknown field omission', item => { delete item.publicationExtension }],
    ]
    const previousWaits = waits
    for (const [field, mutate] of mutations) {
      const changed = structuredClone(originalPreview)
      const member = changed.plan!.hosts.find(host => host.nodeId === node.id)!.components.find(item => item.release.componentId === 'client-core')!
      mutate(member.release as ReleaseManifest & Record<string, unknown>)
      const { id: _previousId, ...body } = changed.plan!
      changed.plan!.id = deploymentPlanId(body); changed.id = changed.plan!.id
      await journal.save('legacy-platform-selection', changed)
      await assert.rejects(bootstrapValidationPlatform(targets, node.id, control, journal), /changes another component or publication/, `${field} cannot be hidden by a transport URL projection`)
    }
    assert.equal(previews, 1); assert.equal(starts, 1); assert.equal(waits, previousWaits, 'tampering is rejected before another deployment operation')
    await journal.save('legacy-platform-selection', originalPreview)
    execution!.hosts.find(host => host.nodeId === node.id)!.phase = 'rolled-back'
    await assert.rejects(bootstrapValidationPlatform(targets, node.id, control, journal), /requires recovery/)
    assert.equal(previews, 1); assert.equal(starts, 1)
    const original = await journal.read<{ key: string; nodeId: string }>('legacy-platform-request')
    await journal.save('legacy-platform-request', { ...original, nodeId: 'another-device' })
    await assert.rejects(bootstrapValidationPlatform(targets, node.id, control, journal), /request differs/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('dedicated validation separates prepared push from restart and healthy installed acceptance', {
  category: 'unit', reason: 'Executes the production validation adapter with a frozen client target, restart callback and independent installed facts; preparation alone must not pass acceptance.',
}, async () => {
  const core: ReleaseManifest = { ...release('client-core', '2.0.0'), hostApi: 'component-v1', type: 'platform' }
  const preview: ClientUpdateResult = { id: 'a'.repeat(64), ownerUserId: 'fixture-admin', createdAt: '2026-01-01T00:00:00.000Z', releaseSnapshotId: 'b'.repeat(64), catalogRevision: 'c'.repeat(64), outcome: 'preview',
    selection: { requestKey: 'd'.repeat(64), requestExpiresAt: '2026-12-01T00:00:00Z', nodeIds: ['dedicated'], targets: [{ componentId: core.componentId, version: core.version }], validation: true },
    releases: [{ componentId: core.componentId, version: core.version, sha256: core.sha256, metadataSha256: releaseMetadataSha256(core) }], devices: [{ nodeId: 'dedicated', status: 'preview' }] }
  const node = { id: 'dedicated', health: 'healthy', lastSeenAt: new Date().toISOString(), components: [{ id: core.componentId, version: '1.0.0', health: 'healthy',
    installation: { enabled: true, version: '1.0.0', artifactSha256: '0'.repeat(64) } }] }
  const commands: string[][] = [], reads: string[] = []
  let restarts = 0, queries = 0
  const current = (status: ClientUpdateResult['devices'][number]['status']): ClientUpdateResult => ({ ...structuredClone(preview), authorizedAt: at,
    outcome: status === 'prepared' || status === 'applied' ? 'prepared' : 'pending', devices: [{ nodeId: node.id, targetId: 'e'.repeat(64), revision: 7, status,
      ...(status === 'prepared' || status === 'applied' ? { preparedAt: at } : {}), ...(status === 'applied' ? { appliedAt: at } : {}) }] })
  const control = {
    async command<T>(args: string[]) {
      commands.push(args)
      assert.deepEqual(args.slice(0, 4), ['deployments', 'client-update', '--id', preview.id])
      const value = args.includes('--start') ? current('preparing') : current(++queries === 1 ? 'prepared' : restarts ? 'applied' : 'prepared')
      return { exitCode: 0 as const, value: value as T }
    },
    async request<T>(path: string) { reads.push(path); assert.equal(path, '/api/nodes'); return [node] as T },
  }
  const verified = await completeArchivedClient([core], node.id, preview, control, async target => {
    assert.deepEqual(target, { nodeId: node.id, targetId: 'e'.repeat(64), revision: 7 })
    assert.deepEqual(reads, [], 'the validator cannot accept the old installed version at prepared')
    restarts++
    node.components[0]!.version = core.version
    node.components[0]!.installation = { enabled: true, version: core.version, artifactSha256: core.sha256 }
  }, { pollIntervalMs: 0 })
  assert.equal(verified.outcome, 'completed')
  assert.equal(restarts, 1)
  assert.equal(commands.filter(args => args.includes('--start')).length, 1)
  assert.deepEqual(reads, ['/api/nodes'])
  let componentReads = 0
  const converging = { ...control, async request<T>() {
    componentReads++
    return [{ ...node, components: node.components.map(component => ({ ...component, health: componentReads === 1 ? 'offline' : 'healthy' })) }] as T
  } }
  assert.equal((await completeArchivedClient([core], node.id, current('applied'), converging, undefined, { pollIntervalMs: 0 })).outcome, 'completed')
  assert.equal(componentReads, 2, 'applied and healthy Daemon alone cannot pass component acceptance')
  const offline = { ...control, async request<T>() { return [{ ...node, components: node.components.map(component => ({ ...component, health: 'offline' })) }] as T } }
  await assert.rejects(completeArchivedClient([core], node.id, current('applied'), offline, undefined, { timeoutMs: 0 }), /offline or unhealthy/)
  const unchanged = { ...structuredClone(preview), devices: [{ nodeId: node.id, status: 'already-target' as const }] }
  commands.length = 0
  assert.equal((await completeArchivedClient([core], node.id, unchanged, control)).outcome, 'already-target')
  assert.deepEqual(commands, [], 'a verified no-change installation does not start an empty push')
  node.components[0]!.installation.artifactSha256 = '0'.repeat(64)
  await assert.rejects(completeArchivedClient([core], node.id, unchanged, control), /installation differs/)
  node.components[0]!.installation.artifactSha256 = core.sha256
  await assert.rejects(completeArchivedClient([core], node.id, current('failed'), control), /requires recovery/)
  await assert.rejects(completeArchivedClient([core], node.id, current('prepared'), control), /explicit dedicated client restart/)
  const changed = structuredClone(preview)
  changed.releases[0]!.sha256 = 'f'.repeat(64)
  await assert.rejects(completeArchivedClient([core], node.id, changed, control), /publication differs/)
  const lostRestart = new Error('restart outcome unknown')
  await assert.rejects(completeArchivedClient([core], node.id, current('prepared'), control, async () => { throw lostRestart }), error => error === lostRestart)
})

function release(id: string, version: string, dependencies: ReleaseManifest['dependencies'] = []): ReleaseManifest {
  return { componentId: id, version, dependencies, hostApi: id === 'service' ? 'server-v2' : '5', artifact: 'https://example.test/artifact',
    sha256: sha256(Buffer.from(`${id}@${version}`)), publisher: 'icode-teams-official' }
}
function fixture() {
  const service1 = release('service', '1.0.0'), service2 = release('service', '2.0.0')
  const client1 = release('consumer', '1.0.0', [{ componentId: 'service', range: '>=1.0.0-0 <2.0.0-0', host: 'service' }])
  const client2 = release('consumer', '2.0.0', [{ componentId: 'service', range: '>=2.0.0-0 <3.0.0-0', host: 'service' }])
  const baseline = (nodeId: string, role: 'client' | 'server', release: ReleaseManifest): DeploymentBaseline => ({ nodeId, role,
    components: [{ release, installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } }] })
  return { catalogRevision: 'a'.repeat(64), createdBy: 'admin', createdAt: at, prepareTimeoutMs: 60_000,
    releases: [service1, service2, client1, client2], baselines: [baseline('server', 'server', service1), ...['local', 'windows', 'linux'].map(id => baseline(id, 'client', client1))],
    nodeIds: ['local', 'windows', 'linux'], targets: [service2, client2], service1, service2, client1, client2 }
}
function receipt(plan: FrozenDeploymentPlan, nodeId: string, phase: HostPlanReceipt['phase'] = 'ready'): HostPlanReceipt {
  const host = plan.hosts.find(host => host.nodeId === nodeId)!
  return { planId: plan.id, nodeId, preparationId: hostPreparationId(plan, nodeId), phase, confirmed: true,
    installations: Object.fromEntries(hostTransactionComponents(host).map(item => [item.release.componentId, phase === 'completed'
      ? { version: item.release.version, digest: item.release.sha256, artifactSha256: item.release.sha256, enabled: item.enabled } : item.baseline])),
    ...(['failed', 'rolled-back', 'restoring'].includes(phase) ? { error: 'injected local activation failure' } : {}) }
}

caseTest('independent UI API 5 plugin deployment freezes supporting baseline hosts and rejects unsupported selections', { category: 'unit', reason: 'Runs final deployment selection against actual retained platform release metadata without requiring platform republishing.' }, () => {
  const plugin = { ...release('ui-consumer', '8.1.0'), uiApi: '5' }
  const hosts = ['client-core', 'client-ui', 'client-installer'].map(id => ({ ...release(id, '3.2.0'), type: 'platform' as const, hostApi: 'component-v1', supportedUiApis: ['2', '3', '4', '5'] }))
  const input = { catalogRevision: 'a'.repeat(64), createdBy: 'admin', createdAt: at, prepareTimeoutMs: 60_000,
    releases: [plugin, ...hosts], targets: [plugin], nodeIds: ['local'], baselines: [{ nodeId: 'local', role: 'client' as const,
      components: hosts.map(release => ({ release, installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } })) }, { nodeId: 'server', role: 'server', components: [] }] as DeploymentBaseline[] }
  const plan = createDeploymentPlan(input)
  assert.deepEqual(plan.hosts[0]!.components.filter(item => item.change).map(item => item.release.componentId), ['ui-consumer'])
  assert.deepEqual(new Set(plan.hosts[0]!.transactionComponentIds), new Set(['ui-consumer', ...hosts.map(item => item.componentId)]))
  for (const host of hosts) assert.throws(() => createDeploymentPlan({ ...input, baselines: [{ ...input.baselines[0]!, components: input.baselines[0]!.components.map(item => item.release === host ? { ...item, release: { ...host, supportedUiApis: ['4'] } } : item) }, input.baselines[1]!] }), /does not declare support/)
})

caseTest('explicit server and consumer targets freeze every selected device and isolate their input', { category: 'unit', reason: 'Pure final dependency graph construction and immutable identity.' }, () => {
  const input = fixture(), plan = createDeploymentPlan(input)
  assert.equal(plan.hosts.length, 4)
  for (const host of plan.hosts) assert.equal(host.components[0]!.release.version, '2.0.0')
  assert.equal(input.baselines[1]!.components[0]!.release.version, '1.0.0')
  input.client2.version = '3.0.0'
  assert.equal(plan.hosts.find(host => host.nodeId === 'local')!.components[0]!.release.version, '2.0.0')
  const { id, ...content } = plan
  assert.equal(deploymentPlanId(content), id)
  assert.equal(plan.prepareDeadline, deadline)
})

caseTest('compatible service upgrades preserve consumer bytes and incompatible clients warn without blocking Service', { category: 'unit', reason: 'Pure release selection separates client compatibility warnings from strict Service planning.' }, () => {
  const input = fixture(), patch = release('service', '1.1.0')
  input.releases.push(patch); input.targets = [patch]
  const compatible = createDeploymentPlan(input)
  assert.equal(compatible.hosts.length, 1)
  assert.equal(compatible.hosts[0]!.components[0]!.release.version, '1.1.0')
  const incompatible = fixture()
  incompatible.releases = incompatible.releases.filter(item => item !== incompatible.client2)
  incompatible.targets = [incompatible.service2]
  const analyzed = analyzeDeploymentPlan(incompatible)
  assert.equal(analyzed.plan.hosts.length, 1)
  assert.equal(analyzed.plan.hosts[0]!.role, 'server')
  assert.equal(analyzed.compatibilityWarnings.length, 3)
  assert.deepEqual(new Set(analyzed.compatibilityWarnings.map(item => item.nodeId)), new Set(['local', 'windows', 'linux']))
  assert.ok(analyzed.compatibilityWarnings.every(item => item.dependencyId === 'service' && item.affectedFeature === 'consumer'))
})

caseTest('unrelated missing installed client Service dependency is retained without expanding an upgrade', { category: 'unit', reason: 'Reproduces a retained data-access client after its Service provider was removed.' }, () => {
  const input = fixture()
  const dataAccess = release('data-access', '0.0.1-test.23', [{ componentId: 'data-access-server', range: '>=0.0.1-0 <1.0.0-0', host: 'service' }])
  input.releases.push(dataAccess)
  input.baselines.find(host => host.nodeId === 'local')!.components.push({ release: dataAccess,
    installation: { version: dataAccess.version, digest: dataAccess.sha256, artifactSha256: dataAccess.sha256, enabled: true } })
  const { plan, compatibilityWarnings } = analyzeDeploymentPlan(input)
  assert.deepEqual(compatibilityWarnings, [])
  assert.deepEqual(plan.hosts.map(host => host.nodeId), ['linux', 'local', 'server', 'windows'])
  const retained = plan.hosts.find(host => host.nodeId === 'local')!.components.find(item => item.release.componentId === 'data-access')!
  assert.equal(retained.change, false)
  assert.deepEqual(retained.release, dataAccess)
  assert.ok(plan.hosts.find(host => host.nodeId === 'server')!.components.some(item => item.change))
  const brokenService = { ...input, releases: input.releases.map(item => item.componentId === 'service' && item.version === '2.0.0'
    ? { ...item, dependencies: [{ componentId: 'missing-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' as const }] } : item) }
  assert.throws(() => analyzeDeploymentPlan(brokenService), /eligible deployment release missing: missing-server/)
})

caseTest('explicit automation authorization changes client confirmation in the frozen plan identity', { category: 'unit', reason: 'Pure plan construction proves unattended test authorization remains explicit and digest-bound.' }, () => {
  const input = fixture()
  const core1 = release('client-core', '1.0.0'), core2 = release('client-core', '2.0.0')
  input.releases.push(core1, core2)
  input.baselines.push({ nodeId: 'core-node', role: 'client', components: [{ release: core1, installation: { version: core1.version, digest: core1.sha256, artifactSha256: core1.sha256, enabled: true } }] })
  input.nodeIds = ['core-node']; input.targets = [core2]
  const local = createDeploymentPlan(input)
  const automatic = createDeploymentPlan({ ...input, autoConfirmCore: true })
  assert.equal(local.hosts.find(host => host.nodeId === 'core-node')!.requiresConfirmation, true)
  assert.equal(automatic.hosts.find(host => host.nodeId === 'core-node')!.requiresConfirmation, false)
  assert.notEqual(local.id, automatic.id)
})

caseTest('ordinary plugin-only client changes require confirmation while explicit automation remains available', { category: 'unit', reason: 'Exercises both ordinary and version-only frozen client plans before any execution permission exists.' }, () => {
  const input = fixture()
  input.client2.dependencies = []
  input.targets = [input.client2]
  for (const clientValidationMode of [undefined, 'version'] as const) {
    const plan = createDeploymentPlan({ ...input, scope: 'client', clientValidationMode })
    const automatic = createDeploymentPlan({ ...input, scope: 'client', clientValidationMode, autoConfirmCore: true })
    assert.ok(plan.hosts.filter(host => host.role === 'client').every(host => host.requiresConfirmation))
    assert.ok(automatic.hosts.every(host => !host.requiresConfirmation))
    assert.notEqual(plan.id, automatic.id)
  }
})

caseTest('explicit data-access client and server targets freeze their declared cross-host dependency', { category: 'unit', reason: 'The real planner validates an owner-selected cross-host dependency without expanding the target list.' }, () => {
  const account = release('account-access', '1.0.0')
  const dataServer = { ...release('data-access-server', '0.0.1'), hostApi: 'server-v2' }
  const dataClient = release('data-access', '0.0.1', [
    { componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' },
    { componentId: 'data-access-server', range: '>=0.0.1-0 <1.0.0-0', host: 'service' },
  ])
  const installed = { version: account.version, digest: account.sha256, artifactSha256: account.sha256, enabled: true }
  const plan = createDeploymentPlan({
    catalogRevision: 'a'.repeat(64), createdBy: 'admin', createdAt: at, prepareTimeoutMs: 60_000,
    releases: [account, dataClient, dataServer], targets: [dataClient, dataServer], nodeIds: ['local'],
    baselines: [
      { nodeId: 'server', role: 'server', components: [] },
      { nodeId: 'local', role: 'client', components: [{ release: account, installation: installed }] },
    ],
  })
  assert.deepEqual(plan.hosts.find(host => host.nodeId === 'server')!.components.map(item => item.release.componentId), ['data-access-server'])
  assert.deepEqual(plan.hosts.find(host => host.nodeId === 'local')!.components.map(item => item.release.componentId), ['account-access', 'data-access'])
})

caseTest('preparation timeout releases ready devices after the server and preserves the offline latest target', { category: 'unit', reason: 'Pure coordinator state transitions with deterministic clock and three logical clients.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()))
  for (const nodeId of ['server', 'local', 'windows']) receiveDeploymentReceipt(execution, receipt(execution.plan, nodeId), at)
  assert.equal(deploymentInstruction(execution, 'server', at), undefined)
  assert.equal(deploymentInstruction(execution, 'local', deadline), undefined)
  assert.equal(deploymentInstruction(execution, 'server', deadline)!.action, 'execute')
  assert.equal(deploymentInstruction(execution, 'server', deadline)!.action, 'execute')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), deadline)
  assert.equal(deploymentInstruction(execution, 'local', deadline)!.action, 'execute')
  assert.equal(deploymentInstruction(execution, 'windows', deadline)!.action, 'execute')
  assert.equal(deploymentInstruction(execution, 'linux', deadline)!.action, 'prepare')
  const recovered = JSON.parse(JSON.stringify(execution))
  receiveDeploymentReceipt(recovered, receipt(recovered.plan, 'linux'), deadline)
  assert.equal(deploymentInstruction(recovered, 'linux', deadline)!.action, 'execute')
})

caseTest('withdrawn rollback before Service dispatch accepts the baseline cancellation receipt', {
  category: 'unit', reason: 'A rollback withdrawn before execute must terminate from the Service baseline receipt instead of looping on target facts.',
}, () => {
  const previous = release('service', '1.0.0'), current = release('service', '2.0.0')
  const plan = createDeploymentPlan({ catalogRevision: 'a'.repeat(64), createdBy: 'admin', createdAt: at, prepareTimeoutMs: 60_000,
    scope: 'server', action: 'rollback', releases: [previous, current], targets: [previous], nodeIds: [],
    baselines: [{ nodeId: 'server', role: 'server', components: [{ release: current,
      installation: { version: current.version, digest: current.sha256, artifactSha256: current.sha256, enabled: true } }] }] })
  for (const attempted of [false, true]) {
    const execution = startDeployment(plan)
    const server = execution.hosts.find(host => host.nodeId === 'server')!
    server.phase = 'switching'
    server.updatedAt = at
    if (attempted) (execution as StoredDeploymentExecution).serviceExecutionAttempt = {
      preparationId: hostPreparationId(plan, 'server'), startedAt: at,
    }
    withdrawDeployment(execution, at)
    assert.equal(receiveDeploymentReceipt(execution, receipt(plan, 'server', 'rolled-back'), at), true)
    assert.equal(server.phase, 'rolled-back')
    assert.match(server.error ?? '', /injected local activation failure/)
  }
})

caseTest('manual preparation never switches at a deadline and later ready clients retain the frozen target', { category: 'unit', reason: 'Separate human switch authorization from download readiness and preserve offline continuation.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()), 'manual')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server'), at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local'), at)
  assert.equal(deploymentInstruction(execution, 'server', deadline), undefined)
  execution.switchAuthorizedAt = deadline
  assert.equal(deploymentInstruction(execution, 'server', deadline)?.action, 'execute')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), deadline)
  assert.equal(deploymentInstruction(execution, 'local', deadline)?.action, 'execute')
  assert.equal(deploymentInstruction(execution, 'linux', deadline)?.action, 'prepare')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'linux'), deadline)
  assert.equal(deploymentInstruction(execution, 'linux', deadline)?.action, 'execute')
})

caseTest('legacy frozen coordinated state keeps its readiness, cancellation, and stale-receipt protections', { category: 'unit', reason: 'Already persisted coordinated and online-ready operations remain recoverable, but no new deployment API creates this policy.' }, () => {
  const plan = createDeploymentPlan(fixture())
  const execution = startDeployment(plan, 'coordinated')
  receiveDeploymentReceipt(execution, receipt(plan, 'server'), at)
  receiveDeploymentReceipt(execution, receipt(plan, 'local'), at)
  const offline = new Set(['linux'])
  assert.equal(deploymentInstruction(execution, 'server', deadline, offline), undefined)
  receiveDeploymentReceipt(execution, receipt(plan, 'windows'), deadline)
  assert.equal(deploymentInstruction(execution, 'server', deadline, offline)?.action, 'execute')
  const failed = startDeployment(plan, 'coordinated')
  receiveDeploymentReceipt(failed, receipt(plan, 'server'), at)
  receiveDeploymentReceipt(failed, receipt(plan, 'local', 'failed'), at)
  assert.ok(failed.withdrawnAt)
  assert.equal(failed.hosts.find(host => host.nodeId === 'server')?.phase, 'revoked')
  assert.equal(deploymentInstruction(failed, 'server', deadline, offline)?.action, 'cancel')

  const clientOnly = fixture(), patch = release('consumer', '1.1.0', clientOnly.client1.dependencies)
  clientOnly.releases.push(patch); clientOnly.targets = [patch]; clientOnly.nodeIds = ['local', 'windows']
  const noServiceChange = startDeployment(createDeploymentPlan(clientOnly), 'coordinated')
  receiveDeploymentReceipt(noServiceChange, receipt(noServiceChange.plan, 'local'), at)
  assert.equal(deploymentInstruction(noServiceChange, 'local', deadline), undefined, 'one ready client does not switch while another selected online client downloads')
  receiveDeploymentReceipt(noServiceChange, receipt(noServiceChange.plan, 'windows'), deadline)
  assert.equal(deploymentInstruction(noServiceChange, 'local', deadline)?.action, 'execute')
  const noServiceFailure = startDeployment(createDeploymentPlan(clientOnly), 'coordinated')
  receiveDeploymentReceipt(noServiceFailure, receipt(noServiceFailure.plan, 'local', 'failed'), at)
  assert.ok(noServiceFailure.withdrawnAt)
  assert.equal(noServiceFailure.hosts.find(host => host.nodeId === 'windows')?.phase, 'revoked')

  const legacy = startDeployment(createDeploymentPlan(clientOnly), 'online-ready')
  receiveDeploymentReceipt(legacy, receipt(legacy.plan, 'local'), at)
  assert.equal(deploymentInstruction(legacy, 'local', deadline), undefined, 'already frozen online-ready keeps its strict authorization')
})

caseTest('ordinary independent clients prepare, switch, fail, and complete without rewriting peers', { category: 'unit', reason: 'Pure durable coordinator transitions prove ordinary batch targets do not acquire a fleet-wide readiness or failure boundary.' }, () => {
  const input = fixture(), patch = release('consumer', '1.1.0', input.client1.dependencies)
  input.releases.push(patch); input.targets = [patch]; input.nodeIds = ['local', 'windows']
  const execution = startDeployment(createDeploymentPlan(input), 'independent')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local'), at)
  assert.equal(deploymentInstruction(execution, 'local', at)?.action, 'execute', 'ready client switches while its peer is still preparing')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local', 'completed'), at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'windows', 'failed'), deadline)
  assert.equal(execution.withdrawnAt, undefined)
  assert.equal(execution.hosts.find(host => host.nodeId === 'local')?.phase, 'completed')
  assert.equal(execution.hosts.find(host => host.nodeId === 'windows')?.phase, 'failed')

  const switchedFailure = startDeployment(createDeploymentPlan(input), 'independent')
  for (const nodeId of ['local', 'windows']) receiveDeploymentReceipt(switchedFailure, receipt(switchedFailure.plan, nodeId), at)
  assert.equal(deploymentInstruction(switchedFailure, 'local', at)?.action, 'execute')
  receiveDeploymentReceipt(switchedFailure, receipt(switchedFailure.plan, 'local', 'failed'), at)
  assert.equal(deploymentInstruction(switchedFailure, 'windows', at)?.action, 'execute', 'one switching failure does not revoke a ready independent peer')
  receiveDeploymentReceipt(switchedFailure, receipt(switchedFailure.plan, 'windows', 'completed'), deadline)
  assert.equal(switchedFailure.hosts.find(host => host.nodeId === 'local')?.phase, 'failed')
  assert.equal(switchedFailure.hosts.find(host => host.nodeId === 'windows')?.phase, 'completed')
})

caseTest('only real Service consumers wait for provider health or inherit its failure', { category: 'unit', reason: 'A mixed frozen batch proves Service ordering follows declared dependencies instead of batch membership.' }, () => {
  const input = fixture()
  const independent1 = release('independent', '1.0.0'), independent2 = release('independent', '2.0.0')
  input.releases.push(independent1, independent2)
  input.baselines.find(host => host.nodeId === 'windows')!.components = [{ release: independent1,
    installation: { version: independent1.version, digest: independent1.sha256, artifactSha256: independent1.sha256, enabled: true } }]
  input.targets = [input.service2]
  input.nodeIds = []
  const plannedInput = input as typeof input & { hostTargets: Array<{ nodeId: string; targets: ReleaseManifest[] }> }
  plannedInput.hostTargets = [{ nodeId: 'local', targets: [input.client2] }, { nodeId: 'windows', targets: [independent2] }]
  const execution = startDeployment(createDeploymentPlan(plannedInput), 'independent')
  const windows = execution.plan.hosts.find(host => host.nodeId === 'windows')!
  const local = execution.plan.hosts.find(host => host.nodeId === 'local')!
  assert.deepEqual(deploymentServiceRequirements(execution.plan, windows), [])
  assert.deepEqual(deploymentServiceRequirements(execution.plan, local).map(item => item.release.componentId), ['service'])
  for (const nodeId of ['server', 'windows', 'local']) receiveDeploymentReceipt(execution, receipt(execution.plan, nodeId), at)
  assert.equal(deploymentInstruction(execution, 'local', at), undefined, 'a real consumer waits for verified provider completion')
  assert.equal(deploymentInstruction(execution, 'windows', at)?.action, 'execute', 'an unrelated client is not bound to the Service switch')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'windows', 'completed'), at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'failed'), deadline)
  assert.equal(execution.hosts.find(host => host.nodeId === 'windows')?.phase, 'completed')
  assert.equal(execution.hosts.find(host => host.nodeId === 'local')?.phase, 'revoked')
})

caseTest('a mixed Service result admits consumers of its successful provider and revokes no independent client', {
  category: 'unit', reason: 'Per-component Service receipts, not the parent rolled-back summary, define the cross-side dependency boundary.',
}, () => {
  const input = fixture()
  const independent1 = { ...release('service-independent', '1.0.0'), hostApi: 'server-v2' }
  const independent2 = { ...release('service-independent', '2.0.0'), hostApi: 'server-v2' }
  input.releases.push(independent1, independent2)
  input.baselines.find(host => host.nodeId === 'server')!.components.push({ release: independent1,
    installation: { version: independent1.version, digest: independent1.sha256, artifactSha256: independent1.sha256, enabled: true } })
  input.targets = [input.service2, input.client2, independent2]
  input.nodeIds = ['local']
  const execution = startDeployment(createDeploymentPlan(input), 'independent')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server'), at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local'), at)
  assert.equal(deploymentInstruction(execution, 'server', deadline)?.action, 'execute')
  const server = execution.plan.hosts.find(host => host.nodeId === 'server')!
  const partial: HostPlanReceipt = { planId: execution.plan.id, nodeId: 'server', preparationId: hostPreparationId(execution.plan, 'server'),
    phase: 'rolled-back', confirmed: true, error: 'independent Service target failed and recovered', installations: Object.fromEntries(hostTransactionComponents(server).map(item => [
      item.release.componentId, item.release.componentId === 'service'
        ? { version: item.release.version, digest: item.release.sha256, artifactSha256: item.release.sha256, enabled: true }
        : item.baseline,
    ])) }
  receiveDeploymentReceipt(execution, partial, deadline)
  assert.equal(execution.hosts.find(host => host.nodeId === 'local')?.phase, 'ready')
  assert.equal(deploymentInstruction(execution, 'local', deadline)?.action, 'execute')
})

caseTest('local recovery does not restore successful peers and stale receipts never authorize a replacement plan', { category: 'unit', reason: 'Pure coordinator validates recovery boundaries and precise receipt ownership.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()))
  for (const host of execution.plan.hosts) receiveDeploymentReceipt(execution, receipt(execution.plan, host.nodeId), at)
  deploymentInstruction(execution, 'server', at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), at)
  for (const nodeId of ['local', 'windows']) deploymentInstruction(execution, nodeId, at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'windows', 'completed'), at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local', 'restoring'), at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local', 'rolled-back'), at)
  assert.equal(execution.hosts.find(host => host.nodeId === 'windows')!.phase, 'completed')
  assert.equal(execution.hosts.find(host => host.nodeId === 'server')!.phase, 'completed')
  assert.equal(supersedeDeploymentHost(execution, 'linux', at), true)
  assert.equal(deploymentInstruction(execution, 'linux', at)!.action, 'cancel')
  assert.throws(() => receiveDeploymentReceipt(execution, { ...receipt(execution.plan, 'linux'), preparationId: 'b'.repeat(64) }, at), /stale/)
  const changed = receipt(execution.plan, 'linux'); changed.confirmed = false
  assert.throws(() => receiveDeploymentReceipt(execution, changed, at), /no longer executable/)
})

caseTest('terminal deployment receipts are immutable idempotent outcomes even when later installation facts differ', { category: 'unit', reason: 'Pure receipt reconciliation protects terminal evidence across a client reinstall.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()))
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local'), at)
  deploymentInstruction(execution, 'local', deadline)
  const failed = receipt(execution.plan, 'local', 'failed')
  assert.equal(receiveDeploymentReceipt(execution, failed, at), true)
  const committed = structuredClone(execution.hosts.find(host => host.nodeId === 'local')!.receipt)
  const afterReinstall = structuredClone(failed)
  afterReinstall.installations.consumer = { version: '9.0.0', digest: 'f'.repeat(64), artifactSha256: 'e'.repeat(64), enabled: true }
  assert.equal(receiveDeploymentReceipt(execution, afterReinstall, deadline), false)
  assert.deepEqual(execution.hosts.find(host => host.nodeId === 'local')!.receipt, committed)
})

caseTest('successful target evidence resolves only its current parent errors and retains diagnostics across restart', { category: 'unit', reason: 'Protects target-scoped current error lifecycle and durable historical evidence.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture())) as StoredDeploymentExecution
  execution.requestId = 'request'; execution.serverOperations = []
  for (const host of execution.plan.hosts) receiveDeploymentReceipt(execution, receipt(execution.plan, host.nodeId), at)
  for (const nodeId of ['server', 'local']) deploymentInstruction(execution, nodeId, deadline)
  assert.equal(recordDeploymentError(execution, 'server', 'fetch failed', at), true)
  assert.equal(recordDeploymentError(execution, 'server', 'fetch failed', deadline), false, 'repeated polling failure does not duplicate history')
  assert.equal(recordDeploymentError(execution, 'local', 'client link failed', at), true)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), deadline)
  assert.equal(execution.error, 'client link failed', 'one successful target cannot clear another target error')
  assert.equal(execution.errorHistory?.find(item => item.targetNodeId === 'server')?.resolution?.kind, 'verified-receipt')
  assert.equal(execution.errorHistory?.find(item => item.targetNodeId === 'local')?.resolvedAt, undefined)
  const restarted = JSON.parse(JSON.stringify(execution)) as StoredDeploymentExecution
  receiveDeploymentReceipt(restarted, receipt(restarted.plan, 'local', 'failed'), deadline)
  assert.equal(restarted.error, 'client link failed', 'persistent failure remains current after persistence round trip')
  assert.equal(restarted.errorHistory?.length, 2)
  const persistent = JSON.parse(JSON.stringify(restarted)) as StoredDeploymentExecution
  assert.equal(persistent.error, 'client link failed')
  assert.equal(persistent.errorHistory?.find(item => item.targetNodeId === 'server')?.message, 'fetch failed')
})

caseTest('admin reconciliation requires exact completed evidence and cannot scope a legacy parent error across partial targets', { category: 'unit', reason: 'Protects the repair command from hiding unresolved targets while preserving the legacy diagnostic.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture())) as StoredDeploymentExecution
  execution.requestId = 'request'; execution.serverOperations = []; execution.error = 'fetch failed'
  for (const host of execution.plan.hosts) receiveDeploymentReceipt(execution, receipt(execution.plan, host.nodeId), at)
  for (const nodeId of ['server', 'local']) deploymentInstruction(execution, nodeId, deadline)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), deadline)
  const server = execution.hosts.find(host => host.nodeId === 'server')!
  assert.throws(() => reconcileStoredDeploymentError(execution, 'server', server.preparationId, 'verified test recovery',
    { userId: 'operator', type: 'automation-token', credentialId: 'token' }, deadline), /another deployment target is unresolved/)
  for (const nodeId of ['local', 'windows', 'linux']) {
    const state = execution.hosts.find(host => host.nodeId === nodeId)!
    if (state.phase === 'ready') deploymentInstruction(execution, nodeId, deadline)
    receiveDeploymentReceipt(execution, receipt(execution.plan, nodeId, 'completed'), deadline)
  }
  assert.throws(() => reconcileStoredDeploymentError(execution, 'server', 'f'.repeat(64), 'verified test recovery',
    { userId: 'operator', type: 'session' }, deadline), /preparation differs/)
  reconcileStoredDeploymentError(execution, 'server', server.preparationId, 'verified test recovery',
    { userId: 'operator', type: 'automation-token', credentialId: 'token' }, deadline)
  assert.equal(execution.error, undefined)
  assert.deepEqual(execution.errorHistory?.map(item => ({ target: item.targetNodeId, message: item.message, kind: item.resolution?.kind,
    actor: item.resolution?.actor?.userId })), [{ target: 'server', message: 'fetch failed', kind: 'admin-reconciliation', actor: 'operator' }])
  const host = execution.plan.hosts.find(item => item.nodeId === 'server')!
  const receiptEvidence = server.receipt!
  const current: ComponentState[] = Object.entries(receiptEvidence.installations).flatMap(([id, installation]) => installation
    ? [{ id, type: 'feature', version: installation.version, health: 'healthy', installation }] : [])
  assert.doesNotThrow(() => verifyDeploymentReconciliationState(host, receiptEvidence, current))
  assert.throws(() => verifyDeploymentReconciliationState(host, receiptEvidence,
    current.map(component => component.id === host.components[0]!.release.componentId ? { ...component, health: 'critical' as const } : component)), /current state differs/)
  assert.throws(() => verifyDeploymentReconciliationState(host, receiptEvidence,
    current.map(component => component.id === host.components[0]!.release.componentId ? { ...component,
      installation: component.installation && { ...component.installation, digest: '0'.repeat(64) } } : component)), /current state differs/)
})

caseTest('withdrawal cancels unstarted targets while querying in-flight results and retaining completed versions', { category: 'unit', reason: 'Pure withdrawal state contract retains uncertain execution ownership.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()))
  for (const host of execution.plan.hosts) receiveDeploymentReceipt(execution, receipt(execution.plan, host.nodeId), at)
  deploymentInstruction(execution, 'server', at)
  withdrawDeployment(execution, at)
  assert.equal(deploymentInstruction(execution, 'server', at)!.action, 'query')
  for (const nodeId of ['local', 'windows', 'linux']) assert.equal(deploymentInstruction(execution, nodeId, at)!.action, 'cancel')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), at)
  assert.equal(execution.hosts.find(host => host.nodeId === 'server')!.phase, 'completed')
})

caseTest('failed Service restoration closes ready and offline clients without authorizing a late switch', { category: 'unit', reason: 'Pure durable deployment fencing after a Service failure.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()))
  for (const nodeId of ['server', 'local', 'windows']) receiveDeploymentReceipt(execution, receipt(execution.plan, nodeId), at)
  deploymentInstruction(execution, 'server', deadline)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'rolled-back'), deadline)
  for (const nodeId of ['local', 'windows', 'linux']) {
    const state = execution.hosts.find(host => host.nodeId === nodeId)!
    assert.equal(state.phase, 'revoked')
    assert.match(state.error!, /Service deployment rolled-back/)
    assert.equal(deploymentInstruction(execution, nodeId, deadline)!.action, 'cancel')
  }
  const restarted = structuredClone(execution)
  assert.throws(() => receiveDeploymentReceipt(restarted, receipt(restarted.plan, 'linux'), deadline), /no longer executable/)
  assert.equal(cancelUnstartedClientsAfterServerFailure(restarted, deadline), false)
  assert.ok(restarted.hosts.every(host => ['rolled-back', 'revoked'].includes(host.phase)))
})

caseTest('failed Service preparation also releases client predecessors', { category: 'unit', reason: 'Pure error-path cancellation when Service preparation fails before a receipt.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()))
  execution.hosts.find(host => host.nodeId === 'server')!.phase = 'failed'
  assert.equal(cancelUnstartedClientsAfterServerFailure(execution, at), true)
  assert.ok(execution.hosts.every(host => ['failed', 'revoked'].includes(host.phase)))
  assert.equal(deploymentInstruction(execution, 'local', at)!.action, 'cancel')
})

caseTest('ready and completion receipts must prove every baseline and final artifact, including Core authorization', { category: 'unit', reason: 'Pure receipt validation rejects incomplete, stale and unconfirmed evidence.' }, () => {
  const input = fixture(), core1 = release('client-core', '1.0.0'), core2 = release('client-core', '2.0.0')
  input.releases.push(core1, core2); input.targets = [core2]; input.nodeIds = ['local']
  input.baselines.find(item => item.nodeId === 'local')!.components.push({ release: core1, installation: { version: core1.version, digest: core1.sha256, artifactSha256: core1.sha256, enabled: true } })
  const execution = startDeployment(createDeploymentPlan(input))
  assert.throws(() => receiveDeploymentReceipt(execution, { ...receipt(execution.plan, 'local'), confirmed: false }, at), /local confirmation/)
  assert.throws(() => receiveDeploymentReceipt(execution, { ...receipt(execution.plan, 'local'), installations: {} }, at), /installation set/)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local'), at)
  deploymentInstruction(execution, 'local', deadline)
  const wrong = receipt(execution.plan, 'local', 'completed')
  wrong.installations['client-core']!.artifactSha256 = '0'.repeat(64)
  assert.throws(() => receiveDeploymentReceipt(execution, wrong, deadline), /target mismatch/)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'switching')
})

caseTest('native installation addresses stay distinct from source integrity and rollback verifies the exact native baseline', { category: 'unit', reason: 'Pure receipt verification checks both independent artifact identities without an executor.' }, () => {
  const input = fixture(); input.baselines[1]!.components[0]!.installation.digest = 'b'.repeat(64)
  const execution = startDeployment(createDeploymentPlan(input))
  for (const host of execution.plan.hosts) receiveDeploymentReceipt(execution, receipt(execution.plan, host.nodeId), at)
  deploymentInstruction(execution, 'server', at); receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), at)
  deploymentInstruction(execution, 'local', at)
  const restored = structuredClone(receipt(execution.plan, 'local', 'rolled-back'))
  restored.installations.consumer!.digest = input.client1.sha256
  assert.throws(() => receiveDeploymentReceipt(execution, restored, at), /target mismatch/)
  restored.installations.consumer!.digest = 'b'.repeat(64)
  receiveDeploymentReceipt(execution, restored, at)
  deploymentInstruction(execution, 'windows', at)
  const completed = receipt(execution.plan, 'windows', 'completed'); completed.installations.consumer!.digest = 'c'.repeat(64)
  receiveDeploymentReceipt(execution, completed, at)
  assert.equal(execution.hosts.find(host => host.nodeId === 'windows')!.phase, 'completed')
})

caseTest('per-device pending targets are retained while unrelated broken installations do not become repair requests', { category: 'unit', reason: 'Pure graph scope verifies explicit device targeting and reverse dependency closure.' }, () => {
  const input = fixture(), extra1 = release('extra', '1.0.0'), extra2 = release('extra', '1.1.0')
  input.releases.push(extra1, extra2)
  input.baselines[1]!.components.push({ release: extra1, installation: { version: extra1.version, digest: extra1.sha256, artifactSha256: extra1.sha256, enabled: true } })
  const unrelated = release('orphan', '1.0.0', [{ componentId: 'absent', range: '>=1.0.0 <2.0.0-0' }])
  input.releases.push(unrelated)
  input.baselines.push({ nodeId: 'unrelated', role: 'client', components: [{ release: unrelated, installation: { version: unrelated.version, digest: unrelated.sha256, artifactSha256: unrelated.sha256, enabled: true } }] })
  const plan = createDeploymentPlan({ ...input, hostTargets: [{ nodeId: 'local', targets: [extra2] }] })
  assert.equal(plan.hosts.some(host => host.nodeId === 'unrelated'), false)
  assert.equal(plan.hosts.find(host => host.nodeId === 'local')!.components.find(item => item.release.componentId === 'extra')!.release.version, '1.1.0')
  assert.equal(plan.hosts.find(host => host.nodeId === 'windows')!.components.some(item => item.release.componentId === 'extra'), false)
})

caseTest('server baseline collection excludes clients while client selection retains its explicit devices', { category: 'unit', reason: 'Server deployment uses the selected server versions; developer compatibility decisions do not enumerate installed client history.' }, () => {
  const nodes = [{ id: 'selected' }, { id: 'unrelated' }] as StoredNode[]
  const client = release('client-core', '2.0.0')
  const host = { ...release('control-host', '2.0.0'), hostApi: 'server-host-v1' }
  const service = release('service', '2.0.0')
  const releases = [client, host, service]
  assert.deepEqual(deploymentBaselineNodes({ nodeIds: ['selected'], targets: [client] }, releases, nodes).map(node => node.id), ['selected'])
  assert.deepEqual(deploymentBaselineNodes({ nodeIds: [], targets: [host], scope: 'server' }, releases, nodes), [])
  assert.deepEqual(deploymentBaselineNodes({ nodeIds: [], targets: [service], scope: 'server' }, releases, nodes), [])
  assert.deepEqual(deploymentBaselineNodes({ nodeIds: [], targets: [], allLatest: true, scope: 'server' }, releases, nodes), [])
})

caseTest('server previews show incompatible live and offline clients without adding them to the server plan', {
  category: 'unit', reason: 'Cross-version server upgrades need a read-only forecast independent of client deployment scope.',
}, () => {
  const input = fixture()
  const selection = { targets: [input.service2], nodeIds: [], scope: 'server' as const }
  const baselines = input.baselines.slice(0, 1)
  const plan = createDeploymentPlan({ ...input, ...selection, baselines })
  const nodes = ['online', 'offline', 'compatible', 'disabled'].map(id => ({
    id, lastSeenAt: id === 'offline' ? new Date(0).toISOString() : at,
    components: [{ id: 'consumer', installation: { enabled: id !== 'disabled' },
      dependencies: id === 'compatible' ? input.client2.dependencies : input.client1.dependencies }],
  })) as StoredNode[]
  nodes.push({ ...nodes[0]!, id: 'remote', runtimeMode: 'remote-headless' },
    { ...nodes[0]!, id: 'desktop', clientUpdateOwner: 'host-desktop' },
    { ...nodes[0]!, id: 'removed', lifecycle: 'uninstalled' },
    { ...nodes[0]!, id: 'revoked', lifecycle: 'revoked' })
  const impact = computePreviewImpact(selection, input.releases, [], serviceConsumers(nodes), baselines, plan, [], { now: () => Date.parse(at), offlineAfterMs: 60000 })
  assert.deepEqual(impact.clients.devices.map(item => [item.nodeId, item.status]), [['desktop', 'blocked'], ['offline', 'offline'], ['online', 'blocked'], ['remote', 'blocked']])
  assert.equal(impact.clients.unaffected, 2)
  assert.match(impact.clients.devices[0]!.reasons[0]!, /consumer.*service.*2\.0\.0/)
  assert.deepEqual(plan.hosts.map(item => item.nodeId), ['server'])
  assert.deepEqual(impact.server.blocked, [])
})

caseTest('all-latest scope selects installed members on that side and still includes necessary cross-side adaptations', { category: 'unit', reason: 'Pure scope selection distinguishes client and server initial targets while retaining compatibility closure.' }, () => {
  const input = fixture(), servicePatch = release('service', '1.1.0'), clientPatch = release('consumer', '1.1.0', input.client1.dependencies)
  input.releases = [input.service1, input.client1, servicePatch, clientPatch]
  const client = createDeploymentPlan({ ...input, targets: [], nodeIds: ['local'], allLatest: true, scope: 'client' })
  assert.equal(client.hosts.find(host => host.nodeId === 'server')!.components[0]!.release.version, '1.0.0')
  assert.equal(client.hosts.find(host => host.nodeId === 'local')!.components[0]!.release.version, '1.1.0')
  const server = createDeploymentPlan({ ...input, targets: [], allLatest: true, scope: 'server' })
  assert.equal(server.hosts.length, 1); assert.equal(server.hosts[0]!.components[0]!.release.version, '1.1.0')
  const extra1 = release('extra', '1.0.0'), extra2 = release('extra', '1.1.0')
  input.releases.push(extra1, extra2)
  input.baselines.find(host => host.nodeId === 'windows')!.components.push({ release: extra1, installation: { version: extra1.version, digest: extra1.sha256, artifactSha256: extra1.sha256, enabled: true } })
  const retained = createDeploymentPlan({ ...input, targets: [], allLatest: true, scope: 'client', nodeIds: ['local'], hostTargets: [{ nodeId: 'windows', targets: [extra2] }] })
  assert.equal(retained.hosts.find(host => host.nodeId === 'windows')!.components.find(item => item.release.componentId === 'consumer')!.release.version, '1.0.0', 'retained pending work does not expand the administrator all-latest selection')
  const breaking = createDeploymentPlan({ ...fixture(), targets: [], allLatest: true, scope: 'server' })
  assert.equal(breaking.hosts.length, 4)
  assert.ok(breaking.hosts.every(host => host.components[0]!.release.version === '2.0.0'))
})

caseTest('withdrawn client execution requires an exact durable cancellation proof and never cancels an observed switch', { category: 'unit', reason: 'Pure frozen-plan cancellation fencing and receipt validation.' }, () => {
  const execution = startDeployment(createDeploymentPlan(fixture()))
  for (const host of execution.plan.hosts) receiveDeploymentReceipt(execution, receipt(execution.plan, host.nodeId), at)
  deploymentInstruction(execution, 'server', at)
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), at)
  deploymentInstruction(execution, 'linux', at)
  const cancellation = { ...receipt(execution.plan, 'linux'), phase: 'cancelled' as const, error: 'cancelled before local execution' }
  assert.throws(() => receiveDeploymentReceipt(execution, cancellation, at), /cancellation was not requested/)
  withdrawDeployment(execution, at)
  assert.equal(deploymentInstruction(execution, 'linux', at)!.action, 'cancel-if-not-started')
  assert.throws(() => receiveDeploymentReceipt(execution, { ...cancellation, preparationId: 'e'.repeat(64) }, at), /stale or unknown/)
  assert.equal(receiveDeploymentReceipt(execution, cancellation, at), true)
  assert.equal(execution.hosts.find(host => host.nodeId === 'linux')!.phase, 'revoked')
  assert.equal(receiveDeploymentReceipt(execution, cancellation, at), false)
  assert.throws(() => receiveDeploymentReceipt(execution, receipt(execution.plan, 'linux', 'completed'), at), /no longer executable/)

  const started = startDeployment(createDeploymentPlan(fixture()))
  for (const host of started.plan.hosts) receiveDeploymentReceipt(started, receipt(started.plan, host.nodeId), at)
  deploymentInstruction(started, 'server', at)
  receiveDeploymentReceipt(started, receipt(started.plan, 'server', 'completed'), at)
  deploymentInstruction(started, 'linux', at)
  receiveDeploymentReceipt(started, receipt(started.plan, 'linux', 'switching'), at)
  withdrawDeployment(started, at)
  assert.throws(() => receiveDeploymentReceipt(started, cancellation, at), /executed deployment cannot be cancelled/)
})

caseTest('server scheduling snapshots omit terminal history before copying payloads', { category: 'unit', reason: 'Verifies bounded scheduling copies without removing history or sharing mutable execution state.' }, () => {
  const make = (): StoredDeploymentExecution => ({ ...startDeployment(createDeploymentPlan(fixture())), requestId: 'request', serverOperations: [] })
  const history = (['completed', 'rolled-back', 'failed', 'superseded', 'revoked'] as const).map(phase => {
    const execution = make()
    execution.hosts.find(host => host.nodeId === 'server')!.phase = phase
    Object.defineProperty(execution, 'serverOperations', { enumerable: true, get() { throw Error('terminal payload was traversed') } })
    return execution
  })
  const active = make(), restoring = make()
  restoring.hosts.find(host => host.nodeId === 'server')!.phase = 'restoring'
  const executions = [...history, active, restoring]
  const snapshots = snapshotActiveServerDeployments(executions)
  assert.equal(snapshots.length, 2)
  assert.equal(executions.length, 7, 'durable history remains retained')
  assert.equal(snapshots[1]!.hosts.find(host => host.nodeId === 'server')!.phase, 'restoring')
  snapshots[0]!.hosts.find(host => host.nodeId === 'server')!.phase = 'failed'
  assert.equal(active.hosts.find(host => host.nodeId === 'server')!.phase, 'preparing')
})

caseTest('explicit provider conflict requires the owner to select compatible consumers and multihop dependencies', { category: 'unit', reason: 'Captured eligible candidates diagnose the graph but do not silently expand owner targets.' }, () => {
  const input = fixture()
  const client3 = release('consumer', '3.0.0', [{ componentId: 'service', range: '>=3.0.0-0 <4.0.0-0', host: 'service' }])
  const extra1 = release('extra', '1.0.0', [{ componentId: 'consumer', range: '>=1.0.0-0 <2.0.0-0' }])
  const extra2 = release('extra', '2.0.0', [{ componentId: 'consumer', range: '>=2.0.0-0 <3.0.0-0' }])
  const unrelated = release('unrelated', '1.0.0', [{ componentId: 'missing', range: '>=1.0.0-0 <2.0.0-0' }])
  for (const host of input.baselines.filter(host => host.role === 'client')) for (const item of [extra1, unrelated]) host.components.push({ release: item,
    installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true } })
  input.releases.push(client3, extra1, extra2, unrelated)
  assert.throws(() => createDeploymentPlan(input), /extra@1\.0\.0 requires consumer/)
  input.targets = [input.service2, input.client2, extra2]
  const plan = createDeploymentPlan(input)
  assert.equal(plan.hosts.find(host => host.role === 'server')!.components[0]!.release.version, '2.0.0')
  for (const host of plan.hosts.filter(host => host.role === 'client')) {
    assert.equal(host.components.find(item => item.release.componentId === 'consumer')!.release.version, '2.0.0')
    assert.equal(host.components.find(item => item.release.componentId === 'extra')!.release.version, '2.0.0')
    const retained = host.components.find(item => item.release.componentId === 'unrelated')!
    assert.equal(retained.change, false)
    assert.deepEqual(retained.release, unrelated)
  }
  assert.equal(input.baselines[1]!.components[0]!.release.version, '1.0.0')
})

caseTest('forward dependency conflict requires an explicit compatible provider and preserves other installed consumers', { category: 'unit', reason: 'The declaration diagnostic does not pick a provider candidate on the owner behalf.' }, () => {
  const input = fixture()
  const provider1 = release('provider', '1.0.0'), provider2 = release('provider', '2.0.0'), provider3 = release('provider', '3.0.0')
  const target = release('new-client', '2.0.0', [{ componentId: 'provider', range: '>=2.0.0-0 <4.0.0-0' }])
  const retained = release('existing', '1.0.0', [{ componentId: 'provider', range: '>=1.0.0-0 <3.0.0-0' }])
  input.targets = [target]; input.nodeIds = ['local']; input.releases.push(provider1, provider2, provider3, target, retained)
  for (const item of [provider1, retained]) input.baselines[1]!.components.push({ release: item,
    installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true } })
  assert.throws(() => createDeploymentPlan(input), /new-client@2\.0\.0 requires provider/)
  const selected = createDeploymentPlan({ ...input, targets: [target, provider2] }).hosts.find(host => host.nodeId === 'local')!.components
  assert.equal(selected.find(item => item.release.componentId === 'provider')!.release.version, '2.0.0')
  assert.equal(selected.find(item => item.release.componentId === 'existing')!.change, false)
  assert.throws(() => createDeploymentPlan({ ...input, targets: [target, provider3] }), /existing.*requires provider/)
  assert.throws(() => createDeploymentPlan({ ...input, targets: [target, provider3] }), /existing.*requires provider/)
  const installed = input.baselines[1]!.components.find(item => item.release.componentId === 'provider')!
  installed.release = provider3; installed.installation = { version: provider3.version, digest: provider3.sha256, artifactSha256: provider3.sha256, enabled: true }
  const narrow = { ...target, dependencies: [{ componentId: 'provider', range: '>=2.0.0-0 <3.0.0-0' }] }
  assert.throws(() => createDeploymentPlan({ ...input, releases: input.releases.map(item => item === target ? narrow : item), targets: [narrow] }), /requires provider/)
})

caseTest('declared cross-major compatibility preserves consumers and same-major minimum requires an explicit provider target', { category: 'unit', reason: 'The declared range, rather than major equality or global latest, defines the validation boundary.' }, () => {
  const input = fixture()
  for (const host of input.baselines.filter(host => host.role === 'client')) host.components[0]!.release.dependencies![0]!.range = '>=1.0.0-0 <3.0.0-0'
  assert.deepEqual(createDeploymentPlan({ ...input, targets: [input.service2] }).hosts.map(host => host.nodeId), ['server'])
  const target = release('new-client', '1.0.0', [{ componentId: 'service', range: '>=1.5.0-0 <2.0.0-0', host: 'service' }])
  const patch = release('service', '1.5.0')
  input.releases.push(target, patch); input.nodeIds = ['local']; input.targets = [target]
  assert.throws(() => createDeploymentPlan(input), /new-client@1\.0\.0 requires service/)
  input.targets = [target, patch]
  assert.equal(createDeploymentPlan(input).hosts.find(host => host.role === 'server')!.components[0]!.release.version, '1.5.0')
})

caseTest('isolation S7: explicit A keeps installed B and satisfied P when another ref publishes newer versions', {
  category: 'unit', reason: 'Paired graph experiment compares real planner output for explicit targets and allLatest.',
}, () => {
  const input = fixture(), a1 = release('independent-a', '1.0.0'), a2 = release('independent-a', '1.1.0')
  input.baselines[1]!.components.push({ release: a1, installation: { version: a1.version, digest: a1.sha256, artifactSha256: a1.sha256, enabled: true } })
  const base = { ...input, targets: [a2], nodeIds: ['local'], releases: [input.service1, input.client1, a1, a2] }
  const before = analyzeDeploymentPlan(base)
  const changedCatalog = { ...base, catalogRevision: 'b'.repeat(64), releases: [...base.releases, input.service2, input.client2] }
  const after = analyzeDeploymentPlan(changedCatalog)
  assert.deepEqual(after.plan.hosts, before.plan.hosts)
  assert.deepEqual(after.compatibilityWarnings, [])
  assert.deepEqual(after.plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item => item.release.componentId)), ['independent-a'])
  const all = createDeploymentPlan({ ...changedCatalog, targets: [], allLatest: true, scope: 'client' })
  assert.ok(all.hosts.find(host => host.nodeId === 'server')!.components.some(item => item.release.version === '2.0.0' && item.change))
  assert.ok(all.hosts.find(host => host.nodeId === 'local')!.components.some(item => item.release.componentId === 'consumer' && item.change))
  const compatibleB = release('consumer', '1.1.0', input.client1.dependencies)
  const compatible = createDeploymentPlan({ ...changedCatalog, targets: [compatibleB], releases: [...changedCatalog.releases, compatibleB] })
  assert.equal(compatible.hosts.find(host => host.nodeId === 'server')!.components[0]!.release.version, '1.0.0')
  assert.equal(compatible.hosts.find(host => host.nodeId === 'server')!.components[0]!.change, false)
})

caseTest('isolation S6: after Service success and client rollback, unrelated A preserves the installed consumer', {
  category: 'unit', reason: 'Reachable mismatch is derived from actual coordinator completed and rolled-back receipts, not an invented illegal catalog.',
}, () => {
  const input = fixture(), a1 = release('independent-a', '1.0.0'), a2 = release('independent-a', '1.1.0')
  input.releases.push(a1, a2)
  input.baselines[1]!.components.push({ release: a1, installation: { version: a1.version, digest: a1.sha256, artifactSha256: a1.sha256, enabled: true } })
  const before = analyzeDeploymentPlan({ ...input, targets: [a2], nodeIds: ['local'] })
  assert.deepEqual(before.plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item => item.release.componentId)), ['independent-a'])
  const execution = startDeployment(createDeploymentPlan(input))
  for (const host of execution.plan.hosts) receiveDeploymentReceipt(execution, receipt(execution.plan, host.nodeId), at)
  assert.equal(deploymentInstruction(execution, 'server', at)!.action, 'execute')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'server', 'completed'), at)
  assert.equal(deploymentInstruction(execution, 'local', at)!.action, 'execute')
  receiveDeploymentReceipt(execution, receipt(execution.plan, 'local', 'rolled-back'), at)
  const baselines = input.baselines.filter(host => ['server', 'local'].includes(host.nodeId)).map(host => {
    const facts = execution.hosts.find(item => item.nodeId === host.nodeId)!.receipt!.installations
    return { ...host, components: host.components.map(component => {
      const installation = facts[component.release.componentId] ?? component.installation
      return { installation, release: input.releases.find(item => item.componentId === component.release.componentId && item.version === installation.version)! }
    }) }
  })
  assert.equal(baselines.find(host => host.nodeId === 'server')!.components[0]!.release.version, '2.0.0')
  assert.equal(baselines.find(host => host.nodeId === 'local')!.components.find(item => item.release.componentId === 'consumer')!.release.version, '1.0.0')
  const after = analyzeDeploymentPlan({ ...input, baselines, targets: [a2], nodeIds: ['local'] })
  assert.deepEqual(after.compatibilityWarnings, [])
  assert.deepEqual(after.plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item => item.release.componentId)).sort(), ['independent-a'])
  const retained = after.plan.hosts.find(host => host.nodeId === 'local')!.components.find(item => item.release.componentId === 'consumer')!
  assert.equal(retained.change, false)
  assert.equal(retained.release.version, '1.0.0')
  assert.equal(after.plan.hosts.find(host => host.nodeId === 'server')!.components[0]!.change, false)
})

caseTest('safety S8: A2 requiring P2 reports unselected reverse consumers and accepts an explicit compatible set', {
  category: 'unit', reason: 'A valid latest catalog retains historical B1; explicit selection must not erase or auto-repair real conflicts.',
}, () => {
  const p1 = release('provider', '1.0.0'), p2 = release('provider', '2.0.0')
  const b1 = release('b-consumer', '1.0.0', [{ componentId: 'provider', range: '>=1.0.0 <2.0.0-0' }])
  const b2 = release('b-consumer', '2.0.0', [{ componentId: 'provider', range: '>=2.0.0 <3.0.0-0' }])
  const a1 = release('a-consumer', '1.0.0'), a2 = release('a-consumer', '2.0.0', b2.dependencies)
  const baselines: DeploymentBaseline[] = [{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'local', role: 'client', components: [a1, b1, p1].map(release => ({ release,
    installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } })) }]
  const input = { ...fixture(), releases: [p1, p2, b1, b2, a1, a2], baselines, targets: [a2], nodeIds: ['local'] }
  assert.throws(() => analyzeDeploymentPlan(input), /a-consumer@2\.0\.0 requires provider/)
  const result = analyzeDeploymentPlan({ ...input, targets: [a2, p2, b2] })
  assert.deepEqual(result.compatibilityWarnings, [])
  const changes = result.plan.hosts.find(host => host.nodeId === 'local')!.components.filter(item => item.change)
  assert.deepEqual(changes.map(item => item.release.componentId), ['provider', 'a-consumer', 'b-consumer'])
  assert.ok(changes.every(item => item.release.version === '2.0.0'))
  assert.throws(() => createDeploymentPlan({ ...input, targets: [a2, p2, b1] }), /b-consumer@1.0.0 requires provider/)
})

caseTest('an impossible Service combination never omits an explicitly requested client target', { category: 'unit', reason: 'The existing optional client warning path cannot turn an explicit target into a successful partial plan.' }, () => {
  const input = fixture()
  const independent = release('independent', '1.0.0')
  assert.throws(() => createDeploymentPlan({ ...input, nodeIds: ['local'], targets: [input.service2, independent],
    releases: [input.service1, input.service2, input.client1, independent] }), /consumer.*requires service/)
})

caseTest('explicit dependency targets reject cycles and freeze an acyclic owner selection', { category: 'unit', reason: 'Cycle validation runs after explicit selection without choosing a provider candidate.' }, () => {
  const target = release('a', '2.0.0', [{ componentId: 'b', range: '>=1.0.0-0 <3.0.0-0' }])
  const b1 = release('b', '1.0.0'), b2 = release('b', '2.0.0', [{ componentId: 'a', range: '>=2.0.0-0 <3.0.0-0' }])
  const input = { ...fixture(), nodeIds: ['local'], targets: [target], releases: [target, b1, b2],
    baselines: [{ nodeId: 'server', role: 'server' as const, components: [] }, { nodeId: 'local', role: 'client' as const, components: [] }] }
  assert.throws(() => createDeploymentPlan(input), /a@2\.0\.0 requires b/)
  assert.deepEqual(createDeploymentPlan({ ...input, targets: [target, b1] }).hosts.find(host => host.nodeId === 'local')!.components.map(item => `${item.release.componentId}@${item.release.version}`), ['b@1.0.0', 'a@2.0.0'])
  assert.throws(() => createDeploymentPlan({ ...input, targets: [target, b2], releases: [target, b2] }), /dependency cycle/)
})

caseTest('an explicit platform dependency retains the exact runtime platform identity', { category: 'unit', reason: 'DevicePlatform is an OS name; the owner-selected release runtimePlatform remains frozen for host admission.' }, () => {
  const target = release('a', '2.0.0', [{ componentId: 'b', range: '>=1.0.0-0 <3.0.0-0' }])
  const linux = { ...release('b', '1.0.0'), runtimePlatform: 'linux-x64' }
  const windows = { ...release('b', '2.0.0'), runtimePlatform: 'win32-x64' }
  const input = { ...fixture(), nodeIds: ['local'], targets: [target], releases: [target, linux, windows],
    baselines: [{ nodeId: 'server', role: 'server' as const, components: [] }, { nodeId: 'local', role: 'client' as const, platform: 'linux' as const, components: [] }] }
  assert.throws(() => createDeploymentPlan(input), /a@2\.0\.0 requires b/)
  const provider = createDeploymentPlan({ ...input, targets: [target, linux] }).hosts.find(host => host.nodeId === 'local')!.components.find(item => item.release.componentId === 'b')!
  assert.equal(provider.release.runtimePlatform, 'linux-x64')
  assert.equal(provider.release.version, '1.0.0')
  assert.throws(() => createDeploymentPlan({ ...input, releases: [target, windows] }), /requires b/)
})

caseTest('explicit Service and client changes preserve the warning boundary for other incompatible clients', { category: 'unit', reason: 'A selected Service provider can warn about unrequested clients without expanding or discarding the selected client.' }, () => {
  const input = fixture()
  input.baselines[1]!.components = []
  const target = release('new-client', '2.0.0', [{ componentId: 'service', range: '>=2.0.0-0 <3.0.0-0', host: 'service' }])
  const result = analyzeDeploymentPlan({ ...input, nodeIds: ['local'], targets: [target, input.service2], releases: [input.service1, input.service2, input.client1, target] })
  assert.deepEqual(result.plan.hosts.map(host => host.nodeId), ['local', 'server'])
  assert.deepEqual(result.compatibilityWarnings.map(item => item.nodeId).sort(), ['linux', 'windows'])
  assert.equal(result.plan.hosts.find(host => host.nodeId === 'local')!.components[0]!.release.version, '2.0.0')
  assert.equal(result.plan.hosts.find(host => host.nodeId === 'server')!.components[0]!.release.version, '2.0.0')
})

caseTest('an explicit provider rollback cannot silently downgrade its installed consumer', { category: 'unit', reason: 'Only an explicitly selected rollback may move below the actual installed version; candidate search is upgrade-only.' }, () => {
  const account2 = release('account', '2.0.0'), account3 = release('account', '3.0.0')
  const data2 = release('data', '2.0.0', [{ componentId: 'account', range: '>=2.0.0-0 <3.0.0-0' }])
  const data3 = release('data', '3.0.0', [{ componentId: 'account', range: '>=3.0.0-0 <4.0.0-0' }])
  const input = { ...fixture(), nodeIds: ['local'], targets: [account2], releases: [account2, data2],
    baselines: [{ nodeId: 'server', role: 'server' as const, components: [] }, { nodeId: 'local', role: 'client' as const,
      components: [account3, data3].map(release => ({ release, installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } })) }] }
  assert.throws(() => createDeploymentPlan(input), /data@3.0.0 requires account/)
  const explicit = createDeploymentPlan({ ...input, targets: [account2, data2] })
  assert.deepEqual(explicit.hosts.find(host => host.nodeId === 'local')!.components.map(item => item.release.version), ['2.0.0', '2.0.0'])
})

caseTest('latest server roots install new domains through the existing dependency solver and preserve unrelated versions', { category: 'unit', reason: 'Exercises the shared planner for first domain installation, required providers, immutable selection and unchanged unrelated components.' }, () => {
  const input = fixture()
  const domain = { ...release('new-domain-server', '1.0.0', [{ componentId: 'service', range: '>=2.0.0-0 <3.0.0-0', host: 'service' }]), hostApi: 'server-v2' }
  const unrelated = { ...release('unrelated-server', '1.0.0'), hostApi: 'server-v2' }
  input.releases.push(domain, unrelated, { ...unrelated, version: '2.0.0', sha256: 'c'.repeat(64) })
  input.baselines[0]!.components.push({ release: unrelated, installation: { version: unrelated.version, digest: unrelated.sha256, artifactSha256: unrelated.sha256, enabled: true } })
  const plan = createDeploymentPlan({ ...input, targets: [], nodeIds: [], scope: 'server', allLatest: true, latestTargets: [domain.componentId] })
  const server = plan.hosts.find(host => host.role === 'server')!
  assert.equal(server.components.find(item => item.release.componentId === domain.componentId)!.change, true)
  assert.equal(server.components.find(item => item.release.componentId === 'service')!.release.version, '2.0.0')
  assert.equal(server.components.find(item => item.release.componentId === unrelated.componentId)!.change, false)
  assert.equal(input.baselines[0]!.components[0]!.release.version, '1.0.0')
  assert.throws(() => createDeploymentPlan({ ...input, targets: [], nodeIds: [], scope: 'server', allLatest: true, latestTargets: ['missing-server'] }), /missing/)
  assert.throws(() => createDeploymentPlan({ ...input, targets: [], nodeIds: [], scope: 'server', allLatest: true, latestTargets: [domain.componentId, domain.componentId] }), /roots/)
})

caseTest('an explicitly enabled same-version domain is reactivated while default latest preserves disabled state', { category: 'unit', reason: 'Desired domain activation must not silently retain a disabled installation or enable unrelated disabled providers.' }, () => {
  const input = fixture()
  input.releases = [input.service1]
  input.baselines = [input.baselines[0]!]
  input.baselines[0]!.components[0]!.installation.enabled = false
  const plan = createDeploymentPlan({ ...input, targets: [input.service1], enableTargets: [input.service1.componentId], nodeIds: [], scope: 'server' })
  assert.equal(plan.hosts[0]!.components[0]!.enabled, true)
  assert.equal(plan.hosts[0]!.components[0]!.change, true)
  const ordinary = createDeploymentPlan({ ...input, targets: [input.service1], nodeIds: [], scope: 'server' })
  assert.equal(ordinary.hosts.some(host => host.components.some(item => item.enabled)), false)
  const latest = createDeploymentPlan({ ...input, targets: [], nodeIds: [], scope: 'server', allLatest: true })
  assert.equal(latest.hosts.some(host => host.components.some(item => item.enabled)), false)
})

caseTest('client upgrades select portable versions and reject explicit targets for another OS', {
  category: 'unit', reason: 'Checks both full and version-only planning against an OS-only device heartbeat.',
}, () => {
  const input = fixture()
  input.baselines.find(item => item.nodeId === 'linux')!.platform = 'linux'
  const portable = { ...release('consumer', '1.1.0', input.client1.dependencies), clientInstall: { default: true, capabilities: [] } }
  const restricted: ReleaseManifest = { ...release('consumer', '1.2.0', input.client1.dependencies), clientInstall: { ...portable.clientInstall, platforms: ['win32-x64'] } }
  for (const clientValidationMode of [undefined, 'version'] as const) {
    const request = { ...input, scope: 'client' as const, clientValidationMode, nodeIds: ['linux'], releases: [input.service1, input.client1, portable, restricted] }
    const plan = createDeploymentPlan({ ...request, targets: [], allLatest: true })
    const host = plan.hosts.find(item => item.nodeId === 'linux')!
    assert.equal(host.components.find(item => item.release.componentId === 'consumer')!.release.version, portable.version)
    assert.throws(() => createDeploymentPlan({ ...request, targets: [restricted] }), /does not support device platform/)
  }
})

caseTest('all latest upgrades installed members on selected platforms without adding source defaults or reactivating stopped plugins', { category: 'unit', reason: 'Checks installed membership, per-platform versions and retained enablement independently of source default metadata.' }, () => {
  const input = fixture()
  input.releases = [input.service1, input.client1, release('consumer', '1.1.0', input.client1.dependencies)]
  const added = { ...release('new-default', '1.0.0'), type: 'feature' as const, clientInstall: { default: true, platforms: ['linux-x64'] as const, capabilities: [] } }
  const optional = { ...release('new-optional', '1.0.0'), type: 'feature' as const, clientInstall: { default: false, platforms: ['linux-x64'] as const, capabilities: [] } }
  const linux = input.baselines.find(item => item.nodeId === 'linux')!; linux.platform = 'linux'
  linux.components[0]!.installation.enabled = false
  const plan = createDeploymentPlan({ ...input, releases: [...input.releases, { ...added, clientInstall: { ...added.clientInstall, platforms: [...added.clientInstall.platforms] } }, { ...optional, clientInstall: { ...optional.clientInstall, platforms: [...optional.clientInstall.platforms] } }], nodeIds: ['linux'], targets: [], allLatest: true, scope: 'client' })
  const host = plan.hosts.find(item => item.nodeId === 'linux')!
  assert.equal(host.components.some(item => item.release.componentId === 'new-default'), false)
  assert.equal(host.components.some(item => item.release.componentId === 'new-optional'), false)
  assert.equal(host.components.find(item => item.release.componentId === 'consumer')!.enabled, false)
  assert.equal(plan.hosts.some(item => item.nodeId === 'windows'), false)
  const exact = createDeploymentPlan({ ...input, releases: [...input.releases, { ...added, clientInstall: { ...added.clientInstall, platforms: [...added.clientInstall.platforms] } }], nodeIds: ['linux'], targets: [input.client1] })
  assert.equal(exact.hosts.find(item => item.nodeId === 'linux')?.components.some(item => item.release.componentId === 'new-default') ?? false, false)
  input.baselines.find(item => item.nodeId === 'windows')!.platform = 'win32'
  const linuxDefault: ReleaseManifest = { ...added, runtimePlatform: 'linux-x64', clientInstall: { ...added.clientInstall, platforms: ['linux-x64'] } }
  const windowsDefault: ReleaseManifest = { ...release('new-default', '2.0.0'), type: 'feature', runtimePlatform: 'win32-x64', clientInstall: { default: true, platforms: ['win32-x64'], capabilities: [] } }
  const mixed = createDeploymentPlan({ ...input, releases: [...input.releases, linuxDefault, windowsDefault], nodeIds: ['linux', 'windows'], targets: [], allLatest: true, scope: 'client' })
  for (const host of mixed.hosts.filter(host => host.role === 'client')) assert.equal(host.components.some(item => item.release.componentId === 'new-default'), false)
  const installedDefaults = input.baselines.map(host => ({ ...host, components: [...host.components,
    ...(host.nodeId === 'linux' ? [{ release: linuxDefault, installation: { version: linuxDefault.version, digest: linuxDefault.sha256, artifactSha256: linuxDefault.sha256, enabled: true } }]
      : host.nodeId === 'windows' ? [{ release: windowsDefault, installation: { version: windowsDefault.version, digest: windowsDefault.sha256, artifactSha256: windowsDefault.sha256, enabled: true } }] : [])] }))
  const secondDefault: ReleaseManifest = { ...release('second-default', '1.0.0'), type: 'feature', clientInstall: { default: true, platforms: ['linux-x64', 'win32-x64'], capabilities: [] } }
  const repeated = createDeploymentPlan({ ...input, baselines: installedDefaults, releases: [...input.releases, linuxDefault, windowsDefault, secondDefault], nodeIds: ['linux', 'windows'], targets: [], allLatest: true, scope: 'client' })
  for (const host of repeated.hosts) {
    const member = host.components.find(item => item.release.componentId === 'new-default')
    if (host.role === 'client') {
      assert.ok(member)
      assert.equal(member.change, false, `${host.nodeId} preserves its latest eligible platform version`)
      assert.equal(host.components.some(item => item.release.componentId === 'second-default'), false)
    }
  }
})

for (const { changesBusiness, serviceMissing, scenario } of [
  { changesBusiness: false, serviceMissing: false, scenario: 'ignores an unavailable unchanged business Service' },
  { changesBusiness: false, serviceMissing: true, scenario: 'ignores an absent unchanged business Service' },
  { changesBusiness: true, serviceMissing: false, scenario: 'retains selected business prerequisites' },
]) caseTest(`Core upgrade ${scenario}`, {
  category: 'harness', reason: 'Runs the actual plan, Control instruction and receipt guards with an unavailable Service and critical hosted business.',
}, async () => {
  const oldCore = { ...release('client-core', '1.0.0'), hostApi: 'component-v1', type: 'platform' as const }
  const nextCore = { ...release('client-core', '2.0.0'), hostApi: 'component-v1', type: 'platform' as const }
  const service = release('service', '1.0.0'), business = release('consumer', '1.0.0', [{ componentId: 'service', range: '>=1.0.0-0 <2.0.0-0', host: 'service' }])
  const nextBusiness = release('consumer', '1.1.0', business.dependencies)
  const installed = (item: ReleaseManifest): ComponentState => ({ id: item.componentId, version: item.version,
    type: item.componentId === 'client-core' ? 'platform' : 'feature', health: item.componentId === 'client-core' ? 'healthy' : 'critical', dependencies: item.dependencies,
    installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true } })
  const node = { id: 'local', platform: 'linux' as const, lifecycle: 'active' as const, components: [installed(oldCore), installed(business)] }
  const plan = createDeploymentPlan({ catalogRevision: 'c'.repeat(64), createdBy: 'owner', createdAt: at, prepareTimeoutMs: 0,
    releases: [oldCore, nextCore, service, business, nextBusiness], nodeIds: [node.id], targets: [nextCore, ...changesBusiness ? [nextBusiness] : []],
    baselines: [{ nodeId: 'server', role: 'server', components: serviceMissing ? [] : [{ release: service, installation: installed(service).installation! }] },
      { nodeId: node.id, role: 'client', components: [oldCore, business].map(item => ({ release: item, installation: installed(item).installation! })) }] })
  const host = plan.hosts.find(item => item.nodeId === node.id)!
  assert.equal(hostTransactionComponents(host).some(item => item.release.componentId === business.componentId), true, 'Core rollback retains business installation ownership')
  assert.deepEqual(deploymentServiceRequirements(plan, host).map(item => item.release.componentId), changesBusiness ? ['service'] : [])
  const execution = { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [] }
  const state = { current: { nodes: [node], deployments: [execution], deploymentPreviews: [], deploymentReleaseSnapshots: [], deploymentAuditRecords: [], hostDeployments: [] },
    withStore: async (run: () => Promise<unknown>) => run(), save: async () => {} }
  const controller = createDeploymentController({ environmentPlugins: () => ({ disabled: [], config: {} }), state, now: () => Date.now(), observe: { event() {} }, runAdvance: async () => {},
    artifactUrl: (item: ReleaseManifest) => item.artifact,
    serverComponents: async () => serviceMissing ? [] : [installed(service)] } as unknown as Parameters<typeof createDeploymentController>[0])
  try {
    assert.deepEqual((await controller.receive(node.id, [receipt(plan, node.id)])).errors, [])
    const instructions = (await controller.instructions(node.id, serviceMissing ? [] : [installed(service)])).instructions
    assert.equal(instructions.some(item => item.action === 'execute'), !changesBusiness)
    if (!changesBusiness) {
      node.components[0] = installed(nextCore)
      const completed = receipt(plan, node.id, 'completed')
      assert.deepEqual((await controller.receive(node.id, [completed])).errors, [])
      assert.equal(execution.hosts.find(item => item.nodeId === node.id)!.phase, 'completed')
      assert.equal(node.components[1]!.health, 'critical', 'business remains explicitly unavailable')
      assert.doesNotThrow(() => verifyDeploymentReconciliationState(host, completed, node.components))
      assert.throws(() => verifyDeploymentReconciliationState(host, completed, node.components.map(item => item.id === 'client-core' ? { ...item, health: 'critical' } : item)), /current state differs/)
      assert.throws(() => verifyDeploymentReconciliationState(host, completed, node.components.map(item => item.id === 'consumer' ? { ...item, installation: { ...item.installation!, artifactSha256: '0'.repeat(64) } } : item)), /current state differs/)
    }
  } finally { await controller.close() }
})

caseTest('ordinary client version plans install exact targets without old publication proof or live dependency admission', {
  category: 'unit', reason: 'Compares ordinary execution policy with strict pre-delivery planning using actual installed facts and target manifests.',
}, () => {
  const f = fixture(), old = f.baselines.find(host => host.nodeId === 'local')!.components[0]!
  const baseline: DeploymentBaseline = { nodeId: 'local', role: 'client', components: [{ ...old, installation: { version: old.installation.version, digest: old.installation.digest, enabled: true } }],
    isolated: [{ componentId: 'local-plugin', version: '7.0.0', reason: 'Local installation', installed: { id: 'local-plugin', version: '7.0.0', type: 'feature', installation: { version: '7.0.0', digest: '7'.repeat(64), enabled: true } } }] }
  const input = { ...f, scope: 'client' as const, nodeIds: ['local'], targets: [f.client2], baselines: [f.baselines[0]!, baseline] }
  assert.throws(() => createDeploymentPlan(input), /invalid installed baseline/)
  const plan = createDeploymentPlan({ ...input, clientValidationMode: 'version' })
  const host = plan.hosts.find(item => item.nodeId === 'local')!
  assert.equal(host.validationMode, 'version'); assert.deepEqual(host.transactionComponentIds, ['consumer'])
  assert.equal(host.components.find(item => item.change)!.release.version, '2.0.0')
  assert.equal(host.components.find(item => item.change)!.baseline!.artifactSha256, undefined)
  assert.equal(host.isolated![0]!.componentId, 'local-plugin')
  assert.deepEqual(deploymentServiceRequirements(plan, host), [], 'the device does not re-admit live Service compatibility')
  assert.ok(plan.hosts.find(item => item.role === 'server')!.components.every(item => !item.change))
  const execution = startDeployment(plan, 'independent')
  receiveDeploymentReceipt(execution, receipt(plan, 'local'), at)
  const active = deploymentInstruction(execution, 'local', at)!
  assert.equal(active.action, 'execute')
  receiveDeploymentReceipt(execution, receipt(plan, 'local', 'completed'), at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'completed')
  assert.throws(() => createDeploymentPlan({ ...input, clientValidationMode: 'version', targets: [{ componentId: 'consumer', version: '99.0.0' }] }), /eligible client upgrade release missing/)
  assert.throws(() => createDeploymentPlan({ ...input, clientValidationMode: 'version', scope: 'server' }), /limited to client upgrades/)
})

caseTest('version plans leave absent optional providers out unless explicitly selected', {
  category: 'unit', reason: 'A split publication can omit an optional plugin, or carry it with resources not selected for this device.',
}, () => {
  const core = release('client-core', '2.0.0')
  const plugin = release('separate-plugin', '1.0.0')
  const consumer = release('consumer', '2.0.0', [{ componentId: plugin.componentId, range: '>=1.0.0-0 <2.0.0-0', optional: true }])
  const before = release('client-core', '1.0.0')
  const changed = (available: ReleaseManifest[], targets: ReleaseManifest[]) => {
    const plan = createDeploymentPlan({
      catalogRevision: 'c'.repeat(64), createdBy: 'owner', createdAt: at, prepareTimeoutMs: 60_000, scope: 'client',
      clientValidationMode: 'version', nodeIds: ['local'], releases: [core, consumer, ...available], targets: [core, consumer, ...targets],
      baselines: [{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'local', role: 'client', platform: 'linux',
        components: [{ release: before, installation: { version: before.version, digest: before.sha256, artifactSha256: before.sha256, enabled: true } }] }],
    })
    return plan.hosts.find(host => host.nodeId === 'local')!.components.filter(item => item.change).map(item => item.release.componentId).sort()
  }
  assert.deepEqual(changed([], []), ['client-core', 'consumer'])
  assert.deepEqual(changed([plugin], []), ['client-core', 'consumer'])
  assert.deepEqual(changed([plugin], [plugin]), ['client-core', 'consumer', 'separate-plugin'])
})

caseTest('version plans fail the preview when a declared provider has no release for the device platform', {
  category: 'unit', reason: 'The successor admission loop must not silently skip a provider whose releases exist but none support the device platform: the upgrade would otherwise complete with a missing provider and the consumer would fail as critical, the exact failure mode the successor shipping exists to prevent.',
}, () => {
  const core = release('client-core', '2.0.0')
  const consumer = release('consumer', '2.0.0', [{ componentId: 'successor', range: '>=1.0.0-0 <2.0.0-0' }])
  const windowsOnly = { ...release('successor', '1.0.0'), runtimePlatform: 'win32-x64' }
  const linuxOnly = { ...release('successor', '1.1.0'), runtimePlatform: 'linux-x64' }
  const installed = (item: ReleaseManifest) => ({ release: item, installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true } })
  const base = { catalogRevision: 'c'.repeat(64), createdBy: 'owner', createdAt: at, prepareTimeoutMs: 60_000, scope: 'client' as const, clientValidationMode: 'version' as const, nodeIds: ['local'],
    targets: [core, consumer],
    baselines: [{ nodeId: 'server', role: 'server' as const, components: [] }, { nodeId: 'local', role: 'client' as const, platform: 'linux' as const,
      components: [{ ...installed(release('client-core', '1.0.0')) }] }] }
  assert.throws(() => createDeploymentPlan({ ...base, releases: [core, consumer, windowsOnly] }), /declared provider has no eligible release/)
  const candidate = { id: 'a'.repeat(64), components: [core, consumer, linuxOnly].map(release => ({ release })) } as unknown as MainCandidate
  const plan = createDeploymentPlan({ ...base, releases: [core, consumer, linuxOnly], candidate })
  const changed = plan.hosts.find(host => host.nodeId === 'local')!.components.filter(item => item.change).map(item => item.release.componentId)
  assert.deepEqual([...changed].sort(), ['client-core', 'consumer', 'successor'])
})

caseTest('version plans select an in-range successor release instead of the latest out-of-range one', {
  category: 'unit', reason: 'The successor closure must honour the upgraded consumer\'s declared range when the catalog also carries a newer out-of-range release: picking the latest regardless would complete the upgrade with a provider the new consumer still rejects as critically incompatible.',
}, () => {
  const core = release('client-core', '2.0.0')
  const consumer = release('consumer', '2.0.0', [{ componentId: 'successor', range: '>=1.0.0 <2.0.0-0' }])
  const inRange = release('successor', '1.4.0')
  const outOfRange = release('successor', '2.0.0')
  const base = { catalogRevision: 'c'.repeat(64), createdBy: 'owner', createdAt: at, prepareTimeoutMs: 60_000, scope: 'client' as const, clientValidationMode: 'version' as const, nodeIds: ['local'],
    targets: [core, consumer],
    baselines: [{ nodeId: 'server', role: 'server' as const, components: [] }, { nodeId: 'local', role: 'client' as const, platform: 'linux' as const,
      components: [{ release: release('client-core', '1.0.0'), installation: { version: '1.0.0', digest: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), enabled: true } }] }] }
  const plan = createDeploymentPlan({ ...base, releases: [core, consumer, inRange, outOfRange] })
  const host = plan.hosts.find(item => item.nodeId === 'local')!
  assert.equal(host.components.find(item => item.release.componentId === 'successor')!.release.version, '1.4.0')
  assert.throws(() => createDeploymentPlan({ ...base, releases: [core, consumer, release('successor', '2.0.0')] }), /declared provider has no eligible release/)
})


caseTest('ordinary version selection treats the same version as current despite missing or different old publication proof', {
  category: 'unit', reason: 'Checks the production version selector with actual local installation identities and an exact published target.',
}, () => {
  const target: ReleaseManifest = { componentId: 'ordinary-plugin', version: '1.0.0', hostApi: '5', publisher: 'fixture', artifact: 'artifact.json', sha256: 'a'.repeat(64), dependencies: [] }
  const plan = createDeploymentPlan({ clientValidationMode: 'version', scope: 'client', nodeIds: ['ordinary'], targets: [target], releases: [target],
    baselines: [{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'ordinary', role: 'client', components: [{ release: target, installation: { version: target.version, digest: 'b'.repeat(64), enabled: true } }] }],
    catalogRevision: 'c'.repeat(64), createdBy: 'owner', createdAt: '2026-10-21T00:00:00Z', prepareTimeoutMs: 0 })
  assert.equal(plan.hosts.some(item => item.role === 'client' && item.components.some(component => component.change)), false)
})

function stagedClientFixture(clientValidationMode?: 'version', platformTargetsOnly = false) {
  const platform = (version: string, supportedUiApis: string[]) => ['client-core', 'client-ui', 'client-installer'].map(id => ({
    ...release(id, version), type: 'platform' as const, hostApi: 'component-v1', supportedUiApis, size: 32 }))
  const before = [...platform('1.0.0', ['2', '5']), { ...release('consumer', '1.0.0'), uiApi: '2', size: 32 }]
  const targets: ReleaseManifest[] = [...platform('2.0.0', ['2', '5', '6']), { ...release('consumer', '2.0.0'), uiApi: '6', size: 32 }]
  if (clientValidationMode === 'version') {
    targets[targets.length - 1]!.dependencies = [{ componentId: 'collaboration-skill', range: '>=1.0.0 <2.0.0-0', host: 'resource' }]
    targets.push({ ...release('client-cli', '2.0.0'), type: 'platform', hostApi: 'component-v1', supportedUiApis: ['9'], size: 32 },
      { ...release('collaboration-skill', '1.0.0', [{ componentId: 'client-cli', range: '>=2.0.0 <3.0.0-0', host: 'core' }]), type: 'skill', hostApi: 'skill-v1', size: 32 })
  }
  const plan = createDeploymentPlan({ catalogRevision: 'a'.repeat(64), createdBy: 'admin', createdAt: at, prepareTimeoutMs: 60000,
    scope: 'client', clientValidationMode, releases: [...before, ...targets], targets: platformTargetsOnly ? targets.filter(item => item.type === 'platform') : targets, nodeIds: ['local'], baselines: [{ nodeId: 'server', role: 'server', components: [] },
      { nodeId: 'local', role: 'client', components: before.map(release => ({ release, installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true } })) }] })
  const execution: StoredDeploymentExecution = { ...startDeployment(plan, 'independent'), requestId: plan.id, serverOperations: [] }
  initializeClientStages(execution)
  return execution
}

caseTest('ordinary version migration keeps future resource dependencies out of the installed Core platform instruction', { category: 'unit', reason: 'Reproduces the MAIN Core 1.0.21 rejection: its instruction parser validates unchanged members too and cannot decode host resource. The original business target must survive for the new Core without disabling confirmation or final checks.' }, () => {
  const execution = stagedClientFixture('version'), original = structuredClone(execution.plan), stage = execution.clientStages![0]!
  const instruction = clientStageInstruction(execution, stage.platform, 'local', at)!
  assert.equal(instruction.host.requiresConfirmation, true)
  assert.deepEqual(instruction.host.components.map(item => item.release.componentId), ['client-core', 'client-ui', 'client-installer'])
  assert.equal(instruction.host.stagedUpdate!.downloads, undefined, 'no future manifest is prefetched by the old decoder')
  assert.equal(instruction.host.stagedUpdate!.deferredComponentIds, undefined, 'no absent business member is referenced')
  assert.deepEqual(hostTransactionComponents(instruction.host), instruction.host.components)
  const unconfirmed = receipt(stage.platform.plan, 'local'); unconfirmed.confirmed = false
  assert.throws(() => receiveDeploymentReceipt(stage.platform, unconfirmed, at), /local confirmation/)
  receiveDeploymentReceipt(stage.platform, receipt(stage.platform.plan, 'local'), at)
  synchronizeClientStages(execution, 'local', receipt(execution.plan, 'local').installations, at)
  assert.equal(clientStageInstruction(execution, stage.platform, 'local', at)!.action, 'execute')
  receiveDeploymentReceipt(stage.platform, receipt(stage.platform.plan, 'local', 'completed'), at)
  const business = clientStageInstruction(execution, activeClientStage(execution, 'local')!, 'local', at)!
  const parentHost = original.hosts.find(item => item.nodeId === 'local')!
  for (const target of parentHost.components.filter(item => item.change && (item.release.type !== 'platform' || item.release.componentId === 'client-cli'))) {
    assert.deepEqual(business.host.components.find(item => item.release.componentId === target.release.componentId), target)
  }
  assert.equal(business.host.components.find(item => item.release.componentId === 'consumer')!.release.dependencies![0]!.host, 'resource')
  assert.deepEqual(business.host.components.find(item => item.release.componentId === 'client-cli')!.release.supportedUiApis, ['9'], 'the new Core decodes the CLI capability that old readers reject')
  assert.equal(business.host.requiresConfirmation, false, 'one local confirmation owns both frozen phases')
  synchronizeClientStages(execution, 'local', receipt(stage.business.plan, 'local', 'completed').installations, at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'switching', 'platform completion cannot complete the business upgrade')
  assert.deepEqual(execution.plan, original)
})

caseTest('ordinary platform migration also defers CLI capabilities when no business target changes', { category: 'unit', reason: 'The Core 1.0.21 reader rejects supportedUiApis on CLI independently of business manifests, so a Core and CLI migration still requires two frozen phases.' }, () => {
  const execution = stagedClientFixture('version', true), stage = execution.clientStages![0]!
  assert(stage, 'CLI capability admission requires the replacement Core even without a business change')
  const platform = clientStageInstruction(execution, stage.platform, 'local', at)!
  assert.equal(platform.host.components.some(item => item.release.componentId === 'client-cli'), false)
  const business = stage.business.plan.hosts.find(item => item.nodeId === 'local')!
  assert.deepEqual(business.components.filter(item => item.change).map(item => item.release.componentId), ['client-cli'])
  assert.equal(business.requiresConfirmation, false)
})

caseTest('client update stages preserve one request and freeze platform before UI API 6 business admission', { category: 'unit', reason: 'Reproduces the released Core capability boundary without allowing the old Core to prepare the new business manifest.' }, () => {
  const execution = stagedClientFixture(), original = JSON.stringify(execution.plan), stages = execution.clientStages![0]!
  const instruction = clientStageInstruction(execution, stages.platform, 'local', at)!
  assert.equal(instruction.action, 'prepare')
  assert.equal(instruction.host.requiresConfirmation, true)
  assert(instruction.host.components.filter(item => item.change).every(item => item.release.type === 'platform'))
  assert(instruction.host.components.some(item => item.release.uiApi === '6' && !item.change), 'the unchanged business baseline remains visible without admission on the old Core')
  assert.equal(instruction.host.stagedUpdate!.downloads!.length, 4, 'new Core can download both phases before platform activation')
  assert.equal(stages.platform.requestId, execution.requestId)
  assert.equal(stages.business.requestId, execution.requestId)
  assert.notEqual(stages.platform.plan.id, stages.business.plan.id)
  assert.equal(activeClientStage(execution, 'local'), stages.platform)
  const ready = receipt(stages.platform.plan, 'local'); ready.confirmed = false
  assert.throws(() => receiveDeploymentReceipt(stages.platform, ready, at), /local confirmation/)
  receiveDeploymentReceipt(stages.platform, receipt(stages.platform.plan, 'local'), at)
  synchronizeClientStages(execution, 'local', receipt(execution.plan, 'local').installations, at)
  assert.equal(clientStageInstruction(execution, stages.platform, 'local', at)!.action, 'execute')
  receiveDeploymentReceipt(stages.platform, receipt(stages.platform.plan, 'local', 'completed'), at)
  const business = activeClientStage(execution, 'local')!
  assert.equal(business, stages.business)
  assert.equal(clientStageInstruction(execution, business, 'local', at)!.host.requiresConfirmation, false)
  assert(business.plan.hosts.find(item => item.nodeId === 'local')!.components.filter(item => item.change).every(item => item.release.type !== 'platform'))
  const facts = receipt(business.plan, 'local', 'completed').installations
  synchronizeClientStages(execution, 'local', facts, at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'switching', 'platform success is not whole update success')
  receiveDeploymentReceipt(business, receipt(business.plan, 'local'), at)
  assert.equal(clientStageInstruction(execution, business, 'local', at)!.action, 'execute')
  receiveDeploymentReceipt(business, receipt(business.plan, 'local', 'completed'), at)
  synchronizeClientStages(execution, 'local', facts, at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'completed')
  assert.equal(JSON.stringify(execution.plan), original, 'the parent target and original plan never change')
})

caseTest('platform failure fences business execution and staged restart keeps the same child identities', { category: 'unit', reason: 'A failed first stage must never install business components; persisted stages do not create replacement requests.' }, () => {
  const execution = stagedClientFixture(), stages = execution.clientStages![0]!, restored = JSON.parse(JSON.stringify(execution)) as StoredDeploymentExecution
  assert.equal(activeClientStage(restored, 'local')!.plan.id, stages.platform.plan.id)
  receiveDeploymentReceipt(stages.platform, receipt(stages.platform.plan, 'local', 'failed'), at)
  synchronizeClientStages(execution, 'local', receipt(execution.plan, 'local').installations, at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'failed')
  assert.equal(stages.business.hosts.find(item => item.nodeId === 'local')!.phase, 'preparing')
  assert.equal(activeClientStage(execution, 'local'), stages.platform)
})

caseTest('staged platform readiness preserves manual authorization and withdrawal fences the next phase', { category: 'unit', reason: 'Internal platform children cannot bypass parent authorization or run business after withdrawal.' }, () => {
  const execution = stagedClientFixture(), stage = execution.clientStages![0]!
  execution.switchPolicy = 'manual'; stage.platform.switchPolicy = 'manual'; stage.business.switchPolicy = 'manual'
  receiveDeploymentReceipt(stage.platform, receipt(stage.platform.plan, 'local'), at)
  synchronizeClientStages(execution, 'local', receipt(execution.plan, 'local').installations, at)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'ready')
  assert.equal(clientStageInstruction(execution, stage.platform, 'local', deadline), undefined)
  execution.switchAuthorizedAt = deadline
  assert.equal(clientStageInstruction(execution, stage.platform, 'local', deadline)!.action, 'execute')
  receiveDeploymentReceipt(stage.platform, receipt(stage.platform.plan, 'local', 'completed'), deadline)
  synchronizeClientStages(execution, 'local', receipt(stage.business.plan, 'local').installations, deadline)
  withdrawDeployment(execution, deadline)
  assert.equal(clientStageInstruction(execution, stage.business, 'local', deadline), undefined)
  synchronizeClientStages(execution, 'local', receipt(stage.business.plan, 'local').installations, deadline)
  assert.equal(execution.hosts.find(item => item.nodeId === 'local')!.phase, 'failed')
  assert.equal(stage.business.hosts.find(item => item.nodeId === 'local')!.phase, 'preparing')
})

caseTest('local confirmation is bound to the deterministic platform child of the original frozen plan', { category: 'unit', reason: 'The MAIN adapter must not authorize an unrelated child or silently confirm a business phase.' }, () => {
  const execution = stagedClientFixture(), stages = execution.clientStages![0]!
  assert.equal(mainClientConfirmationPlanId(execution, 'local', stages.platform.plan.id), stages.platform.plan.id)
  assert.throws(() => mainClientConfirmationPlanId(execution, 'local', stages.business.plan.id), /original frozen platform stage/)
  const changed = structuredClone(execution)
  changed.clientStages![0]!.platform.plan.hosts.find(item => item.nodeId === 'local')!.requiresConfirmation = false
  assert.throws(() => mainClientConfirmationPlanId(changed, 'local', stages.platform.plan.id), /original frozen platform stage/)
})

caseTest('only the selected business health checks move behind the platform activation boundary', { category: 'unit', reason: 'An incompatible old selected plugin must not roll back the new Core before its business phase; ordinary and unrelated health protections stay active.' }, () => {
  const execution = stagedClientFixture(), stage = execution.clientStages![0]!
  const parentHost = execution.plan.hosts.find(item => item.nodeId === 'local')!
  const platformHost = stage.platform.plan.hosts.find(item => item.nodeId === 'local')!
  assert.equal(deploymentHealthImpact(parentHost).get('consumer'), 'changed')
  assert.equal(deploymentHealthImpact(platformHost).has('consumer'), false)
  assert.equal(deploymentHealthImpact(platformHost).get('client-core'), 'changed')
  assert.equal(deploymentHealthImpact(stage.business.plan.hosts.find(item => item.nodeId === 'local')!).get('consumer'), 'changed')
})

function protocolMainBatchFixture() {
  const core = fixtureRelease('client-core', '2.0.0', [], { type: 'platform', hostApi: 'component-v1', clientUpdateProtocol: 1 })
  const server = fixtureRelease('server-feature')
  const candidate = fixtureMainCandidate([core, server]), actor = { userId: 'main-owner', type: 'session' as const }
  const node = (id: string): StoredNode => ({ id, credentialHash: 'fixture', userId: 'owner', hostname: id, platform: 'linux', health: 'healthy', lastSeenAt: at,
    components: [{ id: core.componentId, version: '1.0.0', type: 'platform', health: 'healthy', installation: { enabled: true, version: '1.0.0', digest: '0'.repeat(64), artifactSha256: '0'.repeat(64) } }] })
  const current = { nodes: [node('ordinary'), node('validation'), node('side')], mainRollouts: [] as MainRollout[],
    clientUpdates: [] as NonNullable<Parameters<typeof createClientUpdateDelivery>[0]['state']['current']['clientUpdates']>,
    clientUpdateLatest: [] as NonNullable<Parameters<typeof createClientUpdateDelivery>[0]['state']['current']['clientUpdateLatest']>,
    deploymentReleaseSnapshots: [] as NonNullable<Parameters<typeof createClientUpdateDelivery>[0]['state']['current']['deploymentReleaseSnapshots']> }
  const state = { current, readStore: async <T>(work: () => Promise<T>) => work(), withStore: async <T>(work: () => Promise<T>) => work(), save: async () => {} }
  let accepted = false, clockOffset = 0, failPreviewResponse = false
  const inputs: Array<import('../../../../applications/deployment/contracts/client-update.js').ClientUpdateInput> = []
  const archives = new Map<string, (typeof current.clientUpdates)[number]>()
  const updates = createClientUpdateDelivery({ purpose: 'main', validationNodeIds: ['validation'], excludedNodeIds: ['validation', 'side'], state, now: () => Date.now() + clockOffset,
    archive: { read: async id => archives.get(id), readTarget: async id => [...archives.values()].find(row => row.devices.some(device => device.targetId === id)),
      write: async row => { archives.set(row.id, structuredClone(row)) } },
    admit: async input => ({ catalogRevision: candidate.catalog.revision, releases: [core, server], baselineReleases: [],
      hosts: input.nodeIds.map(nodeId => ({ nodeId, releases: [core] })), assertCurrent: async () => {} }),
    eligible: async () => [core, server], artifactUrl: item => `https://archive.example/${item.sha256}` })
  const batch = createMainClientUpdateBatch({ candidate: async () => candidate, candidateBinding: async () => candidate,
    assertAccepted: async () => { if (!accepted) throw new Error('MAIN acceptance is missing') }, nodes: async () => current.nodes,
    original: async () => undefined, validationNodeIds: ['validation'], sideValidationNodeIds: ['side'], state,
    clientUpdates: { preview: async (input, owner) => {
      inputs.push(structuredClone(input))
      const preview = await updates.preview(input, owner)
      if (failPreviewResponse) { failPreviewResponse = false; throw new Error('lost committed client preview response') }
      return preview
    }, run: updates.run } })
  return { core, candidate, actor, current, state, node, updates, batch, inputs,
    accept() { accepted = true }, advanceClock() { clockOffset += 2 * 86_400_000 }, losePreviewResponse() { failPreviewResponse = true } }
}

caseTest('MAIN protocol batch requires accepted evidence and freezes ordinary installed membership once', { category: 'unit', reason: 'Runs the production MAIN batch and client delivery owners together; no native clients or publication proof are fabricated.' }, async () => {
  const test = protocolMainBatchFixture()
  await assert.rejects(test.batch(test.candidate.id, true, test.actor), /acceptance is missing/)
  assert.equal(test.current.mainRollouts.length, 0)
  assert.equal(test.current.clientUpdates.length, 0)
  test.accept()
  const selected = await test.batch(test.candidate.id, false, test.actor)
  assert.deepEqual(selected.nodeIds, ['ordinary'])
  assert.deepEqual(selected.validationNodeIds, ['validation'])
  assert.equal(selected.started, false)
  assert.deepEqual(test.inputs[0]!.targets, [{ componentId: test.core.componentId, version: test.core.version }], 'client selection cannot authorize the shared server member')
  assert.equal('installedOnly' in test.inputs[0]!, false)
  test.current.nodes.push(test.node('newly-registered'))
  const restarted = await test.batch(test.candidate.id, true, test.actor)
  assert.deepEqual(restarted.nodeIds, ['ordinary'], 'a later registration cannot expand the persisted fleet')
  assert.equal(restarted.deploymentId, selected.deploymentId)
  assert.equal(restarted.started, true)
  assert.equal(test.current.clientUpdates.length, 1)
  assert.deepEqual(test.inputs[1], test.inputs[0])
})

caseTest('MAIN prepared push and applied installations remain distinct facts', { category: 'unit', reason: 'Authenticated production receipt handling checks actual heartbeat installations while the ordinary batch is allowed to finish at prepared.' }, async () => {
  const test = protocolMainBatchFixture(); test.accept()
  const started = await test.batch(test.candidate.id, true, test.actor)
  const delivery = await test.updates.heartbeat('ordinary', 1, undefined), target = delivery.target!
  const identity = { targetId: target.id, revision: target.revision }
  await test.updates.heartbeat('ordinary', 1, { ...identity, phase: 'prepared' })
  const prepared = await test.batch(test.candidate.id, false, test.actor)
  assert.equal(prepared.deploymentId, started.deploymentId)
  assert.equal(prepared.status, 'prepared')
  assert.equal(prepared.devices[0]!.status, 'prepared')
  assert.ok(prepared.devices[0]!.preparedAt)
  assert.equal(prepared.devices[0]!.appliedAt, undefined)
  assert.match((await test.updates.heartbeat('ordinary', 1, { ...identity, phase: 'applied' })).error!, /actual heartbeat installations/)
  const installation = test.current.nodes.find(item => item.id === 'ordinary')!.components[0]!
  installation.version = test.core.version
  installation.installation = { enabled: true, version: test.core.version, digest: test.core.sha256, artifactSha256: test.core.sha256 }
  assert.equal((await test.updates.heartbeat('ordinary', 1, { ...identity, phase: 'applied' })).error, undefined)
  const applied = await test.batch(test.candidate.id, false, test.actor)
  assert.equal(applied.status, 'prepared', 'ordinary push completion remains separate from an eventual local restart')
  assert.equal(applied.devices[0]!.status, 'applied')
  assert.ok(applied.devices[0]!.appliedAt)
})

caseTest('MAIN keyed retry preserves its actor, request expiry and target input after a committed response is lost', { category: 'unit', reason: 'Uses both production owners across a lost preview response; an expired unstarted authorization must fail without selecting a new fleet or renewing its deadline.' }, async () => {
  const test = protocolMainBatchFixture(); test.accept(); test.losePreviewResponse()
  await assert.rejects(test.batch(test.candidate.id, false, test.actor), /lost committed client preview response/)
  const original = structuredClone(test.current.mainRollouts[0]!.clientUpdate!.input)
  test.current.nodes.push(test.node('late-device'))
  test.advanceClock()
  const recovered = await test.batch(test.candidate.id, false, test.actor)
  assert.deepEqual(recovered.nodeIds, original.nodeIds)
  assert.deepEqual(test.current.mainRollouts[0]!.clientUpdate!.input, original)
  assert.deepEqual(test.inputs, [original, original])
  await assert.rejects(test.batch(test.candidate.id, true, test.actor), /authorization expired/)
  assert.deepEqual(test.current.mainRollouts[0]!.clientUpdate!.input, original)
  assert.equal(test.current.clientUpdates[0]!.authorizedAt, undefined)
  await assert.rejects(test.batch(test.candidate.id, false, { ...test.actor, userId: 'another-owner' }), /authorization differs/)
  assert.equal(test.current.clientUpdates.length, 1)
})

caseTest('MAIN protocol batch explicitly rejects legacy rollout records without creating new executable targets', { category: 'unit', reason: 'Legacy preview and per-device batch history remains available for explicit recovery; the new owner cannot reinterpret it as protocol 1 authorization.' }, async () => {
  for (const legacyBatch of [false, true]) {
    const test = protocolMainBatchFixture(); test.accept()
    const legacy: MainRollout = { candidateId: test.candidate.id, nodeIds: ['ordinary'], validationNodeIds: ['validation'], previewId: 'e'.repeat(64), status: 'previewed',
      ...(legacyBatch ? { batch: { schemaVersion: 1 as const, createdBy: test.actor.userId, devices: [{ nodeId: 'ordinary', componentIds: ['client-core'], requestId: 'f'.repeat(64) }] } } : {}) }
    test.current.mainRollouts.push(structuredClone(legacy))
    await assert.rejects(test.batch(test.candidate.id, true, test.actor), /legacy MAIN rollout requires explicit recovery/)
    assert.deepEqual(test.current.mainRollouts, [legacy])
    assert.deepEqual(test.current.clientUpdates, [])
    assert.deepEqual(test.inputs, [])
  }
})

caseTest('validation inventory resumes a failed application sidecar write with the original frozen identity', {
  category: 'unit', reason: 'Executes the production validation persistence boundary with real atomic writes and a controlled filesystem failure; rereads both frozen files and rejects changed operation or product identities on retry.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'validation-products-'))
  const releases = fixtureCurrentMainCandidate([fixtureRelease('control-cli', '1.0.0', [], { hostApi: 'operator-cli-v1' })], [], 'catalog').components.map(item => item.release)
  const products = { server: createProductRelease('server', '1.0.0', releases, '2026-11-16T00:00:00.000Z') }
  const identity = { deploymentId: 'a'.repeat(64), nodeId: 'dedicated', origin: 'https://test.example' }
  const sidecar = join(root, 'releases.json.products.json')
  try {
    await mkdir(sidecar)
    await assert.rejects(retainValidationInventory(root, releases, products, identity), error => ['EISDIR', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''))
    assert.deepEqual(JSON.parse(await readFile(join(root, 'releases.json'), 'utf8')), releases)
    await rm(sidecar, { recursive: true })
    const saved = await retainValidationInventory(root, releases, products, identity)
    assert.deepEqual(JSON.parse(await readFile(`${saved.releasesFile}.products.json`, 'utf8')), products)
    assert.deepEqual(await retainValidationInventory(root, releases, products, identity), saved)
    await assert.rejects(retainValidationInventory(root, releases, products, { ...identity, deploymentId: 'b'.repeat(64) }), /another deployment/)
    await assert.rejects(retainValidationInventory(root, releases, { server: createProductRelease('server', '1.0.1', releases, '2026-11-16T00:00:00.000Z') }, identity), /another deployment/)
    assert.deepEqual(JSON.parse(await readFile(sidecar, 'utf8')), products)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('catalog with future client UI metadata allows control-host listing and self-upgrade while rejecting direct planning or installation of unknown client metadata', {
  category: 'unit',
  reason: 'Prevents chicken-and-egg self-upgrade deadlock when future platform components or client host APIs enter the immutable catalog, while preserving fail-closed planning, admission, install-plan and base-update checks.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'future-catalog-compat-'))
  try {
    const controlV1 = fixtureRelease('control-host', '1.0.0', [], { type: 'platform', hostApi: 'server-host-v1' })
    const controlV2 = fixtureRelease('control-host', '2.0.0', [], { type: 'platform', hostApi: 'server-host-v1' })
    const businessV1 = fixtureRelease('business-host', '1.0.0', [], { type: 'platform', hostApi: 'server-host-v1' })
    const futurePlatform = {
      ...fixtureRelease('client-future-bridge', '2.0.0', [], { type: 'platform', hostApi: 'component-v1' }),
      supportedUiApis: ['11'],
    }
    const futureClientPlugin = {
      ...fixtureRelease('future-ui-plugin', '2.0.0', [], { type: 'feature', hostApi: '7' }),
      uiApi: '11',
    }
    const futureServerPlugin = {
      ...fixtureRelease('future-server-plugin', '2.0.0', [], { type: 'feature', hostApi: 'server-v6' }),
    }
    const coreV1 = { ...fixtureRelease('client-core', '1.0.0', [], { type: 'platform', hostApi: 'component-v1' }), supportedUiApis: ['2', '3', '4', '5', '6', '7', '8', '9', '10'] }
    const snapshot: ReleaseCatalogSnapshot = {
      schemaVersion: 2,
      revision: 'a'.repeat(64),
      releases: {
        'control-host': { '1.0.0': controlV1, '2.0.0': controlV2 },
        'business-host': { '1.0.0': businessV1 },
        'client-core': { '1.0.0': coreV1 },
        'client-future-bridge': { '2.0.0': futurePlatform },
        'future-ui-plugin': { '2.0.0': futureClientPlugin },
        'future-server-plugin': { '2.0.0': futureServerPlugin },
      },
      platform: {},
      bootstrap: {},
      features: {},
      combinations: {},
    }
    const catalog = createControlCatalog({
      options: {},
      releaseDir: join(root, 'releases'),
      deploymentEnvironment: 'test',
      npmRegistry: { registry: 'https://registry.example/npm/' },
      artifacts: {
        signedDownloadsAvailable: true,
        toolArchiveConfigured: false,
        signArtifactUrl: digest => `https://control.example/artifacts/sha256/${digest}`,
        archiveArtifact: async () => { throw new Error('unexpected archiveArtifact') },
        npmExport: async () => { throw new Error('unexpected npmExport') },
        npmDownload: async () => { throw new Error('unexpected npmDownload') },
        exportTool: async () => { throw new Error('unexpected exportTool') },
      },
      remoteCatalog: async () => snapshot,
      businessIdentity: async () => ({ componentId: 'business-host', version: businessV1.version, sha256: businessV1.sha256 }),
    })

    const allReleases = await catalog.listReleases(undefined, snapshot)
    assert.ok(allReleases.some(item => item.componentId === 'control-host' && item.version === '2.0.0'))
    const latestHosts = await catalog.latestHostReleases(snapshot)
    assert.equal(latestHosts.control?.version, '2.0.0')

    const serverBaseline: DeploymentBaseline = {
      nodeId: 'server',
      role: 'server',
      components: [
        { release: controlV1, installation: { version: controlV1.version, digest: controlV1.sha256, artifactSha256: controlV1.sha256, enabled: true } },
        { release: businessV1, installation: { version: businessV1.version, digest: businessV1.sha256, artifactSha256: businessV1.sha256, enabled: true } },
      ],
    }
    const clientBaseline: DeploymentBaseline = {
      nodeId: 'client-1',
      role: 'client',
      platform: 'win32',
      components: [
        { release: coreV1, installation: { version: coreV1.version, digest: coreV1.sha256, artifactSha256: coreV1.sha256, enabled: true } },
      ],
    }
    const controlUpgradePlan = analyzeDeploymentPlan({
      catalogRevision: snapshot.revision,
      releases: allReleases,
      baselines: [serverBaseline, clientBaseline],
      nodeIds: [],
      targets: [{ componentId: 'control-host', version: '2.0.0' }],
      scope: 'server',
      createdBy: 'admin',
      createdAt: at,
      prepareTimeoutMs: 60_000,
    })
    assert.equal(controlUpgradePlan.plan.hosts.length, 1)
    assert.equal(controlUpgradePlan.plan.hosts[0]!.components.find(item => item.release.componentId === 'control-host')?.release.version, '2.0.0')

    assert.throws(() => analyzeDeploymentPlan({
      catalogRevision: snapshot.revision,
      releases: allReleases,
      baselines: [serverBaseline, clientBaseline],
      nodeIds: ['client-1'],
      targets: [{ componentId: 'client-future-bridge', version: '2.0.0' }],
      scope: 'client',
      createdBy: 'admin',
      createdAt: at,
      prepareTimeoutMs: 60_000,
    }), /invalid supported UI APIs: client-future-bridge/)

    assert.throws(() => analyzeDeploymentPlan({
      catalogRevision: snapshot.revision,
      releases: allReleases,
      baselines: [serverBaseline, clientBaseline],
      nodeIds: ['client-1'],
      targets: [{ componentId: 'future-ui-plugin', version: '2.0.0' }],
      scope: 'client',
      clientValidationMode: 'version',
      createdBy: 'admin',
      createdAt: at,
      prepareTimeoutMs: 60_000,
    }), /unsupported host API: future-ui-plugin\/7/)

    assert.throws(() => analyzeDeploymentPlan({
      catalogRevision: snapshot.revision,
      releases: allReleases,
      baselines: [serverBaseline],
      nodeIds: [],
      targets: [{ componentId: 'future-server-plugin', version: '2.0.0' }],
      scope: 'server',
      createdBy: 'admin',
      createdAt: at,
      prepareTimeoutMs: 60_000,
    }), /unsupported host API: future-server-plugin\/server-v6/)

    const node: StoredNode = {
      id: 'client-1', userId: 'u1', hostname: 'win-1', platform: 'win32-x64', clientUpdateProtocol: 1,
      health: 'healthy', enrolledAt: at, lastSeenAt: at,
      components: [{ id: 'client-core', type: 'platform', version: coreV1.version, health: 'healthy',
        installation: { version: coreV1.version, digest: coreV1.sha256, artifactSha256: coreV1.sha256, enabled: true } }],
    } as unknown as StoredNode
    const admissionDeps = {
      withStore: async <T>(work: () => Promise<T>) => work(),
      assertNotHeld: () => {},
      snapshotNodes: () => [structuredClone(node)],
      currentNodes: () => [structuredClone(node)],
      executions: () => [],
      previews: () => [],
      environmentPlugins: () => ({ disabled: [], config: {} }),
      prepareTimeoutMs: 60_000,
      timestamp: () => at,
      serverComponents: async () => [],
      catalog: async () => ({ revision: snapshot.revision, releases: allReleases, baselineReleases: allReleases }),
    }
    await assert.rejects(admitProtocolOneClientUpdate(admissionDeps, {
      nodeIds: ['client-1'],
      targets: [{ componentId: 'client-future-bridge', version: '2.0.0' }],
      requestKey: 'c'.repeat(64),
      requestExpiresAt: deadline,
    }, { userId: 'admin', username: 'admin', role: 'admin' } as never), /invalid supported UI APIs: client-future-bridge/)

    await assert.rejects(admitProtocolOneClientUpdate(admissionDeps, {
      nodeIds: ['client-1'],
      targets: [{ componentId: 'future-ui-plugin', version: '2.0.0' }],
      requestKey: 'd'.repeat(64),
      requestExpiresAt: deadline,
    }, { userId: 'admin', username: 'admin', role: 'admin' } as never), /unsupported host API: future-ui-plugin\/7/)

    assert.throws(() => checkedInstallArtifact({
      componentId: 'client-future-bridge', version: '2.0.0', type: 'platform', hostApi: 'component-v1',
      supportedUiApis: ['11'], publisher: 'icode-teams-official', size: 128, sha256: futurePlatform.sha256,
      dependencies: [], url: `https://control.example/artifacts/sha256/${futurePlatform.sha256}`,
    }), /invalid supported UI APIs: client-future-bridge/)

    const baseReleases = clientPlatformIds.map(id => ({
      ...fixtureRelease(id, '1.0.0', [], { type: 'platform', hostApi: 'component-v1', size: 128 }),
      artifact: `https://control.example/artifacts/sha256/${'e'.repeat(64)}`,
      ...(id === 'client-daemon' ? { supportedUiApis: ['11'] } : {}),
    }))
    const badBaseBody = { schemaVersion: 1 as const, nodeId: 'client-1', candidateId: 'f'.repeat(64), catalogRevision: snapshot.revision, releases: baseReleases }
    assert.throws(() => checkedBaseUpdatePlan({ ...badBaseBody, id: baseUpdatePlanId(badBaseBody) }, 'client-1', 'https://control.example'), /invalid supported UI APIs: client-daemon/)

    const api10Plugin = { ...fixtureRelease('ui-api10-plugin', '1.0.0', [], { type: 'feature', hostApi: '6' }), sourceKind: 'teams' as const, uiApi: '10' }
    const api10Hosts = ['client-core', 'client-ui', 'client-installer', 'client-web-gateway'].map(id => ({
      ...fixtureRelease(id, '2.0.0', [], { type: 'platform', hostApi: 'component-v1' }),
      supportedUiApis: ['2', '3', '4', '5', '6', '7', '8', '9', '10'],
    }))
    const api10Node = {
      id: 'client-1',
      components: api10Hosts.map(release => ({
        id: release.componentId, type: 'platform' as const, version: release.version, health: 'healthy' as const,
        installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true },
      })),
    }
    const api10Plan: FrozenDeploymentPlan = {
      id: '1'.repeat(64), schemaVersion: 2, catalogRevision: snapshot.revision, createdBy: 'admin', createdAt: at, prepareDeadline: deadline,
      hosts: [{
        nodeId: 'client-1', role: 'client', requiresConfirmation: false, validationMode: 'version',
        transactionComponentIds: [api10Plugin.componentId],
        components: [{ release: api10Plugin, baseline: null, enabled: true, change: true }],
      }],
    }
    assert.doesNotThrow(() => assertClientVersionCompatibility(api10Plan, [api10Node], [...api10Hosts, api10Plugin], { nodeId: 'server', role: 'server', components: [] }, []))
    const oldGatewayHosts = api10Hosts.map(h => h.componentId === 'client-web-gateway' ? { ...h, supportedUiApis: ['9'] } : h)
    assert.throws(() => assertClientVersionCompatibility(api10Plan, [api10Node], [...oldGatewayHosts, api10Plugin], { nodeId: 'server', role: 'server', components: [] }, []), /client-web-gateway.*does not declare support/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
