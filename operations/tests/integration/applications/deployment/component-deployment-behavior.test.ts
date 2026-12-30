// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { release, installed, controllerFixture } from '../../../support/deployment/controller-fixture.js'
import { packHookWriterGit } from '../../../../../business/domain/hook-writer-git/pack.js'
import { packHookManagement } from '../../../../../business/foundation/hook-management/pack.js'
import declaredVersions from '../../../../../engineering/release/versions.json' with { type: 'json' }
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BundleArtifact } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { createDeploymentPlan } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { packAccountAccess } from '../../../../../business/foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../../../business/foundation/account-access/src/service/pack.js'
import { packTeamGroups } from '../../../../../business/foundation/team-groups/src/client/pack.js'
import { packTeamGroupsService } from '../../../../../business/foundation/team-groups/src/service/pack.js'
import { packAuthManagement } from '../../../../../business/foundation/auth-management/src/client/pack.js'
import { packAuthManagementService } from '../../../../../business/foundation/auth-management/src/service/pack.js'
import { packAgentManagement } from '../../../../../business/foundation/agent-management/src/client/pack.js'
import { packAgentAdapterIcode } from '../../../../../business/domain/agent-adapter-icode/pack.js'
import { packChrysReleaseCatalog } from '../../../../../business/domain/agent-adapter-icode/src/service/pack.js'
import { packAgentAdapterOpenCode } from '../../../../../business/domain/agent-adapter-opencode/pack.js'
import { packAgentAdapterPi } from '../../../../../business/domain/agent-adapter-pi/pack.js'
import { packAgentAdapterCodex } from '../../../../../business/domain/agent-adapter-codex/pack.js'
import { packAgentAdapterDsh } from '../../../../../business/domain/agent-adapter-dsh/pack.js'
import { packAgentAdapterClaudeCode } from '../../../../../business/domain/agent-adapter-claude-code/pack.js'
import { packAgentAdapterAgy } from '../../../../../business/domain/agent-adapter-agy/pack.js'
import { packAgentExecution } from '../../../../../business/foundation/agent-execution/pack.js'
import { packDataAccess, packDataAccessServer } from '../../../../../business/domain/data-access/pack.js'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../../engineering/release/contracts/ui-api.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import { fixtureMainCandidate, fixtureRelease } from '../../../../../engineering/tests/support/release/main-candidate.js'

type PackedClient = BundleArtifact
type PackedServer = Omit<ReleaseManifest, 'artifact' | 'sha256' | 'publisher'> & { files: Record<string, string> }

async function packedReleases(root: string): Promise<ReleaseManifest[]> {
  await mkdir(root, { recursive: true })
  const clients: Array<[string, (version: string, file: string) => Promise<PackedClient>]> = [
    ['account-access', packAccountAccess],
    ['team-groups', packTeamGroups],
    ['auth-management', packAuthManagement],
    ['agent-adapter-opencode', packAgentAdapterOpenCode],
    ['agent-adapter-codex', packAgentAdapterCodex],
    ['agent-adapter-pi', packAgentAdapterPi], ['agent-adapter-dsh', packAgentAdapterDsh], ['agent-adapter-claude-code', packAgentAdapterClaudeCode], ['agent-adapter-agy', packAgentAdapterAgy], ['hook-writer-git', packHookWriterGit], ['hook-management', packHookManagement], ['agent-execution', packAgentExecution],
    ['agent-management', packAgentManagement],
    ['agent-adapter-icode', packAgentAdapterIcode],
    ['data-access', packDataAccess],
  ]
  const servers: Array<[string, (version: string, file: string) => Promise<unknown>]> = [
    ['account-access-server', packAccountService],
    ['team-groups-server', packTeamGroupsService],
    ['auth-management-server', packAuthManagementService],
    ['data-access-server', packDataAccessServer],
    ['chrys-release-catalog-server', packChrysReleaseCatalog],
  ]
  const releases: ReleaseManifest[] = []
  for (const [id, pack] of clients) {
    const file = join(root, `${id}.json`)
    const artifact = await pack((id === 'account-access' || id === 'data-access' || id === 'team-groups' || id === 'agent-adapter-icode' || id === 'agent-adapter-codex' || id === 'agent-adapter-opencode' || id === 'agent-adapter-pi' || id === 'agent-adapter-dsh' || id === 'agent-adapter-claude-code' || id === 'agent-adapter-agy' || id === 'agent-execution' || id === 'agent-management') ? declaredVersions.components[id] : '1.0.0', file)
    artifact.manifest.sourceKind = 'teams'
    const bytes = Buffer.from(JSON.stringify(artifact))
    await writeFile(file, bytes)
    releases.push({ ...artifact.manifest, componentId: artifact.manifest.id, artifact: `file://${file}`, sha256: sha256(bytes), publisher: 'icode-teams-official' })
  }
  for (const [id, pack] of servers) {
    const file = join(root, `${id}.json`)
    await pack((id === 'data-access-server' || id === 'team-groups-server' || id === 'account-access-server' || id === 'chrys-release-catalog-server') ? declaredVersions.components[id] : '1.0.0', file)
    const bytes = await readFile(file)
    const artifact = JSON.parse(bytes.toString('utf8')) as PackedServer
    releases.push({ ...artifact, artifact: `file://${file}`, sha256: sha256(bytes), publisher: 'icode-teams-official' })
  }
  return releases
}

