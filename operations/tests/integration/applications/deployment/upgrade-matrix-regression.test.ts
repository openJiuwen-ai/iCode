// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { upgradeMatrixCoverage } from '../../../../../engineering/testing/upgrade-matrix-coverage.js'
import { createDeploymentController } from '../../../../applications/deployment/src/delivery/deployment-controller.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { HostPlanReceipt } from '../../../../applications/deployment/contracts/deployment-plan.js'
import { hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { checkFlowTests } from '../../../../../engineering/testing/flow-tests.js'

const expectedCases = [
  'B1-C', 'B1-S', 'B1-M', 'N2-C', 'N2-S', 'N2-M', 'B2-C', 'B2-S', 'B2-M',
  'B3-C', 'B3-S', 'B3-M', 'N1-C', 'N1-S', 'N1-M', 'N3-C', 'N3-S', 'N3-M',
  'N4-C', 'N4-S', 'N4-M', 'X1-C', 'X1-S', 'X1-M', 'X2-C', 'X2-S', 'E1',
] as const

function release(componentId: string, version: string, hostApi = '5', dependencies: ReleaseManifest['dependencies'] = []): ReleaseManifest {
  return { componentId, version, hostApi, dependencies, artifact: `${componentId}-${version}.tgz`,
    sha256: sha256(Buffer.from(`${componentId}@${version}`)), publisher: 'matrix-owner' }
}

function installed(item: ReleaseManifest): ComponentState {
  return { id: item.componentId, type: 'feature', version: item.version, health: 'healthy', dependencies: item.dependencies,
    installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true } }
}

const fixtureTempDirs: string[] = []
after(() => {
  for (const dir of fixtureTempDirs) rmSync(dir, { recursive: true, force: true })
})

function fixture(server: ComponentState[], clients: Array<{ id: string; components: ComponentState[] }>, releases: ReleaseManifest[]) {
  const dataDir = mkdtempSync(join(tmpdir(), 'icode-upgrade-matrix-'))
  fixtureTempDirs.push(dataDir)
  const nodes = clients.map(client => ({ id: client.id, lifecycle: 'active' as const, platform: 'linux' as const,
    hostname: client.id, lastSeenAt: '2026-09-23T00:00:00.000Z', components: client.components }))
  const state = { current: { nodes, deployments: [], deploymentPreviews: [], deploymentReleaseSnapshots: [], deploymentAuditRecords: [], hostDeployments: [] },
    withStore: async (run: () => Promise<unknown>) => run(), save: async () => {} }
  const preparations = new Map<string, { request: any; phase: string; installations: Record<string, unknown>; operations: never[]; admitted: boolean }>()
  const serverRecord = (id: string) => preparations.get(id)!
  const controller = createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir, prepareTimeoutMs: 60_000,
    offlineAfterMs: 60_000, now: () => Date.parse('2026-09-23T00:00:00.000Z'), observe: { event() {} }, runAdvance: async () => {},
    allowAutoConfirmCore: false, catalog: async () => ({ revision: 'f'.repeat(64), releases, baselineReleases: releases }),
    serverComponents: async () => server, artifact: async (item: ReleaseManifest) => Buffer.from(`${item.componentId}@${item.version}`), artifactUrl: () => 'https://example.test/artifact',
    business: {
      prepareDeployment: async (input: any) => {
        const { artifacts: _, ...request } = input
        const record = { request, phase: 'ready', installations: {}, operations: [] as never[], admitted: false }
        preparations.set(input.preparationId, record)
        return structuredClone(record)
      },
      executeDeployment: async (id: string) => {
        const record = serverRecord(id)
        for (const item of record.request.host.components.filter((item: any) => item.change)) {
          const next = installed(item.release)
          const index = server.findIndex(component => component.id === next.id)
          if (index < 0) server.push(next); else server[index] = next
        }
        record.phase = 'completed'; record.admitted = true
        record.installations = Object.fromEntries(hostTransactionComponents(record.request.host).map(item => [item.release.componentId,
          server.find(component => component.id === item.release.componentId)?.installation ?? null]))
        return structuredClone(record)
      },
      deployment: async (id: string) => structuredClone(serverRecord(id)),
      admitDeployment: async (id: string) => structuredClone(serverRecord(id)),
    }, prepareHosts: async () => 'ready', advanceHosts: async () => 'completed',
  } as unknown as Parameters<typeof createDeploymentController>[0])
  return { controller, state, server }
}