function declaredClosure(releases: ReleaseManifest[], componentId: string) {
  const selected = new Map<string, ReleaseManifest>()
  const visit = (id: string) => {
    if (selected.has(id)) return
    const release = releases.find(item => item.componentId === id)
    if (!release) return
    selected.set(id, release)
    for (const dependency of release.dependencies ?? []) if (!dependency.optional) visit(dependency.componentId)
  }
  visit(componentId)
  return [...selected.values()]
}

function planFor(releases: ReleaseManifest[], componentIds: string[]) {
  const targets = componentIds.map(componentId => releases.find(item => item.componentId === componentId)!)
  const platform: ReleaseManifest[] = ([...uiApiHostComponentIds, 'client-cli'] as const).map(componentId => ({
    componentId, version: declaredVersions.components[componentId], hostApi: 'component-v1',
    ...(uiApiHostComponentIds.some(id => id === componentId) ? { supportedUiApis: [...SUPPORTED_UI_API_VERSIONS] } : {}), dependencies: [],
    artifact: `https://example.test/${componentId}.json`,
    sha256: sha256(Buffer.from(componentId)), publisher: 'icode-teams-official',
  }))
  return createDeploymentPlan({
    catalogRevision: 'a'.repeat(64), releases: [...releases, ...platform], targets, nodeIds: ['client'],
    baselines: [{ nodeId: 'server', role: 'server', components: [] }, { nodeId: 'client', role: 'client', components: platform.map(release => ({
      release, installation: { version: release.version, digest: release.sha256, artifactSha256: release.sha256, enabled: true },
    })) }],
    createdBy: 'test', createdAt: '2026-09-17T00:00:00.000Z', prepareTimeoutMs: 60_000,
  })
}

const pairedExpectations = [
  ['account-access', 'account-access-server'],
  ['team-groups', 'team-groups-server'],
  ['auth-management', 'auth-management-server'],
  ['data-access', 'data-access-server'],
] as const

for (const [clientId, requiredServerId] of pairedExpectations) caseTest(
  `explicit ${clientId} dependency set plans its declared service ${requiredServerId}`,
  { category: 'harness', reason: 'Uses real pack output and the deployment planner; the expected business pairing is not derived from the Manifest under test.' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'icode-component-deployment-'))
    try {
      const releases = await packedReleases(root)
      const plan = planFor(releases, declaredClosure(releases, clientId).map(item => item.componentId))
      const serviceIds = plan.hosts.find(host => host.role === 'server')!.components.map(item => item.release.componentId)
      checkpoint.ok(serviceIds.includes(requiredServerId), `${clientId} omitted required ${requiredServerId}: ${serviceIds.join(', ')}`)
    } finally { await rm(root, { recursive: true, force: true }) }
  },
)