async function completeClient(controller: ReturnType<typeof createDeploymentController>, state: any, requestId: string, target: ReleaseManifest) {
  const execution = state.current.deployments.find((item: any) => item.requestId === requestId)
  assert.ok(execution, `execution for ${requestId} must exist`)
  const host = execution.plan.hosts.find((item: any) => item.nodeId === 'device-1')!
  const status = execution.hosts.find((item: any) => item.nodeId === 'device-1')!
  const receipt = (phase: HostPlanReceipt['phase']): HostPlanReceipt => ({ planId: execution.plan.id, nodeId: 'device-1', preparationId: status.preparationId,
    phase, confirmed: true, installations: Object.fromEntries(hostTransactionComponents(host).map(item => [item.release.componentId,
      phase === 'completed' ? item.release.componentId === target.componentId ? installed(target).installation! : item.baseline : item.baseline])) })
  assert.deepEqual((await controller.receive('device-1', [receipt('ready')])).errors, [])
  assert.equal((await controller.instructions('device-1', [])).instructions[0]?.action, 'execute')
  const node = state.current.nodes.find((item: any) => item.id === 'device-1')!
  node.components[node.components.findIndex((item: ComponentState) => item.id === target.componentId)] = installed(target)
  assert.deepEqual((await controller.receive('device-1', [receipt('completed')])).errors, [])
  assert.equal(status.phase, 'completed')
}

caseTest('upgrade matrix traceability validates exact tests, evidence levels, subcases and partial limitations', {
  category: 'harness', reason: 'Prevents a non-empty label or mismatched test name from being counted as behavioral coverage.',
}, () => {
  assert.deepEqual(upgradeMatrixCoverage.map(item => item.id).sort(), [...expectedCases].sort())
  assert.equal(new Set(upgradeMatrixCoverage.map(item => item.id)).size, expectedCases.length)
  const inventory = checkFlowTests(process.cwd())
  assert.deepEqual(inventory.errors, [])
  const tests = new Set(inventory.cases.map(item => `${item.file}\0${item.name}`))
  for (const item of upgradeMatrixCoverage) {
    assert.ok(item.evidence.length, `${item.id} has no evidence route`)
    if (['partial', 'retired'].includes(item.status)) assert.ok(item.limitation?.trim(), `${item.id} partial or retired coverage must state its boundary`)
    for (const evidence of item.evidence) {
      assert.ok(evidence.subcases.length && evidence.subcases.every(value => value.trim()), `${item.id} must name concrete subcases`)
      if (evidence.kind === 'test') assert.ok(tests.has(`${evidence.file}\0${evidence.testName}`), `${item.id} references missing test ${evidence.file} :: ${evidence.testName}`)
      else assert.ok(evidence.scenario.trim(), `${item.id} has an empty receipt identity`)
    }
  }
})