caseTest('Agent management plans only its foundation dependencies while Chrys runtime declares its catalog service', {
  category: 'harness', reason: 'Foundation agent-management stays decoupled from adapters via SPI while agent-adapter-icode declares its own Chrys catalog service dependency.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-component-deployment-'))
  try {
    const releases = await packedReleases(root)
    const oldExecution = releases.map(release => release.componentId === 'agent-execution' ? { ...release, version: '1.0.0' } : release)
    checkpoint.throws(() => planFor(oldExecution, declaredClosure(oldExecution, 'agent-management').map(item => item.componentId)), /requires agent-execution@/)
    const plan = planFor(releases, declaredClosure(releases, 'agent-management').map(item => item.componentId))
    checkpoint.deepEqual(plan.hosts.find(host => host.role === 'server')!.components.map(item => item.release.componentId).sort(), ['account-access-server'])
    const client = plan.hosts.find(host => host.role === 'client')!
    checkpoint.deepEqual(client.components.filter(item => !item.change).map(item => item.release.componentId).sort(), ['client-cli', 'client-core', 'client-installer', 'client-ui'])
    checkpoint.deepEqual(client.components.filter(item => item.change).map(item => item.release.componentId).sort(),
      ['account-access', 'agent-execution', 'agent-management', 'hook-management'])
    const icodePlan = planFor(releases, declaredClosure(releases, 'agent-adapter-icode').map(item => item.componentId))
    checkpoint.deepEqual(icodePlan.hosts.find(host => host.role === 'server')!.components.map(item => item.release.componentId).sort(), ['account-access-server', 'chrys-release-catalog-server'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('data-access planning rejects a missing required service release', {
  category: 'harness', reason: 'Independent business expectation verifies a narrow client selection fails instead of silently omitting its called service.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-component-deployment-'))
  try {
    const releases = (await packedReleases(root)).filter(item => item.componentId !== 'data-access-server')
    const targets = declaredClosure(releases, 'data-access').map(item => item.componentId)
    checkpoint.throws(() => planFor(releases, targets), /eligible deployment release missing: data-access-server/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('data-access planning rejects an incompatible required service release', {
  category: 'harness', reason: 'Real client metadata and planner must enforce the independently expected service compatibility range.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-component-deployment-'))
  try {
    const releases = await packedReleases(root)
    const service = releases.find(item => item.componentId === 'data-access-server')!
    service.version = '2.0.0'
    const targets = declaredClosure(releases, 'data-access').map(item => item.componentId)
    checkpoint.throws(() => planFor(releases, targets), /requires data-access-server@.*target 2.0.0/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('ordinary client upgrades recheck Service compatibility without adding Service execution', {
  category: 'harness', reason: 'The legacy Control entry must reject Service drift before authorizing an exact client-only upgrade.',
}, async () => {
  const consumer = release('consumer', '1.0.0', '5')
  const next = { ...release('consumer', '2.0.0', '5'),
    dependencies: [{ componentId: 'consumer-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' as const }] }
  const consumerServer = { ...release('consumer-server'), dependencies: [{ componentId: 'provider-server', range: '>=1.0.0-0 <2.0.0-0' }] }
  const providerServer = release('provider-server')
  const server = [installed(consumerServer), installed(providerServer)]
  const { controller } = controllerFixture(server, [{ id: 'client-a', lifecycle: 'active', platform: 'linux', components: [installed(consumer)] }],
    [consumer, next, consumerServer, providerServer])
  try {
    const preview = await controller.preview({ nodeIds: ['client-a'], targets: [{ componentId: next.componentId, version: next.version }], scope: 'client' }, 'owner')
    checkpoint.ok(preview.plan, JSON.stringify(preview.blockingReasons))
    checkpoint.deepEqual(preview.plan!.hosts.find(host => host.role === 'server')!.components, [])
    checkpoint.deepEqual(preview.plan!.hosts.find(host => host.nodeId === 'client-a')!.components.filter(item => item.change).map(item => item.release.version), [next.version])
    server.splice(0, 1, installed({ ...consumerServer, version: '2.0.0' }))
    await checkpoint.rejects(controller.start(preview.id, 'owner'), /consumer-server|isolated|required|eligible/i)
    checkpoint.equal(controller.snapshot().executions.length, 0)
    server.splice(0, 1, installed(consumerServer))
    checkpoint.equal((await controller.start(preview.id, 'owner')).childPlanId, preview.plan!.id)
  } finally { await controller.close() }
})

caseTest('legacy client compatibility rejects an incomplete Service dependency capture', {
  category: 'harness', reason: 'An incomplete dependency snapshot must block legacy delivery instead of treating an unobserved transitive Service provider as compatible.',
}, async () => {
  const consumer = release('consumer', '1.0.0', '5')
  const next = { ...release('consumer', '2.0.0', '5'), dependencies: [{ componentId: 'consumer-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' as const }] }
  const server = { ...release('consumer-server'), dependencies: [{ componentId: 'provider-server', range: '>=1.0.0-0 <2.0.0-0' }] }
  const { controller } = controllerFixture([installed(server)], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(consumer)] }],
    [consumer, next, server, release('provider-server')])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [next] }, 'owner')
    checkpoint.equal(preview.plan, undefined)
    checkpoint.ok(preview.blockingReasons?.some(reason => reason.includes('provider-server')))
    checkpoint.equal(controller.snapshot().executions.length, 0)
  } finally { await controller.close() }
})

for (const direction of ['consumer', 'provider'] as const) caseTest(`legacy client component preview rejects an incompatible ${direction} upgrade`, {
  category: 'harness', reason: 'Real Control preview and authorization must fence both directions of a breaking plugin protocol without starting an execution.',
}, async () => {
  const provider = release('native-adapter', '1.0.0', '5'), nextProvider = release('native-adapter', '2.0.0', '5')
  const consumer = { ...release('resource-manager', '1.0.0', '5'), dependencies: [{ componentId: provider.componentId, range: '>=1.0.0-0 <2.0.0-0' }] }
  const nextConsumer = { ...release('resource-manager', '2.0.0', '5'), dependencies: [{ componentId: provider.componentId, range: '>=2.0.0-0 <3.0.0-0' }] }
  const target = direction === 'consumer' ? nextConsumer : nextProvider
  const { controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(consumer), installed(provider)] }],
    [consumer, provider, nextConsumer, nextProvider])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [target] }, 'owner')
    checkpoint.equal(preview.plan, undefined)
    checkpoint.ok(preview.blockingReasons?.some(reason => reason.includes('native-adapter')))
    await checkpoint.rejects(controller.start(preview.id, 'owner'), /native-adapter|可执行|blocked/i)
    checkpoint.equal(controller.snapshot().executions.length, 0)
  } finally { await controller.close() }
})