caseTest('N1-C: disjoint formal client tasks both complete in either interleaving without replacing ownership', {
  category: 'harness', reason: 'Two formally accepted owner tasks may briefly queue for one device, then both reach terminal component results without superseding each other.',
}, async () => {
  const a1 = release('client-a', '1.0.0'), a2 = release('client-a', '2.0.0')
  const b1 = release('client-b', '1.0.0'), b2 = release('client-b', '2.0.0')
  for (const [firstTarget, secondTarget] of [[a2, b2], [b2, a2]]) {
    const { controller, state } = fixture([], [{ id: 'device-1', components: [installed(a1), installed(b1)] }], [a1, a2, b1, b2])
    try {
      const first = await controller.preview({ nodeIds: ['device-1'], targets: [{ componentId: firstTarget.componentId, version: firstTarget.version }] }, 'owner')
      const second = await controller.preview({ nodeIds: ['device-1'], targets: [{ componentId: secondTarget.componentId, version: secondTarget.version }] }, 'owner')
      await controller.start(first.id, 'owner'); await controller.start(second.id, 'owner')
      assert.equal(state.current.deployments.some((item: any) => item.requestId === second.id), false)
      await completeClient(controller, state, first.id, firstTarget)
      await controller.wake()
      await completeClient(controller, state, second.id, secondTarget)
      assert.deepEqual(state.current.nodes[0]!.components.map((item: ComponentState) => `${item.id}@${item.version}`).sort(), ['client-a@2.0.0', 'client-b@2.0.0'])
      assert.ok(state.current.deployments.filter((item: any) => [first.id, second.id].includes(item.requestId)).every((item: any) => item.hosts[0]?.phase === 'completed'))
    } finally { await controller.close() }
  }
})

caseTest('N1-S: disjoint formal server tasks both complete without merging targets or results', {
  category: 'harness', reason: 'Disjoint Service components keep distinct executable plans even while both tasks are active.',
}, async () => {
  const a1 = release('service-a', '1.0.0', 'server-v2'), a2 = release('service-a', '2.0.0', 'server-v2')
  const b1 = release('service-b', '1.0.0', 'server-v2'), b2 = release('service-b', '2.0.0', 'server-v2')
  for (const [firstTarget, secondTarget] of [[a2, b2], [b2, a2]]) {
    const { controller, state, server } = fixture([installed(a1), installed(b1)], [], [a1, a2, b1, b2])
    try {
      const first = await controller.preview({ nodeIds: [], targets: [{ componentId: firstTarget.componentId, version: firstTarget.version }], scope: 'server' }, 'owner')
      const second = await controller.preview({ nodeIds: [], targets: [{ componentId: secondTarget.componentId, version: secondTarget.version }], scope: 'server' }, 'owner')
      assert.ok(first.plan && second.plan, 'both independent Service tasks preview before either is accepted')
      await controller.start(first.id, 'owner')
      await controller.start(second.id, 'owner')
      let executions = state.current.deployments as Array<{ requestId: string; plan: { hosts: Array<{ components: Array<{ release: ReleaseManifest; change: boolean }> }> }; hosts: Array<{ phase: string }> }>
      assert.equal(executions.some(item => item.requestId === second.id), true, 'the second independent Service task starts while the first remains active')
      assert.equal((state.current as unknown as { deploymentPreviews: Array<{ id: string; predecessorHosts: unknown[] }> }).deploymentPreviews.find(item => item.id === second.id)!.predecessorHosts.length, 0)
      await controller.wake(); await controller.wake()
      executions = state.current.deployments as typeof executions
      assert.ok(executions.filter(item => [first.id, second.id].includes(item.requestId)).every(item => item.hosts[0]?.phase === 'completed'))
      assert.deepEqual(server.map(item => `${item.id}@${item.version}`).sort(), ['service-a@2.0.0', 'service-b@2.0.0'])
      assert.deepEqual(executions.find(item => item.requestId === first.id)!.plan.hosts[0]!.components.filter(item => item.change).map(item => item.release.componentId), [firstTarget.componentId])
      assert.deepEqual(executions.find(item => item.requestId === second.id)!.plan.hosts[0]!.components.filter(item => item.change).map(item => item.release.componentId), [secondTarget.componentId])
    } finally { await controller.close() }
  }
})