caseTest('legacy client component authorization rechecks the retained provider and allows the matched pair', {
  category: 'harness', reason: 'Real legacy Control requests must validate the current provider during authorization while keeping the exact coordinated upgrade executable.',
}, async () => {
  const provider = release('native-adapter', '1.0.0', '5'), nextProvider = release('native-adapter', '2.0.0', '5')
  const consumer = { ...release('resource-manager', '1.0.0', '5'), dependencies: [{ componentId: provider.componentId, range: '>=1.0.0-0 <2.0.0-0' }] }
  const nextConsumer = { ...release('resource-manager', '2.0.0', '5'), dependencies: [{ componentId: provider.componentId, range: '>=2.0.0-0 <3.0.0-0' }] }
  const { controller, state } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(consumer), installed(nextProvider)] }],
    [consumer, provider, nextConsumer, nextProvider])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [nextConsumer] }, 'owner')
    checkpoint.ok(preview.plan)
    state.current.nodes[0]!.components[1] = installed(provider)
    await checkpoint.rejects(controller.start(preview.id, 'owner'), /native-adapter/)
    checkpoint.equal(controller.snapshot().executions.length, 0)
    const paired = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [nextConsumer, nextProvider] }, 'owner')
    checkpoint.ok(paired.plan)
    checkpoint.deepEqual(paired.plan!.hosts.find(host => host.nodeId === 'ordinary')!.components.filter(item => item.change).map(item => item.release.componentId), ['native-adapter', 'resource-manager'])
    checkpoint.equal((await controller.start(paired.id, 'owner')).childPlanId, paired.plan!.id)
  } finally { await controller.close() }
})

caseTest('queued legacy client upgrade rechecks compatibility when freezing its execution', {
  category: 'harness', reason: 'A previously authorized queued request must not bypass dependency admission after its retained provider changes.',
}, async () => {
  const provider = release('native-adapter', '1.0.0', '5'), currentProvider = release('native-adapter', '2.0.0', '5')
  const before = release('resource-manager', '1.0.0', '5')
  const next = { ...release('resource-manager', '2.0.0', '5'), dependencies: [{ componentId: provider.componentId, range: '>=2.0.0-0 <3.0.0-0' }] }
  const { state, controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before), installed(currentProvider)] }],
    [before, next, provider, currentProvider])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [next] }, 'owner')
    checkpoint.ok(preview.plan)
    const queued = state.current.deploymentPreviews[0] as unknown as { plan?: unknown; authorizedAt?: string; predecessorHosts: unknown[]; error?: string; childPlanId?: string }
    delete queued.plan
    queued.authorizedAt = new Date().toISOString()
    queued.predecessorHosts = []
    state.current.nodes[0]!.components[1] = installed(provider)
    await controller.wake()
    checkpoint.match(queued.error!, /native-adapter/)
    checkpoint.equal(queued.childPlanId, undefined)
    checkpoint.equal(controller.snapshot().executions.length, 0)
  } finally { await controller.close() }
})

caseTest('legacy compatibility still rejects a mismatched provider beside missing historical proof', {
  category: 'harness', reason: 'An unrelated unverified local member must retain its legacy upgrade policy without causing the entire dependency check to be skipped.',
}, async () => {
  const provider = release('native-adapter', '1.0.0', '5')
  const before = release('resource-manager', '1.0.0', '5')
  const next = { ...release('resource-manager', '2.0.0', '5'), dependencies: [{ componentId: provider.componentId, range: '>=2.0.0-0 <3.0.0-0' }] }
  const local = installed(release('local-retained', '1.0.0', '5'))
  delete local.installation!.artifactSha256
  const { controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before), installed(provider), local] }], [before, next, provider])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [next] }, 'owner')
    checkpoint.equal(preview.plan, undefined)
    checkpoint.ok(preview.blockingReasons?.some(reason => reason.includes('native-adapter')))
    checkpoint.equal(controller.snapshot().executions.length, 0)
  } finally { await controller.close() }
})

caseTest('legacy compatibility rejects a cycle introduced by an otherwise version-compatible partial update', {
  category: 'harness', reason: 'The actual post-upgrade graph can contain a mixed-generation cycle even when every individual version range matches.',
}, async () => {
  const before = release('consumer-a', '1.0.0', '5')
  const provider = { ...release('consumer-b', '1.0.0', '5'), dependencies: [{ componentId: before.componentId, range: '>=1.0.0-0 <3.0.0-0' }] }
  const next = { ...release('consumer-a', '2.0.0', '5'), dependencies: [{ componentId: provider.componentId, range: '>=1.0.0-0 <2.0.0-0' }] }
  const { controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before), installed(provider)] }], [before, next, provider])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [next] }, 'owner')
    checkpoint.equal(preview.plan, undefined)
    checkpoint.ok(preview.blockingReasons?.some(reason => /cycle/.test(reason)))
  } finally { await controller.close() }
})

caseTest('legacy compatibility checks the actual UI hosts before delivering a newer UI contract', {
  category: 'harness', reason: 'A published plugin can require a newer UI API than retained platform members support even when native dependencies are otherwise valid.',
}, async () => {
  const before = release('consumer', '1.0.0', '5')
  const next = { ...release('consumer', '2.0.0', '5'), uiApi: '6' }
  const hosts = ['client-core', 'client-ui', 'client-installer'].map(id => ({ ...release(id, '1.0.0', 'component-v1'), type: 'platform' as const, supportedUiApis: ['5'] }))
  const { controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before), ...hosts.map(host => installed(host, 'platform'))] }], [before, next, ...hosts])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [next] }, 'owner')
    checkpoint.equal(preview.plan, undefined)
    checkpoint.ok(preview.blockingReasons?.some(reason => reason.includes('UI API 6')))
  } finally { await controller.close() }
})