caseTest('N1-M: independent client and server tasks complete in both cross-end interleavings', {
  category: 'harness', reason: 'Formally accepted tasks on opposite ends do not create an implicit cross-end transaction or readiness barrier.',
}, async () => {
  const c1 = release('client-a', '1.0.0'), c2 = release('client-a', '2.0.0')
  const s1 = release('service-b', '1.0.0', 'server-v2'), s2 = release('service-b', '2.0.0', 'server-v2')
  for (const clientFirst of [true, false]) {
    const { controller, state, server: serverFacts } = fixture([installed(s1)], [{ id: 'device-1', components: [installed(c1)] }], [c1, c2, s1, s2])
    try {
      const client = await controller.preview({ nodeIds: ['device-1'], targets: [{ componentId: c2.componentId, version: c2.version }], scope: 'client' }, 'owner')
      const server = await controller.preview({ nodeIds: [], targets: [{ componentId: s2.componentId, version: s2.version }], scope: 'server' }, 'owner')
      await controller.start(client.id, 'owner'); await controller.start(server.id, 'owner')
      if (clientFirst) { await completeClient(controller, state, client.id, c2); await controller.wake() }
      else { await controller.wake(); await completeClient(controller, state, client.id, c2) }
      const executions = state.current.deployments as Array<{ requestId: string; hosts: Array<{ phase: string }> }>
      assert.ok(executions.filter(item => [client.id, server.id].includes(item.requestId)).every(item => item.hosts[0]?.phase === 'completed'))
      assert.equal(state.current.nodes[0]!.components.find((item: ComponentState) => item.id === c2.componentId)?.version, '2.0.0')
      assert.equal(serverFacts.find(item => item.id === s2.componentId)?.version, '2.0.0')
    } finally { await controller.close() }
  }
})

async function verifyOwnedTargetConflict(target: { id: 'X2-C' | 'X2-S'; nodeId: string; hostApi: string; server: boolean }) {
  const one = release('owned-component', '1.0.0', target.hostApi)
  const two = release('owned-component', '2.0.0', target.hostApi)
  const three = release('owned-component', '3.0.0', target.hostApi)
  const { controller } = fixture(target.server ? [installed(one)] : [], target.server ? [] : [{ id: target.nodeId, components: [installed(one)] }], [one, two, three])
  try {
    const nodeIds = target.server ? [] : [target.nodeId]
    const active = await controller.preview({ nodeIds, targets: [{ componentId: three.componentId, version: three.version }], scope: target.server ? 'server' : 'client' }, 'owner')
    await controller.start(active.id, 'owner')
    const conflict = await controller.preview({ nodeIds, targets: [{ componentId: two.componentId, version: two.version }], scope: target.server ? 'server' : 'client' }, 'owner')
    assert.ok(conflict.blockingReasons?.some(reason => reason.includes('owned-component') && reason.includes('3.0.0') && reason.includes('2.0.0')),
      'preview should name the owned component and both operation targets')
    await assert.rejects(() => controller.start(conflict.id, 'owner'), /无法形成可执行计划|operation.*conflict/i)
    const rollback = await controller.preview({ nodeIds, targets: [{ componentId: one.componentId, version: one.version }], scope: target.server ? 'server' : 'client' }, 'owner')
    assert.ok(rollback.blockingReasons?.some(reason => reason.includes('owned-component') && reason.includes('3.0.0') && reason.includes('1.0.0')),
      'a rollback target is still a conflicting operation against the active upgrade owner')
    const repeated = await controller.preview({ nodeIds, targets: [{ componentId: three.componentId, version: three.version }], scope: target.server ? 'server' : 'client' }, 'owner')
    assert.deepEqual(repeated.operationConflicts ?? [], [])
    assert.deepEqual(repeated.duplicateOperations?.map(item => [item.nodeId, item.componentId, item.targetVersion]),
      [[target.nodeId, 'owned-component', '3.0.0']])
    await controller.start(repeated.id, 'owner')
  } finally { await controller.close() }
  const raced = fixture(target.server ? [installed(one)] : [], target.server ? [] : [{ id: target.nodeId, components: [installed(one)] }], [one, two, three])
  try {
    const nodeIds = target.server ? [] : [target.nodeId]
    const first = await raced.controller.preview({ nodeIds, targets: [{ componentId: three.componentId, version: three.version }], scope: target.server ? 'server' : 'client' }, 'owner')
    const stale = await raced.controller.preview({ nodeIds, targets: [{ componentId: two.componentId, version: two.version }], scope: target.server ? 'server' : 'client' }, 'owner')
    await raced.controller.start(first.id, 'owner')
    await assert.rejects(() => raced.controller.start(stale.id, 'owner'), /same component.*new preview/i,
      'authorization rechecks ownership when another task starts after preview')
  } finally { await raced.controller.close() }
}