for (const queued of [false, true]) caseTest(`legacy client ${queued ? 'queued freezing' : 'authorization'} permits unrelated publications after preview`, {
  category: 'harness', reason: 'Uses the production preview/start queue and a changing catalog; unrelated publications must neither replace the frozen target nor strand an authorized request.',
}, async () => {
  const before = release('feature-client', '1.0.0', '5'), target = release('feature-client', '2.0.0', '5')
  const blocker = release('other-client', '1.0.0', '5'), blockerTarget = release('other-client', '2.0.0', '5')
  const releases = [before, target, blocker, blockerTarget]
  let catalog = { revision: 'f'.repeat(64), releases, baselineReleases: releases }
  const { controller, state } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before), installed(blocker)] }],
    releases, undefined, undefined, { catalog: async () => structuredClone(catalog) })
  try {
    if (queued) {
      const predecessor = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [blockerTarget] }, 'owner')
      await controller.start(predecessor.id, 'owner')
    }
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [target] }, 'owner')
    if (queued) {
      const authorized = await controller.start(preview.id, 'owner')
      checkpoint.ok(authorized.authorizedAt)
      checkpoint.equal(authorized.childPlanId, undefined)
      checkpoint.equal(authorized.predecessorHosts.length, 1)
    }
    const unrelated = release('unrelated-client', '1.0.0', '5')
    catalog = { revision: 'e'.repeat(64), releases: [...releases, unrelated], baselineReleases: [...releases, unrelated] }
    if (queued) {
      for (const host of (state.current.deployments[0] as StoredDeploymentExecution).hosts) host.phase = 'completed'
      state.current.nodes[0]!.components[1] = installed(blockerTarget)
      await controller.wake()
    } else await controller.start(preview.id, 'owner')
    const snapshot = controller.snapshot(), completedPreview = snapshot.previews.find(item => item.id === preview.id)!
    checkpoint.equal(completedPreview.error, undefined)
    checkpoint.ok(completedPreview.childPlanId)
    checkpoint.equal((state.current.deploymentPreviews as StoredDeploymentPreview[]).find(item => item.id === preview.id)!.catalogRevision,
      preview.catalogRevision, 'the original request identity keeps its historical catalog revision')
    const execution = (state.current.deployments as StoredDeploymentExecution[]).find(item => item.requestId === preview.id)!
    checkpoint.ok(execution)
    checkpoint.deepEqual(execution.plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item =>
      [item.release.componentId, item.release.version, item.release.sha256])), [[target.componentId, target.version, target.sha256]])
  } finally { await controller.close() }
})

for (const change of ['withdrawn', 'changed'] as const) caseTest(`legacy authorization rejects its ${change} target even when the catalog advances`, {
  category: 'harness', reason: 'Permitting unrelated catalog changes must not admit a removed target or replace the exact artifact selected by the preview.',
}, async () => {
  const before = release('feature-client', '1.0.0', '5'), target = release('feature-client', '2.0.0', '5')
  let catalog = { revision: 'f'.repeat(64), releases: [before, target], baselineReleases: [before, target] }
  const { controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before)] }],
    catalog.releases, undefined, undefined, { catalog: async () => structuredClone(catalog) })
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [target] }, 'owner')
    checkpoint.ok(preview.plan)
    catalog = { ...catalog, revision: 'e'.repeat(64), releases: change === 'withdrawn' ? [before] : [before, { ...target, sha256: 'c'.repeat(64) }] }
    await checkpoint.rejects(controller.start(preview.id, 'owner'), /withdrawn or changed/)
    checkpoint.equal(controller.snapshot().executions.length, 0)
    checkpoint.equal(controller.snapshot().previews[0]!.authorizedAt, undefined)
  } finally { await controller.close() }
})

caseTest('legacy authorization rejects a catalog change during its own compatibility capture', {
  category: 'harness', reason: 'A fresh authorization baseline permits earlier unrelated releases while still rejecting inconsistent reads within the current admission.',
}, async () => {
  const before = release('feature-client', '1.0.0', '5'), target = release('feature-client', '2.0.0', '5')
  let racing = false
  const { controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before)] }],
    [before, target], undefined, undefined, { catalog: async (_references, selection) => ({
      revision: (racing && selection === 'immutable' ? 'e' : 'f').repeat(64), releases: [before, target], baselineReleases: [before, target],
    }) })
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [target] }, 'owner')
    checkpoint.ok(preview.plan)
    racing = true
    await checkpoint.rejects(controller.start(preview.id, 'owner'), /catalog changed during client compatibility admission/)
    checkpoint.equal(controller.snapshot().executions.length, 0)
    checkpoint.equal(controller.snapshot().previews[0]!.authorizedAt, undefined)
  } finally { await controller.close() }
})

caseTest('MAIN original client preview recovery permits unrelated publications without replacing its intent', {
  category: 'harness', reason: 'Recovery must compare fresh admission reads while preserving the original request, candidate and selected artifacts.',
}, async () => {
  const before = fixtureRelease('feature-client', '1.0.0', [], { hostApi: '5' }), target = fixtureRelease('feature-client', '2.0.0', [], { hostApi: '5' })
  const candidate = fixtureMainCandidate([target])
  let catalog = { candidate, revision: 'f'.repeat(64), releases: [target], baselineReleases: [before, target] }
  const { controller, state } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before)] }],
    catalog.baselineReleases, undefined, undefined, { mainInstance: true, executionReleases: async () => catalog.releases,
      mainClientAdmission: async () => ({ candidate, accepted: true, validationNodeIds: [] }), catalog: async () => structuredClone(catalog) })
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [], allLatest: true, installedOnly: true, mainRollout: true }, 'owner')
    checkpoint.ok(preview.plan)
    const stored = state.current.deploymentPreviews[0] as StoredDeploymentPreview
    delete stored.plan
    const unrelated = fixtureRelease('unrelated-client', '1.0.0', [], { hostApi: '5' })
    catalog = { ...catalog, revision: 'e'.repeat(64), baselineReleases: [...catalog.baselineReleases, unrelated] }
    const recovered = await controller.refreshMainRolloutPreview(preview.id, 'owner')
    checkpoint.equal(recovered.id, preview.id)
    checkpoint.equal(recovered.catalogRevision, preview.catalogRevision)
    checkpoint.equal(recovered.candidateId, candidate.id)
    checkpoint.ok(recovered.plan)
    checkpoint.deepEqual(recovered.plan!.hosts.flatMap(host => host.components.filter(item => item.change).map(item =>
      [item.release.componentId, item.release.version, item.release.sha256])), [[target.componentId, target.version, target.sha256]])
    checkpoint.equal(controller.snapshot().previews.length, 1)
    checkpoint.equal(controller.snapshot().executions.length, 0)
  } finally { await controller.close() }
})

for (const binding of ['none', 'withdrawn', 'other'] as const) caseTest(`queued historical client candidate handles ${binding} binding without replacing its identity`, {
  category: 'harness', reason: 'An archived queue may retain an independently eligible candidate after the current binding is removed; it must preserve that candidate and its artifacts.',
}, async () => {
  const before = fixtureRelease('feature-client', '1.0.0', [], { hostApi: '5' }), target = fixtureRelease('feature-client', '2.0.0', [], { hostApi: '5' })
  const releases = [target], baselineReleases = [before, target], candidate = fixtureMainCandidate(releases)
  const otherCandidate = fixtureMainCandidate([...releases, fixtureRelease('unrelated-client', '1.0.0', [], { hostApi: '5' })])
  let bound = true
  const { controller, state } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before)] }],
    baselineReleases, undefined, undefined, { executionReleases: async () => releases,
      executionCandidates: async () => !bound && binding === 'withdrawn' ? [] : [candidate],
      catalog: async () => structuredClone({ ...(bound ? { candidate } : binding === 'other' ? { candidate: otherCandidate } : {}),
        revision: (bound ? 'f' : 'e').repeat(64), releases, baselineReleases }) })
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [target] }, 'owner')
    checkpoint.ok(preview.plan)
    const queued = state.current.deploymentPreviews[0] as StoredDeploymentPreview
    delete queued.plan
    queued.authorizedAt = new Date().toISOString()
    queued.predecessorHosts = []
    bound = false
    await controller.wake()
    const snapshot = controller.snapshot(), retained = snapshot.previews.find(item => item.id === preview.id)!
    if (binding !== 'none') {
      checkpoint.match(retained.error!, binding === 'withdrawn' ? /target was withdrawn/ : /candidate changed/)
      checkpoint.equal(retained.childPlanId, undefined)
      checkpoint.equal(snapshot.executions.length, 0)
      await controller.wake()
      checkpoint.equal(controller.snapshot().executions.length, 0, 'a rejected candidate is not automatically replayed')
      return
    }
    checkpoint.equal(retained.error, undefined)
    checkpoint.ok(retained.childPlanId)
    const execution = (state.current.deployments as StoredDeploymentExecution[]).find(item => item.requestId === preview.id)!
    checkpoint.equal(execution.plan.candidateId, candidate.id)
    checkpoint.deepEqual(execution.plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item =>
      [item.release.componentId, item.release.version, item.release.sha256])), [[target.componentId, target.version, target.sha256]])
  } finally { await controller.close() }
})