caseTest('X2-C: active client ownership reports upgrade, rollback and repeat requests without superseding', {
  category: 'harness', reason: 'A conflicting client target is diagnosed before authorization while an identical target is a repeat.',
}, () => verifyOwnedTargetConflict({ id: 'X2-C', nodeId: 'device-1', hostApi: '5', server: false }))

caseTest('X2-S: active server ownership reports upgrade, rollback and repeat requests without superseding', {
  category: 'harness', reason: 'A conflicting server target is diagnosed before authorization while an identical target is a repeat.',
}, () => verifyOwnedTargetConflict({ id: 'X2-S', nodeId: 'server', hostApi: 'server-v2', server: true }))

caseTest('X2-C: identical names on different devices are different installation targets', {
  category: 'harness', reason: 'Operation ownership is keyed by installation target and component, never by component name alone.',
}, async () => {
  const one = release('same-name', '1.0.0'), two = release('same-name', '2.0.0'), three = release('same-name', '3.0.0')
  const { controller } = fixture([], [{ id: 'device-1', components: [installed(one)] }, { id: 'device-2', components: [installed(one)] }], [one, two, three])
  try {
    const first = await controller.preview({ nodeIds: ['device-1'], targets: [{ componentId: three.componentId, version: three.version }] }, 'owner')
    await controller.start(first.id, 'owner')
    const second = await controller.preview({ nodeIds: ['device-2'], targets: [{ componentId: two.componentId, version: two.version }] }, 'owner')
    assert.deepEqual(second.blockingReasons ?? [], [])
    await controller.start(second.id, 'owner')
  } finally { await controller.close() }
})

caseTest('X2-C: repeating the same target is recognized without a version conflict or superseding its owner', {
  category: 'harness', reason: 'Idempotent target requests remain distinct from conflicting upgrade or rollback targets.',
}, async () => {
  const one = release('repeat-target', '1.0.0'), two = release('repeat-target', '2.0.0')
  const { controller, state } = fixture([], [{ id: 'device-1', components: [installed(one)] }], [one, two])
  try {
    const first = await controller.preview({ nodeIds: ['device-1'], targets: [{ componentId: two.componentId, version: two.version }] }, 'owner')
    await controller.start(first.id, 'owner')
    const repeated = await controller.preview({ nodeIds: ['device-1'], targets: [{ componentId: two.componentId, version: two.version }] }, 'owner')
    assert.deepEqual(repeated.operationConflicts ?? [], [])
    assert.deepEqual(repeated.blockingReasons ?? [], [])
    assert.deepEqual(repeated.duplicateOperations?.map(item => [item.nodeId, item.componentId, item.targetVersion]),
      [['device-1', 'repeat-target', '2.0.0']])
    await controller.start(repeated.id, 'owner')
    const original = (state.current.deployments as Array<{ requestId: string; hosts: Array<{ phase: string }> }>).find(item => item.requestId === first.id)!
    assert.equal(original.hosts[0]?.phase, 'preparing')
  } finally { await controller.close() }
})

async function verifyLocalDeclarationConflicts(scope: { id: 'X1-C' | 'X1-S'; hostApi: string; nodeIds: string[]; server: boolean }) {
  const f1 = release('provider', '1.0.0', scope.hostApi), f2 = release('provider', '2.0.0', scope.hostApi)
  const a1 = release('consumer-a', '1.0.0', scope.hostApi, [{ componentId: 'provider', range: '>=1.0.0-0 <2.0.0-0' }])
  const a2 = release('consumer-a', '2.0.0', scope.hostApi, [{ componentId: 'provider', range: '>=2.0.0-0 <3.0.0-0' }])
  const b1 = release('consumer-b', '1.0.0', scope.hostApi, [{ componentId: 'provider', range: '>=1.0.0-0 <2.0.0-0' }])
  const b2 = release('consumer-b', '2.0.0', scope.hostApi, [{ componentId: 'provider', range: '>=2.0.0-0 <3.0.0-0' }])
  const facts = [installed(f1), installed(a1), installed(b1)]
  const { controller } = fixture(scope.server ? facts : [], scope.server ? [] : [{ id: 'device-1', components: facts }], [f1, f2, a1, a2, b1, b2])
  const preview = (targets: ReleaseManifest[]) => controller.preview({ nodeIds: [...scope.nodeIds], scope: scope.server ? 'server' : 'all',
    targets: targets.map(item => ({ componentId: item.componentId, version: item.version })) }, 'owner')
  const blocked = async (targets: ReleaseManifest[], expected: RegExp) => {
    const result = await preview(targets)
    assert.equal(result.plan, undefined)
    assert.match(result.blockingReasons?.join('\n') ?? '', expected)
    assert.deepEqual(result.desiredTargets.flatMap(host => host.targets.map(item => item.componentId)).sort(), targets.map(item => item.componentId).sort())
  }
  try {
    await blocked([a2], /consumer-a@2\.0\.0 requires provider@>=2\.0\.0-0 <3\.0\.0-0.*selected 1\.0\.0/)
    await blocked([f2], /consumer-a@1\.0\.0 requires provider@>=1\.0\.0-0 <2\.0\.0-0.*selected 2\.0\.0/)
    await blocked([a2, f1], /consumer-a@2\.0\.0 requires provider@>=2\.0\.0-0 <3\.0\.0-0.*selected 1\.0\.0/)
    await blocked([a2, f2], /consumer-b@1\.0\.0 requires provider@>=1\.0\.0-0 <2\.0\.0-0.*selected 2\.0\.0/)
    const corrected = await preview([a2, b2, f2])
    assert.ok(corrected.plan)
    assert.deepEqual(corrected.blockingReasons ?? [], [])
    assert.deepEqual(corrected.desiredTargets.flatMap(host => host.targets.map(item => item.componentId)).sort(), ['consumer-a', 'consumer-b', 'provider'])
  } finally { await controller.close() }
}

caseTest('X1-C: client preview reports four declaration conflicts and the corrected graph succeeds', {
  category: 'harness', reason: 'Client declaration compatibility is validated as a pre-delivery combination (scope all); ordinary client execution uses the version policy.',
}, () => verifyLocalDeclarationConflicts({ id: 'X1-C', hostApi: '5', nodeIds: ['device-1'], server: false }))

caseTest('X1-S: server preview reports four declaration conflicts and the corrected graph succeeds', {
  category: 'harness', reason: 'Server compatibility is the explicit selected graph versus actual unselected installations; no companion upgrade is inferred.',
}, () => verifyLocalDeclarationConflicts({ id: 'X1-S', hostApi: 'server-v2', nodeIds: [], server: true }))

caseTest('X1-M: cross-end preview reports both provider and consumer declaration conflicts without expanding targets', {
  category: 'harness', reason: 'Cross-end compatibility uses the same explicit declaration rule and does not create a whole-fleet switch group.',
}, async () => {
  const f1 = release('service-provider', '1.0.0', 'server-v2'), f2 = release('service-provider', '2.0.0', 'server-v2')
  const dependency = (range: string) => [{ componentId: 'service-provider', range, host: 'service' as const }]
  const a1 = release('client-consumer', '1.0.0', '5', dependency('>=1.0.0-0 <2.0.0-0'))
  const a2 = release('client-consumer', '2.0.0', '5', dependency('>=2.0.0-0 <3.0.0-0'))
  const b1 = release('client-peer', '1.0.0', '5', dependency('>=1.0.0-0 <2.0.0-0'))
  const b2 = release('client-peer', '2.0.0', '5', dependency('>=2.0.0-0 <3.0.0-0'))
  const { controller } = fixture([installed(f1)], [{ id: 'device-1', components: [installed(a1), installed(b1)] }], [f1, f2, a1, a2, b1, b2])
  try {
    const consumer = await controller.preview({ nodeIds: ['device-1'], scope: 'all', targets: [{ componentId: a2.componentId, version: a2.version }] }, 'owner')
    assert.equal(consumer.plan, undefined)
    assert.match(consumer.blockingReasons?.join('\n') ?? '', /client-consumer@2\.0\.0 requires service-provider@>=2\.0\.0-0 <3\.0\.0-0.*selected 1\.0\.0/)
    assert.deepEqual(consumer.desiredTargets.flatMap(host => host.targets.map(item => item.componentId)), ['client-consumer'])
    const provider = await controller.preview({ nodeIds: ['device-1'], scope: 'all', targets: [{ componentId: f2.componentId, version: f2.version }] }, 'owner')
    assert.deepEqual(provider.compatibilityWarnings?.map(item => ({ componentId: item.componentId, dependencyId: item.dependencyId,
      requiredRange: item.requiredRange, actualVersion: item.actualVersion })).sort((a, b) => a.componentId.localeCompare(b.componentId)),
    ['client-consumer', 'client-peer'].map(componentId => ({ componentId, dependencyId: 'service-provider',
      requiredRange: '>=1.0.0-0 <2.0.0-0', actualVersion: '2.0.0' })))
    assert.deepEqual(provider.desiredTargets.flatMap(host => host.targets.map(item => item.componentId)), ['service-provider'])
    const simultaneous = await controller.preview({ nodeIds: ['device-1'], scope: 'all', targets: [a2, f1].map(item => ({ componentId: item.componentId, version: item.version })) }, 'owner')
    assert.equal(simultaneous.plan, undefined)
    assert.match(simultaneous.blockingReasons?.join('\n') ?? '', /client-consumer@2\.0\.0 requires service-provider@>=2\.0\.0-0 <3\.0\.0-0.*selected 1\.0\.0/)
    assert.deepEqual(simultaneous.desiredTargets.flatMap(host => host.targets.map(item => item.componentId)).sort(), ['client-consumer', 'service-provider'])
    const unselectedPeer = await controller.preview({ nodeIds: ['device-1'], scope: 'all',
      targets: [a2, f2].map(item => ({ componentId: item.componentId, version: item.version })) }, 'owner')
    assert.deepEqual(unselectedPeer.desiredTargets.flatMap(host => host.targets.map(item => item.componentId)).sort(),
      ['client-consumer', 'service-provider'], 'unselected B must not be added to the plan')
    assert.equal(unselectedPeer.plan, undefined)
    assert.match(unselectedPeer.blockingReasons?.join('\n') ?? '',
      /client-peer@1\.0\.0 requires service-provider@>=1\.0\.0-0 <2\.0\.0-0.*selected 2\.0\.0/)
    const corrected = await controller.preview({ nodeIds: ['device-1'], scope: 'all',
      targets: [a2, b2, f2].map(item => ({ componentId: item.componentId, version: item.version })) }, 'owner')
    assert.ok(corrected.plan)
    assert.deepEqual(corrected.blockingReasons ?? [], [])
    assert.deepEqual(corrected.compatibilityWarnings ?? [], [])
  } finally { await controller.close() }
})
