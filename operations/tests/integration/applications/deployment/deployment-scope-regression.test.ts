// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { release, installed, controllerFixture } from '../../../support/deployment/controller-fixture.js'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { createDeploymentController } from '../../../../applications/deployment/src/delivery/deployment-controller.js'
import { createDeploymentAdvanceScheduler } from '../../../../applications/deployment/src/delivery/deployment-scheduler.js'
import { createDeploymentPlan, hostPreparationId, hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { deploymentServiceRequirements, startDeployment } from '../../../../applications/deployment/src/delivery/deployment-execution.js'
import { createIncrementalPlan, parsePlanRequest } from '../../../../../engineering/release/incremental-plan.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import type { ComponentDependency } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { PlatformUpdateExecution } from '../../../../../framework/shared/installation-contracts/platform-update-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import type { DeploymentInstruction } from '../../../../applications/deployment/contracts/deployment-plan.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

const terminalPreviewCases: Array<{ field: string; reason: RegExp; apply(preview: StoredDeploymentPreview): void }> = [
  { field: 'error', reason: /queued deployment target was withdrawn/, apply: preview => { preview.error = 'queued deployment target was withdrawn' } },
  { field: 'supersededBy', reason: /superseded/, apply: preview => { preview.supersededBy = 'c'.repeat(64) } },
  { field: 'withdrawnAt', reason: /withdrawn/, apply: preview => { preview.withdrawnAt = new Date(0).toISOString() } },
  { field: 'blockingReasons', reason: /blocked during start/, apply: preview => { preview.blockingReasons = ['blocked during start'] } },
]

for (const terminal of terminalPreviewCases) caseTest(`authorized start re-reads ${terminal.field} before its idempotent return`, {
  category: 'harness', reason: 'Pauses the repeated start eligibility read, terminates the durable preview, and requires the current Store value to take precedence over the stale authorized clone.',
}, async () => {
  const before = release('authorized-retry-client', '1.0.0', '5'), target = release('authorized-retry-client', '2.0.0', '5')
  const entered = deferred(), gate = deferred()
  let pause = false
  const { state, controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before)] }], [before, target],
    undefined, undefined, { executionReleases: async () => {
      if (pause) { pause = false; entered.resolve(); await gate.promise }
      return [before, target]
    } })
  let retry: Promise<StoredDeploymentPreview> | undefined
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    const started = await controller.start(preview.id, 'owner', undefined, 'manual')
    const executions = state.current.deployments as unknown as StoredDeploymentExecution[]
    const original = executions[0]!
    pause = true
    retry = controller.start(preview.id, 'owner', undefined, 'manual')
    await entered.promise
    terminal.apply(state.current.deploymentPreviews[0] as unknown as StoredDeploymentPreview)
    gate.resolve()
    await assert.rejects(retry, (error: any) => error?.status === 409 && terminal.reason.test(error.message))
    assert.equal(executions.length, 1)
    assert.equal(executions[0], original)
    assert.equal(original.plan.id, started.childPlanId)
    assert.equal(original.switchPolicy, 'manual')
  } finally { gate.resolve(); await retry?.catch(() => {}); await controller.close() }
})

for (const terminal of terminalPreviewCases) caseTest(`start final Store transaction rejects ${terminal.field} before creating an execution`, {
  category: 'harness', reason: 'Pauses asynchronous start validation and changes the current preview before the final authorization transaction.',
}, async () => {
  const before = release('final-start-client', '1.0.0', '5'), target = release('final-start-client', '2.0.0', '5')
  const entered = deferred(), gate = deferred()
  let pause = false
  const { state, controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before)] }], [before, target],
    undefined, undefined, { checkPluginUsage: async () => { if (pause) { pause = false; entered.resolve(); await gate.promise } } })
  let starting: Promise<StoredDeploymentPreview> | undefined
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    const current = state.current.deploymentPreviews[0] as unknown as StoredDeploymentPreview
    pause = true
    starting = controller.start(preview.id, 'owner', undefined, 'manual')
    await entered.promise
    terminal.apply(current)
    gate.resolve()
    await assert.rejects(starting, (error: any) => error?.status === 409 && terminal.reason.test(error.message))
    assert.equal(state.current.deployments.length, 0)
    assert.equal(current.authorizedAt, undefined)
    assert.equal(current.childPlanId, undefined)
  } finally { gate.resolve(); await starting?.catch(() => {}); await controller.close() }
})

for (const terminal of terminalPreviewCases) caseTest(`queued advance final Store transaction rejects ${terminal.field} before creating an execution`, {
  category: 'harness', reason: 'Pauses queued plan validation and terminates the current preview before its final freeze; the error case uses a real refreshEligibility write.',
}, async () => {
  const before = release('queued-terminal-client', '1.0.0', '5'), target = release('queued-terminal-client', '2.0.0', '5')
  const entered = deferred(), gate = deferred()
  let pause = false, eligible = true
  const { state, controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before)] }], [before, target],
    undefined, undefined, {
      executionReleases: async () => eligible ? [before, target] : [before],
      checkPluginUsage: async () => { if (pause) { pause = false; entered.resolve(); await gate.promise } },
    })
  let advancing: Promise<void> | undefined
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    const current = state.current.deploymentPreviews[0] as unknown as StoredDeploymentPreview
    delete current.plan
    current.authorizedAt = new Date().toISOString()
    current.predecessorHosts = []
    current.switchPolicy = 'manual'
    pause = true
    advancing = controller.wake()
    await entered.promise
    if (terminal.field === 'error') {
      eligible = false
      await controller.refreshEligibility()
      assert.match(current.error ?? '', terminal.reason)
    } else terminal.apply(current)
    gate.resolve()
    await advancing
    assert.equal(state.current.deployments.length, 0)
    assert.equal(current.childPlanId, undefined)
  } finally {
    gate.resolve()
    try { await advancing } finally { await controller.close() }
  }
})

caseTest('authorized start retries preserve the original execution and policy', {
  category: 'harness', reason: 'Protects legal same-request idempotency and the existing different-policy conflict while terminal-state guards are added.',
}, async () => {
  const before = release('idempotent-start-client', '1.0.0', '5'), target = release('idempotent-start-client', '2.0.0', '5')
  const { state, controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before)] }], [before, target])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    const started = await controller.start(preview.id, 'owner', undefined, 'manual')
    const executions = state.current.deployments as unknown as StoredDeploymentExecution[]
    const original = executions[0]!
    assert.deepEqual(await controller.start(preview.id, 'owner', undefined, 'manual'), started)
    assert.deepEqual(await controller.start(preview.id, 'owner'), started, 'an unspecified retry retains the authorized policy')
    await assert.rejects(controller.start(preview.id, 'owner', undefined, 'independent'),
      (error: any) => error?.status === 409 && /deployment switch policy differs/.test(error.message))
    assert.equal(executions.length, 1)
    assert.equal(executions[0], original)
    assert.equal(original.plan.id, started.childPlanId)
    assert.equal(original.switchPolicy, 'manual')
  } finally { await controller.close() }
})

caseTest('idle heartbeat checks skip the journal and predicate errors still reach the journal', {
  category: 'unit', reason: 'Exercises the scheduler with a drained Store predicate and joins every accepted task through close.',
}, async () => {
  for (const fail of [false, true]) {
    let checks = 0, journals = 0, advances = 0
    const errors: unknown[] = []
    const failure = new Error('failed to check deployment work')
    const scheduler = createDeploymentAdvanceScheduler({
      withStore: work => work(),
      hasAdvanceWork() { checks++; if (fail) throw failure; return false },
      async runAdvance(work) {
        journals++
        try { await work() } catch (error) { errors.push(error) }
      },
      async advance() { advances++ },
      onAdvanceFailed: error => errors.push(error),
    })
    scheduler.scheduleAfterHeartbeat()
    scheduler.scheduleAfterHeartbeat()
    await scheduler.close()
    assert.equal(checks, 1)
    assert.equal(journals, fail ? 1 : 0)
    assert.deepEqual(errors, fail ? [failure] : [])
    assert.equal(advances, 0)
  }
})

for (const trigger of ['timer', 'wake'] as const) caseTest(`heartbeat scheduling skips a duplicate client read while ${trigger} still checks an offline client withdrawal`, {
  category: 'harness', reason: 'The real controller owns the frozen client plan; controlled timers and catalog responses distinguish duplicate heartbeat work from mandatory fresh eligibility.',
}, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = await mkdtemp(join(tmpdir(), 'deployment-heartbeat-client-'))
  const before = release('selected-client', '1.0.0', '5'), target = release('selected-client', '2.0.0', '5')
  const client = { id: 'client', lifecycle: 'active' as const, platform: 'linux' as const,
    components: [installed(before)], lastSeenAt: new Date(0).toISOString() }
  let eligible = [before, target], reads = 0, journals = 0
  const finished = deferred()
  const { controller } = controllerFixture([], [client], eligible,
    undefined, undefined, { dataDir: root, executionReleases: async () => { reads++; return eligible },
      async runAdvance(work) { journals++; try { await work() } finally { finished.resolve() } } })
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    const started = await controller.start(preview.id, 'owner')
    await controller.wake()
    await controller.refreshEligibility()
    const checked = reads
    controller.scheduleAfterHeartbeat(); await delay(0)
    assert.equal(journals, 0)
    assert.equal(reads, checked, 'heartbeat already performed the required fresh eligibility read')
    assert.equal(controller.snapshot().executions[0]!.plan.id, started.childPlanId)
    assert.equal(controller.snapshot().executions[0]!.withdrawnAt, undefined)
    eligible = [before]
    if (trigger === 'timer') { t.mock.timers.tick(1000); await finished.promise; await delay(0) }
    else await controller.wake()
    assert.equal(reads, checked + 1)
    assert.ok(controller.snapshot().executions[0]!.withdrawnAt, 'without another heartbeat the original task still loses eligibility')
    assert.equal(controller.snapshot().executions[0]!.plan.id, started.childPlanId)
  } finally { await controller.close(); t.mock.timers.reset(); await rm(root, { recursive: true, force: true }) }
})

caseTest('heartbeat scheduling observes newly authorized queued work after waiting for the Store', {
  category: 'harness', reason: 'A delayed Store acquisition races with real preview/start calls; queued work must receive current withdrawal checks without changing the original plan.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'deployment-heartbeat-queue-'))
  const before = release('first-client', '1.0.0', '5'), target = release('first-client', '2.0.0', '5')
  const queuedBefore = release('queued-client', '1.0.0', '5'), queuedTarget = release('queued-client', '2.0.0', '5')
  const releases = [before, target, queuedBefore, queuedTarget]
  let eligible = releases, reads = 0, holdNext = false
  const entered = deferred(), gate = deferred(), finished = deferred()
  const { state, controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before), installed(queuedBefore)] }], releases,
    undefined, undefined, { dataDir: root, executionReleases: async () => { reads++; return eligible },
      async runAdvance(work) { try { await work() } finally { finished.resolve() } } })
  const withStore = state.withStore
  state.withStore = async work => { if (holdNext) { holdNext = false; entered.resolve(); await gate.promise }; return withStore(work) }
  try {
    const first = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    const started = await controller.start(first.id, 'owner')
    await controller.wake()
    holdNext = true; controller.scheduleAfterHeartbeat(); await entered.promise
    const queued = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [queuedTarget] }, 'owner')
    await controller.start(queued.id, 'owner')
    assert.ok(controller.snapshot().previews.find(item => item.id === queued.id)?.authorizedAt)
    assert.equal(controller.snapshot().previews.find(item => item.id === queued.id)?.childPlanId, undefined)
    const checked = reads
    eligible = [before, target, queuedBefore]
    gate.resolve(); await finished.promise; await delay(0)
    assert.equal(reads, checked + 1)
    assert.match(controller.snapshot().previews.find(item => item.id === queued.id)?.error ?? '', /withdrawn/)
    assert.equal(controller.snapshot().executions[0]!.plan.id, started.childPlanId)
    assert.equal(controller.snapshot().executions[0]!.withdrawnAt, undefined)
  } finally { gate.resolve(); await controller.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('heartbeat scheduling continues a pending server preparation and preserves its failure', {
  category: 'harness', reason: 'Real server plan authorization and digest-checked staging exercise the scheduler; the Host preparation capability returns pending then failure without simulating installation success.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'deployment-heartbeat-server-'))
  const before = release('control-host', '1.0.0', 'server-host-v1'), bytes = Buffer.from('frozen host preparation fixture')
  const target = { ...release('control-host', '2.0.0', 'server-host-v1'), sha256: createHash('sha256').update(bytes).digest('hex') }
  let preparations = 0, reads = 0, journals = 0, finished = deferred()
  const { controller } = controllerFixture([installed(before, 'platform')], [], [before, target], undefined, undefined, {
    dataDir: root, artifact: async () => bytes, executionReleases: async () => { reads++; return [before, target] },
    prepareHosts: async () => ++preparations === 1 ? 'pending' : 'failed',
    async runAdvance(work) { journals++; try { await work() } finally { finished.resolve() } },
  })
  try {
    await controller.wake()
    const preview = await controller.preview({ scope: 'server', nodeIds: [], targets: [target] }, 'owner')
    const started = await controller.start(preview.id, 'owner')
    controller.scheduleAfterHeartbeat(); await finished.promise; await delay(0)
    assert.equal(preparations, 1)
    assert.equal(controller.snapshot().executions[0]!.hosts.find(host => host.nodeId === 'server')!.phase, 'preparing')
    finished = deferred(); controller.scheduleAfterHeartbeat(); await finished.promise; await delay(0)
    assert.equal(preparations, 2)
    const execution = controller.snapshot().executions[0]!
    assert.equal(execution.plan.id, started.childPlanId)
    assert.equal(execution.hosts.find(host => host.nodeId === 'server')!.phase, 'failed')
    assert.match(execution.hosts.find(host => host.nodeId === 'server')!.error ?? '', /Host artifact preparation failed/)
    const checked = reads
    controller.scheduleAfterHeartbeat(); await controller.close()
    assert.equal(journals, 2)
    assert.equal(reads, checked, 'terminal server failures are retained without an empty advance')
  } finally { await controller.close(); await rm(root, { recursive: true, force: true }) }
})

for (const fail of [false, true]) caseTest(`heartbeat scheduling ${fail ? 'cleanup failure' : 'owned cleanup'} shares wake and close waits for the journal`, {
  category: 'harness', reason: 'Real digest-named artifact cleanup and a controlled history cleanup capability verify ownership, failure propagation and controller shutdown.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'deployment-heartbeat-cleanup-'))
  const directory = join(root, 'deployment-artifacts')
  await mkdir(directory); await writeFile(join(directory, 'a'.repeat(64)), 'orphan'); await writeFile(join(directory, 'keep.txt'), 'unowned')
  const entered = deferred(), cleanup = deferred(), workFinished = deferred(), journal = deferred()
  let prunes = 0, closed = false, runs = 0
  const errors: string[] = []
  const { controller } = controllerFixture([], [], [], undefined, undefined, { dataDir: root,
    observe: { event(name: string) { errors.push(name) } } as Parameters<typeof createDeploymentController>[0]['observe'],
    pruneHistory: async () => { prunes++; entered.resolve(); await cleanup.promise; return 0 },
    async runAdvance(work) { runs++; try { await work() } finally { workFinished.resolve(); await journal.promise } },
  })
  let closing: Promise<void> | undefined
  try {
    controller.scheduleAfterHeartbeat(); await entered.promise
    const shared = controller.wake()
    const result = fail ? assert.rejects(shared, /history cleanup failed/) : shared
    closing = controller.close().finally(() => { closed = true })
    const closeResult = fail ? assert.rejects(closing, /history cleanup failed/) : closing
    if (fail) cleanup.reject(new Error('history cleanup failed'))
    else cleanup.resolve()
    await result; await workFinished.promise
    assert.equal(closed, false)
    assert.equal(prunes, 1); assert.equal(runs, 1)
    if (!fail) assert.deepEqual(await readdir(directory), ['keep.txt'])
    journal.resolve(); await closeResult
    assert.equal(errors.filter(name => name === 'control.deployment.advance.failed').length, fail ? 1 : 0)
    controller.scheduleAfterHeartbeat(); controller.schedule(); await controller.wake(); await delay(0)
    assert.equal(prunes, 1); assert.equal(runs, 1)
  } finally { cleanup.resolve(); journal.resolve(); if (!closing) await controller.close(); await rm(root, { recursive: true, force: true }) }
})

for (const window of ['predicate', 'journal', 'journal-close'] as const) caseTest(`heartbeat scheduling retains a full advance accepted during its ${window} window`, {
  category: 'harness', reason: 'Deterministic Store and journal barriers expose a full schedule request arriving during a filtered heartbeat; close drains accepted journals without starting new business work.',
}, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = await mkdtemp(join(tmpdir(), 'deployment-heartbeat-full-'))
  const before = release('selected-client', '1.0.0', '5'), target = release('selected-client', '2.0.0', '5')
  let eligible = [before, target], reads = 0, runs = 0, holdNext = false, closed = false
  const entered = deferred(), storeGate = deferred(), firstFinished = deferred(), firstJournal = deferred(), secondFinished = deferred(), secondJournal = deferred()
  const { state, controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before)] }], eligible,
    undefined, undefined, { dataDir: root, executionReleases: async () => { reads++; return eligible },
      async runAdvance(work) { const current = ++runs; try { await work() } finally {
        if (current === 1) { firstFinished.resolve(); await firstJournal.promise }
        else { secondFinished.resolve(); await secondJournal.promise }
      } } })
  const withStore = state.withStore
  state.withStore = async work => { if (holdNext) { holdNext = false; entered.resolve(); await storeGate.promise }; return withStore(work) }
  let closing: Promise<void> | undefined
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    const started = await controller.start(preview.id, 'owner')
    if (window === 'predicate') await controller.wake()
    const checked = reads
    holdNext = window === 'predicate'; controller.scheduleAfterHeartbeat()
    await (window === 'predicate' ? entered.promise : firstFinished.promise)
    const beforeFull = reads
    assert.equal(beforeFull, checked + (window === 'predicate' ? 0 : 1))
    eligible = [before]; controller.schedule()
    if (window === 'journal-close') closing = controller.close().finally(() => { closed = true })
    storeGate.resolve(); firstJournal.resolve()
    if (window === 'predicate') await firstFinished.promise
    else { await secondFinished.promise; assert.equal(closed, false) }
    assert.equal(reads, beforeFull + (window === 'journal-close' ? 0 : 1))
    assert.equal(Boolean(controller.snapshot().executions[0]!.withdrawnAt), window !== 'journal-close')
    assert.equal(controller.snapshot().executions[0]!.plan.id, started.childPlanId)
    assert.equal(runs, window === 'predicate' ? 1 : 2)
    secondJournal.resolve(); await closing; await delay(0)
  } finally { storeGate.resolve(); firstJournal.resolve(); secondJournal.resolve(); if (!closing) await controller.close(); t.mock.timers.reset(); await rm(root, { recursive: true, force: true }) }
})

caseTest('an in-flight eligibility read cannot withdraw executions or queued requests authorized after its capture', {
  category: 'harness', reason: 'Blocks the real controller execution projection while later preview/start calls commit different immutable identities; fresh subsequent withdrawal checks must still apply.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'deployment-eligibility-capture-'))
  const before = release('first-client', '1.0.0', '5'), target = release('first-client', '2.0.0', '5')
  const queuedBefore = release('queued-client', '1.0.0', '5'), queuedTarget = release('queued-client', '2.0.0', '5'), otherBefore = release('second-client', '1.0.0', '5'), otherTarget = release('second-client', '2.0.0', '5')
  const releases = [before, target, queuedBefore, queuedTarget, otherBefore, otherTarget]
  let eligible = [before, target, queuedBefore, otherBefore], block = false
  let pending: Promise<void> | undefined
  const entered = deferred(), gate = deferred(), requested: Array<Array<{ componentId: string; version: string }>> = []
  const { controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before), installed(queuedBefore)] },
    { id: 'other-client', lifecycle: 'active', platform: 'linux', components: [installed(otherBefore)] }], releases,
    undefined, undefined, { dataDir: root, executionReleases: async references => {
      requested.push(structuredClone(references ?? []))
      const captured = [...eligible]
      if (block) { block = false; entered.resolve(); await gate.promise }
      return captured
    } })
  try {
    const first = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [target] }, 'owner')
    await controller.start(first.id, 'owner')
    block = true
    pending = controller.refreshEligibility()
    await entered.promise
    eligible = releases
    const other = await controller.preview({ scope: 'client', nodeIds: ['other-client'], targets: [otherTarget] }, 'owner')
    await controller.start(other.id, 'owner')
    const queued = await controller.preview({ scope: 'client', nodeIds: ['client'], targets: [queuedTarget] }, 'owner')
    await controller.start(queued.id, 'owner')
    assert.ok(controller.snapshot().previews.find(item => item.id === queued.id)?.authorizedAt)
    assert.equal(controller.snapshot().previews.find(item => item.id === queued.id)?.childPlanId, undefined)
    gate.resolve(); await pending
    assert.equal(controller.snapshot().executions.find(item => item.requestId === other.id)?.withdrawnAt, undefined)
    assert.equal(controller.snapshot().previews.find(item => item.id === queued.id)?.error, undefined)
    assert.ok(controller.snapshot().executions.some(item => item.requestId === other.id), 'the later authorization really committed an execution')
    assert.ok(requested.some(refs => refs.some(ref => ref.componentId === before.componentId && ref.version === before.version)
      && refs.some(ref => ref.componentId === target.componentId && ref.version === target.version)), 'the captured projection includes its original baseline and target')
    eligible = [before, target, queuedBefore, otherBefore]
    await controller.refreshEligibility()
    assert.ok(controller.snapshot().executions.find(item => item.requestId === other.id)?.withdrawnAt, 'a subsequent fresh read applies the real withdrawal')
    assert.match(controller.snapshot().previews.find(item => item.id === queued.id)?.error ?? '', /withdrawn/)
    assert.ok(requested.at(-1)!.some(ref => ref.componentId === queuedTarget.componentId && ref.version === queuedTarget.version), 'the next read captures the authorized queued target')
  } finally {
    gate.resolve()
    try { await pending } finally { await controller.close(); await rm(root, { recursive: true, force: true }) }
  }
})

for (const fail of [false, true]) caseTest(`scheduled deployment ${fail ? 'failure' : 'advance'} shares wake ownership and close waits for its journal`, {
  category: 'harness', reason: 'Controls a real controller catalog read and the background journal completion boundary; no installation success is simulated.',
}, async () => {
  const before = release('selected-client', '1.0.0', '5'), after = release('selected-client', '1.1.0', '5')
  const entered = deferred(), catalog = deferred(), workFinished = deferred(), journal = deferred()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'deployment-background-test', record: record => records.push(record) })
  let blocked = false, reads = 0, runs = 0, closed = false
  const { controller } = controllerFixture([], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before)] }],
    [before, after], undefined, undefined, {
      observe: telemetry.observe,
      catalog: async () => { if (blocked) { reads++; entered.resolve(); await catalog.promise }; return { revision: 'f'.repeat(64), releases: [before, after], baselineReleases: [before, after] } },
      async runAdvance(work) {
        runs++
        try { await telemetry.observe.run('control.deployment.advance', {}, work) }
        finally { workFinished.resolve(); await journal.promise }
      },
    })
  let closing: Promise<void> | undefined
  try {
    const preview = await controller.preview({ nodeIds: ['client'], targets: [after], scope: 'client' }, 'owner')
    const authorized = await controller.start(preview.id, 'owner')
    blocked = true
    assert.equal(controller.schedule(), undefined)
    await entered.promise
    controller.schedule(); controller.schedule()
    const synchronous = controller.wake()
    closing = controller.close().finally(() => { closed = true })
    controller.schedule()
    if (fail) catalog.reject(new Error('blocked catalog failed'))
    else catalog.resolve()
    await synchronous; await workFinished.promise
    assert.equal(closed, false, 'close must wait for the journal after the client failure is isolated')
    assert.equal(reads, 1); assert.equal(runs, 1)
    if (fail) {
      const failure = records.find(record => record.name === 'control.deployment.client-eligibility.failed')!
      assert.ok(failure); assert.equal(failure.status, 'error')
      assert.match(String(failure.attributes?.error), /blocked catalog failed/)
      const execution = controller.snapshot().executions.find(item => item.requestId === preview.id)!
      assert.equal(execution.plan.id, authorized.childPlanId)
      assert.match(execution.error ?? '', /blocked catalog failed/)
    }
    journal.resolve(); await closing
    controller.schedule(); await controller.wake(); await delay(0)
    assert.equal(reads, 1); assert.equal(runs, 1)
  } finally {
    catalog.resolve(); journal.resolve()
    if (!closing) await controller.close()
    await telemetry.shutdown()
  }
})

caseTest('a client eligibility failure remains visible while an independent server advances and a later schedule retains both requests', {
  category: 'harness', reason: 'Runs real authorization and scheduler ownership with one client-only catalog outage; digest-checked Host preparation progresses independently without replacing either request.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'deployment-isolated-retry-'))
  const before = release('selected-client', '1.0.0', '5'), after = release('selected-client', '1.1.0', '5')
  const serverBefore = release('control-host', '1.0.0', 'server-host-v1'), bytes = Buffer.from('independent server preparation')
  const serverAfter = { ...release('control-host', '1.1.0', 'server-host-v1'), sha256: createHash('sha256').update(bytes).digest('hex') }
  const releases = [before, after, serverBefore, serverAfter]
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'deployment-background-retry', record: record => records.push(record) })
  let fail = false, runs = 0, preparations = 0, finish = deferred()
  const { controller } = controllerFixture([installed(serverBefore, 'platform')], [{ id: 'client', lifecycle: 'active', platform: 'linux', components: [installed(before)] }],
    releases, undefined, undefined, {
      dataDir: root, observe: telemetry.observe, artifact: async () => bytes,
      executionReleases: async references => { if (fail && references?.some(item => item.componentId === before.componentId)) throw new Error('retryable client catalog outage'); return releases },
      prepareHosts: async () => { preparations++; return 'pending' },
      async runAdvance(work) { runs++; try { await telemetry.observe.run('control.deployment.advance', {}, work) } finally { finish.resolve() } },
    })
  try {
    const preview = await controller.preview({ nodeIds: ['client'], targets: [after], scope: 'client' }, 'owner')
    const authorized = await controller.start(preview.id, 'owner')
    const server = await controller.preview({ nodeIds: [], targets: [serverAfter], scope: 'server' }, 'owner')
    const serverAuthorized = await controller.start(server.id, 'owner')
    fail = true; controller.schedule(); await finish.promise; await delay(0)
    const failures = records.filter(record => record.name === 'control.deployment.client-eligibility.failed')
    assert.equal(failures.length, 1); assert.equal(failures[0]!.status, 'error')
    assert.match(String(failures[0]!.attributes?.error), /retryable client catalog outage/)
    const snapshot = controller.snapshot()
    const original = snapshot.executions.find(item => item.requestId === preview.id)!
    assert.equal(original.plan.id, authorized.childPlanId); assert.match(original.error ?? '', /retryable client catalog outage/)
    const independent = snapshot.executions.find(item => item.requestId === server.id)!
    assert.equal(independent.plan.id, serverAuthorized.childPlanId)
    assert.equal(independent.hosts.find(host => host.nodeId === 'server')!.phase, 'preparing')
    assert.equal(independent.error, undefined); assert.equal(preparations, 1)
    fail = false; finish = deferred(); controller.schedule(); await finish.promise; await delay(0)
    assert.equal(runs, 2)
    assert.equal((await controller.start(preview.id, 'owner')).childPlanId, authorized.childPlanId)
    assert.equal((await controller.start(server.id, 'owner')).childPlanId, serverAuthorized.childPlanId)
    assert.equal(controller.snapshot().executions.length, 2)
    assert.equal(preparations, 2)
    assert.equal(records.filter(record => record.name === 'control.deployment.client-eligibility.failed').length, 1)
  } finally { await controller.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('scoped client preview ignores an unrelated unverified Control Host, while its selected platform remains verified', {
  category: 'harness', reason: 'Exercises the Control preview entry point and platform guard together.',
}, async () => {
  const a = release('client-a', '1.0.0', '5'), next = release('client-a', '1.1.0', '5')
  const badHost = installed(release('control-host', '0.9.0', 'server-host-v1'), 'platform')
  const { controller } = controllerFixture([badHost], [{ id: 'selected', lifecycle: 'active', platform: 'linux', components: [installed(a)] }], [a, next])
  try {
    const preview = await controller.preview({ nodeIds: ['selected'], targets: [{ componentId: next.componentId, version: next.version }] }, 'owner')
    assert.deepEqual(preview.plan?.hosts.flatMap(host => host.components.filter(item => item.change).map(item => item.release.componentId)), ['client-a'])
  } finally { await controller.close() }
})

caseTest('an undeclared unverifiable client remains visible without blocking an independent Service preview and start', {
  category: 'harness', reason: 'Exercises Control preview and authorization with a real frozen server plan while preserving the legacy-client eligibility fact.',
}, async () => {
  const a = release('service-a'), next = release('service-a', '1.1.0')
  const oldCli = installed(release('client-cli', '0.9.0', '5'), 'platform')
  delete oldCli.dependencies
  const { controller } = controllerFixture([installed(a)], [{ id: 'unselected', lifecycle: 'active', platform: 'linux', components: [oldCli] }], [a, next])
  try {
    await assert.rejects(() => controller.isolation(), /verified platform installation required/)
    const preview = await controller.preview({ nodeIds: [], targets: [{ componentId: next.componentId, version: next.version }] }, 'owner')
    assert.ok(preview.plan)
    assert.deepEqual(preview.plan!.hosts.flatMap(host => host.components.filter(item => item.change).map(item => item.release.componentId)), ['service-a'])
    assert.deepEqual(preview.isolated?.map(item => `${item.nodeId}/${item.componentId}`), ['unselected/client-cli'])
    assert.match(preview.isolated![0]!.reason, /未上报安装依赖声明/)
    const authorized = await controller.start(preview.id, 'owner')
    assert.equal(authorized.childPlanId, preview.plan!.id)
  } finally { await controller.close() }
})

for (const allLatest of [false, true]) caseTest(`client upgrade skips missing installation digests and preserves verified clients (${allLatest ? 'latest' : 'explicit'})`, {
  category: 'harness', reason: 'Exercises isolation, public preview and start with mixed client installation facts; no native installation is simulated.',
}, async () => {
  const core = release('client-core', '1.0.0', 'component-v1'), next = release('client-core', '1.1.0', 'component-v1')
  const local = installed(core, 'platform')
  delete local.installation
  const clients = [
    { id: 'source', lifecycle: 'active' as const, platform: 'linux' as const, components: [local] },
    { id: 'verified', lifecycle: 'active' as const, platform: 'linux' as const, components: [installed(core, 'platform')] },
  ]
  const { controller } = controllerFixture([], clients, [core, next])
  try {
    const isolation = await controller.isolation()
    assert.deepEqual(isolation.map(item => `${item.nodeId}/${item.componentId}`), ['source/client-core'])
    assert.match(isolation[0]!.reason, /缺少可核验的安装制品摘要/)
    const preview = await controller.preview({ nodeIds: ['source', 'verified'], targets: allLatest ? [] : [next],
      ...(allLatest ? { allLatest: true, scope: 'client' as const } : {}) }, 'owner')
    assert.ok(preview.plan)
    assert.deepEqual(preview.plan!.hosts.filter(host => host.role === 'client').map(host => host.nodeId), ['verified'])
    assert.equal(preview.plan!.hosts.find(host => host.nodeId === 'verified')!.components[0]!.release.version, next.version)
    if (allLatest) assert.equal(preview.impact!.clients.devices.some(device => device.nodeId === 'source'), false)
    else assert.match(preview.impact!.clients.devices.find(device => device.nodeId === 'source')!.reasons.join('；'), /已跳过升级/)
    const authorized = await controller.start(preview.id, 'owner')
    assert.equal(authorized.childPlanId, preview.plan!.id)
    assert.equal(clients[0]!.components[0]!.installation, undefined)
  } finally { await controller.close() }
})

caseTest('skipped source clients retain known Service compatibility warnings and receive no companion upgrade', {
  category: 'harness', reason: 'Checks real planner admission through Control when a skipped client has a known reverse dependency.',
}, async () => {
  const service = release('service-a'), nextService = release('service-a', '2.0.0')
  const core = installed(release('client-core', '1.0.0', 'component-v1'), 'platform')
  delete core.installation!.artifactSha256
  const consumer = { ...release('consumer', '1.0.0', '5'), dependencies: [{ componentId: service.componentId, host: 'service' as const, range: '>=1.0.0 <2.0.0-0' }] }
  const nextConsumer = { ...release('consumer', '2.0.0', '5'), dependencies: [{ componentId: service.componentId, host: 'service' as const, range: '>=2.0.0 <3.0.0-0' }] }
  const { controller } = controllerFixture([installed(service)], [
    { id: 'source', lifecycle: 'active', platform: 'linux', components: [core, installed(consumer)] },
  ], [service, nextService, consumer, nextConsumer])
  try {
    const preview = await controller.preview({ nodeIds: ['source'], targets: [], allLatest: true, scope: 'all' }, 'owner')
    assert.ok(preview.plan)
    assert.equal(preview.plan!.hosts.some(host => host.nodeId === 'source'), false)
    assert.equal(preview.plan!.hosts[0]!.components[0]!.release.version, nextService.version)
    assert.ok(preview.compatibilityWarnings?.some(warning => warning.nodeId === 'source' && warning.dependencyId === service.componentId))
    assert.match(preview.impact!.clients.devices.find(device => device.nodeId === 'source')!.reasons.join('；'), /已跳过升级/)
  } finally { await controller.close() }
})

caseTest('queued Control Host upgrade ignores an unrelated client installation change at freeze', {
  category: 'harness', reason: 'Exercises the queue freeze CAS through the Control controller with a real relevant-host comparison.',
}, async () => {
  const host = release('control-host', '1.0.0', 'server-host-v1'), nextHost = release('control-host', '1.1.0', 'server-host-v1')
  const b = release('client-b', '1.0.0', '5'), nextB = release('client-b', '1.1.0', '5')
  const clients = [{ id: 'unrelated', lifecycle: 'active' as const, platform: 'linux' as const, components: [installed(b)] }]
  let mutate = false
  const { state, controller } = controllerFixture([installed(host, 'platform')], clients, [host, nextHost, b, nextB], async () => {
    if (mutate) { clients[0]!.components = [installed(nextB)]; mutate = false }
  })
  try {
    const preview = await controller.preview({ nodeIds: [], targets: [{ componentId: nextHost.componentId, version: nextHost.version }] }, 'owner')
    const queued = state.current.deploymentPreviews[0] as unknown as { plan?: unknown; authorizedAt?: string; predecessorHosts: unknown[]; error?: string }
    assert.ok(preview.plan)
    delete queued.plan
    queued.authorizedAt = new Date().toISOString()
    queued.predecessorHosts = []
    mutate = true
    await controller.wake()
    assert.equal(queued.error, undefined)
    assert.ok(state.current.deployments.length > 0)
  } finally { await controller.close() }
})

caseTest('queued Service freeze rejects a changed undeclared legacy installation instead of reclassifying its eligibility', {
  category: 'harness', reason: 'Exercises queued-plan isolation and snapshot guards for the newly scoped legacy-client eligibility boundary.',
}, async () => {
  const service = release('service-a'), next = release('service-a', '1.1.0')
  const legacy = installed(release('legacy-client', '0.9.0', '5'))
  delete legacy.dependencies
  const clients = [{ id: 'legacy', lifecycle: 'active' as const, platform: 'linux' as const, components: [legacy] }]
  const { state, controller } = controllerFixture([installed(service)], clients, [service, next])
  try {
    const preview = await controller.preview({ nodeIds: [], targets: [{ componentId: next.componentId, version: next.version }] }, 'owner')
    const queued = state.current.deploymentPreviews[0] as unknown as { plan?: unknown; authorizedAt?: string; predecessorHosts: unknown[]; error?: string }
    assert.match(preview.isolated![0]!.reason, /未上报安装依赖声明/)
    delete queued.plan
    queued.authorizedAt = new Date().toISOString()
    queued.predecessorHosts = []
    clients[0]!.components[0] = { ...legacy, installation: { ...legacy.installation!, digest: 'd'.repeat(64) } }
    await controller.wake()
    assert.match(queued.error!, /queued deployment isolation changed/)
    assert.equal(state.current.deployments.length, 0)
  } finally { await controller.close() }
})

caseTest('same-host preview preserves independent peers while rejecting selected and required baseline drift', {
  category: 'harness', reason: 'Exercises component-scoped CAS through the real Control authorization path, including Host releases.',

}, async () => {
  const a = release('service-a'), nextA = release('service-a', '1.1.0'), b = release('service-b'), nextB = release('service-b', '1.1.0')
  const server = [installed(a), installed(b)]
  const { controller } = controllerFixture(server, [], [a, nextA, b, nextB])
  try {
    const preview = await controller.preview({ nodeIds: [], targets: [{ componentId: nextA.componentId, version: nextA.version }] }, 'owner')
    server[1] = installed(nextB)
    const started = await controller.start(preview.id, 'owner')
    assert.deepEqual(hostTransactionComponents(started.plan!.hosts.find(host => host.nodeId === 'server')!).map(item => item.release.componentId), ['service-a'])
  } finally { await controller.close() }

  const targetServer = [installed(a), installed(b)]
  const target = controllerFixture(targetServer, [], [a, nextA, b, nextB])
  try {
    const preview = await target.controller.preview({ nodeIds: [], targets: [{ componentId: nextA.componentId, version: nextA.version }] }, 'owner')
    targetServer[0] = installed(nextA)
    await assert.rejects(() => target.controller.start(preview.id, 'owner'), /installed baseline changed after preview: server\/service-a/)
  } finally { await target.controller.close() }

  const provider = release('provider'), nextProvider = release('provider', '1.1.0')
  const consumer = { ...a, dependencies: [{ componentId: provider.componentId, range: '>=1.0.0 <2.0.0-0' }] }
  const nextConsumer = { ...nextA, dependencies: consumer.dependencies }
  const dependencyServer = [installed(consumer), installed(provider)]
  const dependency = controllerFixture(dependencyServer, [], [consumer, nextConsumer, provider, nextProvider])
  try {
    const preview = await dependency.controller.preview({ nodeIds: [], targets: [{ componentId: nextConsumer.componentId, version: nextConsumer.version }] }, 'owner')
    dependencyServer[1] = installed(nextProvider)
    await assert.rejects(() => dependency.controller.start(preview.id, 'owner'), /installed baseline changed after preview: server\/provider/)
  } finally { await dependency.controller.close() }

  const host = release('control-host', '1.0.0', 'server-host-v1'), nextHost = release('control-host', '1.1.0', 'server-host-v1')
  const c = release('service-c')
  const hostServer = [installed(host, 'platform'), installed(b)]
  const scopedHost = controllerFixture(hostServer, [], [host, nextHost, b, nextB, c])
  try {
    const preview = await scopedHost.controller.preview({ nodeIds: [], targets: [{ componentId: nextHost.componentId, version: nextHost.version }] }, 'owner')
    hostServer[1] = installed(nextB)
    const started = await scopedHost.controller.start(preview.id, 'owner')
    assert.deepEqual(hostTransactionComponents(started.plan!.hosts.find(item => item.nodeId === 'server')!).map(item => item.release.componentId), ['control-host'])
  } finally { await scopedHost.controller.close() }

  const membershipServer = [installed(host, 'platform'), installed(b)]
  const membership = controllerFixture(membershipServer, [], [host, nextHost, b, c])
  try {
    const preview = await membership.controller.preview({ nodeIds: [], targets: [{ componentId: nextHost.componentId, version: nextHost.version }] }, 'owner')
    membershipServer.push(installed(c))
    const started = await membership.controller.start(preview.id, 'owner')
    assert.deepEqual(hostTransactionComponents(started.plan!.hosts.find(item => item.nodeId === 'server')!).map(item => item.release.componentId), ['control-host'])
  } finally { await membership.controller.close() }
})


caseTest('server preview keeps unselected clients out of upgrade totals', {
  category: 'harness', reason: 'Exercises the Control preview boundary without auto-selecting a cross-host consumer.',
}, async () => {
  const service1 = release('service', '1.0.0'), service2 = release('service', '2.0.0')
  const consumer1 = { ...release('consumer', '1.0.0', 'component-v1'), dependencies: [{ componentId: 'service', range: '>=1.0.0 <2.0.0-0', host: 'service' as const }] }
  const consumer2 = { ...release('consumer', '2.0.0', 'component-v1'), dependencies: [{ componentId: 'service', range: '>=2.0.0 <3.0.0-0', host: 'service' as const }] }
  const other = release('other', '1.0.0', 'component-v1')
  const clients = [
    { id: 'affected', lifecycle: 'active' as const, platform: 'linux' as const, hostname: 'Affected device', lastSeenAt: new Date().toISOString(), components: [installed(consumer1)] },
    { id: 'unaffected', lifecycle: 'active' as const, platform: 'linux' as const, hostname: 'Unaffected device', lastSeenAt: new Date().toISOString(), components: [installed(other)] },
  ]
  const { controller } = controllerFixture([installed(service1)], clients, [service1, service2, consumer1, consumer2, other])
  try {
    const preview = await controller.preview({ nodeIds: [], scope: 'server', targets: [{ componentId: 'service', version: '2.0.0' }] }, 'owner')
    assert.deepEqual(preview.impact?.server.actual.map(item => item.componentId), ['service'])
    assert.equal(preview.impact?.clients.upgradeable, 0)
  } finally { await controller.close() }
})

caseTest('an unrelated unverifiable client does not block or join an independent Service upgrade', {
  category: 'harness', reason: 'Keeps an independent server target executable without selecting or upgrading the unrelated device.',

}, async () => {
  const service1 = release('service', '1.0.0'), service2 = release('service', '2.0.0')
  const local: ComponentState = { id: 'local-client-plugin', type: 'feature', version: '0.0.0-dev.1', health: 'healthy',
    installation: { version: '0.0.0-dev.1', digest: 'c'.repeat(64), artifactSha256: 'c'.repeat(64), enabled: true } }
  const clients = [{ id: 'unknown-client', lifecycle: 'active' as const, platform: 'linux' as const, hostname: 'Unknown device', lastSeenAt: new Date().toISOString(), components: [local] }]
  const { controller } = controllerFixture([installed(service1)], clients, [service1, service2])
  try {
    const options = await controller.serverOptions()
    assert.deepEqual(options.map(option => [option.componentId, option.status, option.targetVersion]), [['service', 'available', '2.0.0']])
    const preview = await controller.preview({ nodeIds: [], scope: 'server', targets: [{ componentId: 'service', version: '2.0.0' }] }, 'owner')
    assert.deepEqual(preview.impact?.server.blocked, [])
    assert.equal(preview.impact?.clients.upgradeable, 0)
    assert.equal(preview.impact?.clients.unavailable, 0)
    assert.ok((await controller.start(preview.id, 'owner')).childPlanId)
  } finally { await controller.close() }
})

caseTest('a compatible declaration from an unverifiable client preserves its Service provider', {
  category: 'harness', reason: 'A catalog-missing unselected client does not prevent its compatible Service provider from upgrading.',
}, async () => {
  const service1 = release('service', '1.0.0'), service2 = release('service', '2.0.0')
  const local: ComponentState = { id: 'local-client-plugin', type: 'feature', version: '0.0.0-dev.1', health: 'healthy',
    dependencies: [{ componentId: 'service', range: '>=1.0.0 <3.0.0-0', host: 'service' }],
    installation: { version: '0.0.0-dev.1', digest: 'c'.repeat(64), artifactSha256: 'c'.repeat(64), enabled: true } }
  const clients = [{ id: 'related-client', lifecycle: 'active' as const, platform: 'linux' as const, hostname: 'Related device', lastSeenAt: new Date().toISOString(), components: [local] }]
  const { controller } = controllerFixture([installed(service1)], clients, [service1, service2])
  try {
    const option = (await controller.serverOptions())[0]!
    assert.equal(option.status, 'available')
    const preview = await controller.preview({ nodeIds: [], scope: 'server', targets: [{ componentId: 'service', version: '2.0.0' }] }, 'owner')
    assert.ok(preview.plan)
    assert.deepEqual(preview.impact?.server.blocked, [])
    assert.equal(preview.impact?.clients.upgradeable, 0)
    assert.equal(preview.impact?.clients.unavailable, 0)
    assert.ok((await controller.start(preview.id, 'owner')).childPlanId)
  } finally { await controller.close() }
})


caseTest('an unselected client with no compatible companion does not block the selected Service target', {
  category: 'harness', reason: 'Preserves an executable Service-only plan without selecting an incompatible client.',
}, async () => {
  const service1 = release('service', '1.0.0'), service2 = release('service', '2.0.0')
  const consumer = { ...release('consumer', '1.0.0', 'component-v1'), dependencies: [{ componentId: 'service', range: '>=1.0.0 <2.0.0-0', host: 'service' as const }] }
  const clients = [{ id: 'incompatible', lifecycle: 'active' as const, platform: 'linux' as const, hostname: 'Incompatible device', lastSeenAt: new Date().toISOString(), components: [installed(consumer)] }]
  const { controller } = controllerFixture([installed(service1)], clients, [service1, service2, consumer])
  try {
    const options = await controller.serverOptions()
    assert.deepEqual(options.map(option => [option.componentId, option.status]), [['service', 'available']])
    const preview = await controller.preview({ nodeIds: [], scope: 'server', targets: [{ componentId: 'service', version: '2.0.0' }] }, 'owner')
    assert.deepEqual(preview.impact?.server.blocked, [])
    assert.equal(preview.blockingReasons, undefined)
    assert.deepEqual(preview.plan?.hosts.filter(host => host.components.some(item => item.change)).map(host => host.nodeId), ['server'])
    assert.ok((await controller.start(preview.id, 'owner')).childPlanId)
  } finally { await controller.close() }
})

caseTest('an independent queued Service plan freezes without selecting an unrelated client', {
  category: 'harness', reason: 'Exercises queued Service plan freezing without adding unrelated client work to the authorized target.',
}, async () => {
  const service1 = release('service', '1.0.0'), service2 = release('service', '2.0.0')
  const consumer = { ...release('consumer', '1.0.0', 'component-v1'), dependencies: [{ componentId: 'service', range: '>=1.0.0 <2.0.0-0', host: 'service' as const }] }
  const clients = [{ id: 'incompatible', lifecycle: 'active' as const, platform: 'linux' as const, components: [installed(consumer)] }]
  const { state, controller } = controllerFixture([installed(service1)], clients, [service1, service2, consumer])
  try {
    const preview = await controller.preview({ nodeIds: [], scope: 'server', targets: [{ componentId: 'service', version: '2.0.0' }] }, 'owner')
    const queued = state.current.deploymentPreviews[0] as unknown as { plan?: unknown; authorizedAt?: string; predecessorHosts: unknown[]; switchPolicy?: string; error?: string; childPlanId?: string }
    delete queued.plan
    queued.authorizedAt = new Date().toISOString()
    queued.predecessorHosts = []
    queued.switchPolicy = 'independent'
    await controller.wake()
    assert.equal(queued.error, undefined)
    assert.ok(queued.childPlanId)
    assert.equal(state.current.deployments.length, 1)

  } finally { await controller.close() }
})

caseTest('server preview reports offline and local-confirmation clients as unavailable now', {
  category: 'harness', reason: 'Uses actual heartbeat timestamps and Core confirmation semantics in the operator impact summary.',
}, async () => {
  const service1 = release('service', '1.0.0'), service2 = release('service', '2.0.0')
  const core1 = { ...release('client-core', '1.0.0', 'component-v1'), dependencies: [{ componentId: 'service', range: '>=1.0.0 <2.0.0-0', host: 'service' as const }] }
  const core2 = { ...release('client-core', '2.0.0', 'component-v1'), dependencies: [{ componentId: 'service', range: '>=2.0.0 <3.0.0-0', host: 'service' as const }] }
  const clients = [
    { id: 'online', lifecycle: 'active' as const, platform: 'linux' as const, lastSeenAt: new Date().toISOString(), components: [installed(core1)] },
    { id: 'offline', lifecycle: 'active' as const, platform: 'linux' as const, lastSeenAt: '1970-01-01T00:00:00.000Z', components: [installed(core1)] },
  ]
  const { controller } = controllerFixture([installed(service1)], clients, [service1, service2, core1, core2])
  try {
    const preview = await controller.preview({ nodeIds: ['online', 'offline'], scope: 'all', targets: [
      { componentId: 'service', version: '2.0.0' }, { componentId: 'client-core', version: '2.0.0' },
    ] }, 'owner')
    assert.equal(preview.impact?.clients.upgradeable, 0)
    assert.equal(preview.impact?.clients.unavailable, 2)
    assert.deepEqual(preview.impact?.clients.devices.map(device => [device.nodeId, device.status]), [['offline', 'offline'], ['online', 'confirmation-required']])
  } finally { await controller.close() }
})

caseTest('Control accepts a completed changed client despite unrelated unhealthy installed member', {
  category: 'harness', reason: 'Exercises the real deployment receipt guard after the Core executor completes a scoped target.',
}, async () => {
  const a = release('client-a', '1.0.0', '5'), next = release('client-a', '1.1.0', '5'), b = release('client-b', '1.0.0', '5')
  const client = { id: 'client', lifecycle: 'active' as const, platform: 'linux' as const, components: [installed(next), { ...installed(b), health: 'critical' as const }] }
  const { state, controller } = controllerFixture([], [client], [a, next, b])
  try {
    const plan = createDeploymentPlan({ baselines: [{ nodeId: 'server', role: 'server', components: [] },
      { nodeId: 'client', role: 'client', components: [a, b].map(item => ({ release: item, installation: installed(item).installation! })) }],
      releases: [a, next, b], nodeIds: ['client'], targets: [next], catalogRevision: 'c'.repeat(64), createdBy: 'owner',
      createdAt: '2026-09-22T00:00:00Z', prepareTimeoutMs: 0 })
    const execution = { ...startDeployment(plan), requestId: 'request', serverOperations: [] }
    const clientState = execution.hosts.find(host => host.nodeId === 'client')!
    clientState.phase = 'switching'
    ;(state.current.deployments as unknown as typeof execution[]).push(execution)
    const installations = Object.fromEntries(hostTransactionComponents(plan.hosts.find(host => host.nodeId === 'client')!).map(item => [item.release.componentId,
      client.components.find(component => component.id === item.release.componentId)?.installation ?? null]))
    const receipt = { planId: plan.id, nodeId: 'client', preparationId: clientState.preparationId,
      phase: 'completed' as const, confirmed: true, installations }
    assert.deepEqual((await controller.receive('client', [receipt])).errors, [])
    assert.equal(clientState.phase, 'completed')
  } finally { await controller.close() }
})

caseTest('scoped publication ignores malformed unrelated source but rejects it when selected or full', {
  category: 'harness', reason: 'Exercises release source parsing through the public incremental planner.',
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'icode-scope-source-'))
  const before = process.cwd()
  try {
    const checkout = join(root, 'checkout')
    const objects = join(root, 'objects')
    mkdirSync(objects, { recursive: true })
    const commonObjects = resolve(before, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: before, encoding: 'utf8' }).trim(), 'objects')
    const sourceEnvironment = { ...process.env, GIT_INDEX_FILE: join(root, 'source-index'), GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: commonObjects, GIT_AUTHOR_NAME: 'Scope Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Scope Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
    const sourceGit = (...args: string[]) => execFileSync('git', args, { cwd: before, env: sourceEnvironment, encoding: 'utf8' }).trim()
    sourceGit('read-tree', 'HEAD')
    sourceGit('add', '-A')
    const snapshot = execFileSync('git', ['commit-tree', sourceGit('write-tree'), '-p', sourceGit('rev-parse', 'HEAD')], { cwd: before, env: sourceEnvironment, encoding: 'utf8', input: 'isolated current source fixture\n' }).trim()
    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', before, checkout])
    appendFileSync(join(checkout, '.git/objects/info/alternates'), `${objects}\n`)
    execFileSync('git', ['-C', checkout, 'checkout', '--quiet', '-B', 'main', snapshot])
    symlinkSync(join(before, 'node_modules'), join(checkout, 'node_modules'), 'junction')
    writeFileSync(join(checkout, 'business/foundation/team-groups/manifest.json'), '{')
    const fixtureGit = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim()
    fixtureGit('add', 'business/foundation/team-groups/manifest.json')
    fixtureGit('-c', 'user.name=Scope Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'malformed unrelated source')
    const sha = fixtureGit('rev-parse', 'HEAD')
    process.chdir(checkout)
    const catalog = { schemaVersion: 2, revision: 'a'.repeat(64), releases: {}, combinations: {}, platform: {}, features: {}, bootstrap: {} }
    await createIncrementalPlan(root, parsePlanRequest(['--ref', 'main', '--channel', 'test', '--scope', 'agent-adapter-opencode']), sha, { catalog, buildNumber: '1' } as Parameters<typeof createIncrementalPlan>[3])
    await assert.rejects(() => createIncrementalPlan(root, parsePlanRequest(['--ref', 'main', '--channel', 'test', '--scope', 'team-groups']), sha, { catalog, buildNumber: '1' } as Parameters<typeof createIncrementalPlan>[3]), SyntaxError)
    await assert.rejects(() => createIncrementalPlan(root, parsePlanRequest(['--ref', 'main', '--channel', 'test', '--scope', 'all']), sha, { catalog, buildNumber: '1' } as Parameters<typeof createIncrementalPlan>[3]), SyntaxError)
  } finally { process.chdir(before); rmSync(root, { recursive: true, force: true }) }
})

caseTest('ordinary client upgrades leave Service providers outside the execution plan', {
  category: 'harness', reason: 'Uses the production Control planner to prove client upgrades never expand into a Service deployment.',
}, async () => {
  const consumer = release('consumer', '1.0.0', '5')
  const next = { ...release('consumer', '2.0.0', '5'),
    dependencies: [{ componentId: 'consumer-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' as const }] }
  const consumerServer = { ...release('consumer-server'), dependencies: [{ componentId: 'provider-server', range: '>=1.0.0-0 <2.0.0-0' }] }
  const providerServer = release('provider-server')
  const { controller } = controllerFixture([installed(consumerServer), installed(providerServer)],
    [{ id: 'client-a', lifecycle: 'active', platform: 'linux', components: [installed(consumer)] }],
    [consumer, next, consumerServer, providerServer])
  try {
    const preview = await controller.preview({ nodeIds: ['client-a'], targets: [{ componentId: next.componentId, version: next.version }], scope: 'client' }, 'owner')
    assert.ok(preview.plan)
    const clientHost = preview.plan!.hosts.find(host => host.role === 'client')!
    assert.deepEqual(clientHost.components.filter(item => item.change).map(item => item.release.componentId), ['consumer'])
    const serverIds = preview.plan!.hosts.find(host => host.role === 'server')!.components.map(item => item.release.componentId)
    assert.deepEqual(serverIds, [])
    assert.equal(clientHost.validationMode, 'version')
    assert.deepEqual(deploymentServiceRequirements(preview.plan!, clientHost), [])
    assert.equal((await controller.start(preview.id, 'owner')).childPlanId, preview.plan!.id)
  } finally { await controller.close() }
})

caseTest('ordinary version previews retain only unselected local installations without blocking missing old proof', {
  category: 'harness', reason: 'Exercises real Control preview, authorization and persisted metadata with missing historical releases and publication proofs.',
}, async () => {
  const before = release('ordinary-client', '1.0.0', '5'), next = release('ordinary-client', '2.0.0', '5'), localTarget = release('local-client', '2.0.0', '5')
  const local = (id: string): ComponentState => ({ id, type: 'feature', version: '1.0.0', health: 'healthy', installation: { version: '1.0.0', digest: 'c'.repeat(64), enabled: true } })
  const { controller } = controllerFixture([], [{ id: 'ordinary', lifecycle: 'active', platform: 'linux', components: [installed(before), local('local-client'), local('retained-client')] }], [before, next, localTarget])
  try {
    const preview = await controller.preview({ scope: 'client', nodeIds: ['ordinary'], targets: [next, localTarget] }, 'owner')
    assert.ok(preview.plan)
    assert.deepEqual(preview.isolated?.map(item => item.componentId), ['retained-client'])
    assert.deepEqual(preview.plan!.hosts.find(host => host.nodeId === 'ordinary')!.isolated?.map(item => item.componentId), ['retained-client'])
    assert.equal(preview.impact!.clients.devices[0]!.status, 'confirmation-required')
    assert.deepEqual(preview.blockingReasons ?? [], [])
    const authorized = await controller.start(preview.id, 'owner')
    assert.equal(authorized.childPlanId, preview.plan!.id)
    assert.deepEqual(authorized.isolated, preview.isolated)
  } finally { await controller.close() }
})

caseTest('strict no-op still rejects isolation on the selected server', {
  category: 'harness', reason: 'Checks that narrowing dependency-only isolation does not allow an unverified installation on the selected host.',
}, async () => {
  const service = release('service-a'), local = installed(release('local-server'))
  const { controller } = controllerFixture([installed(service), local], [], [service])
  try {
    const preview = await controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'owner')
    assert.ok(preview.isolated?.some(item => item.nodeId === 'server' && item.componentId === local.id))
    await assert.rejects(controller.start(preview.id, 'owner'), /没有可执行的升级项/)
  } finally { await controller.close() }
})

caseTest('exact server verification can complete beside an independent isolated plugin', {
  category: 'harness', reason: 'Exercises authorization and actual verification receipt for a scoped no-op, preserving the isolation evidence for non-target installations.',
}, async () => {
  const service = release('service-a'), local = installed(release('local-server'))
  const { controller } = controllerFixture([installed(service), local], [], [service])
  try {
    const selection = { scope: 'server' as const, nodeIds: [], targets: [{ componentId: service.componentId, version: service.version }], enableTargets: [service.componentId] }
    const preview = await controller.preview(selection, 'owner')
    assert.ok(preview.plan?.hosts.every(host => host.components.every(item => !item.change)))
    assert.deepEqual(preview.isolated?.map(item => item.componentId), [local.id])
    delete local.dependencies
    await assert.rejects(controller.start(preview.id, 'owner'), /exact server verification changed after preview/)
    local.dependencies = []
    const authorized = await controller.start(preview.id, 'owner')
    assert.equal(authorized.childPlanId, preview.plan!.id)
    assert.deepEqual(authorized.isolated, preview.isolated)
    assert.equal(controller.snapshot().executions[0]!.hosts[0]!.phase, 'completed')

    delete local.dependencies
    const unknown = await controller.preview(selection, 'owner')
    assert.ok(unknown.isolated?.some(item => item.componentId === local.id && item.independenceUnverified))
    await assert.rejects(controller.start(unknown.id, 'owner'), /没有可执行的升级项/)
  } finally { await controller.close() }
})

caseTest('all-latest server preview reports an unavailable platform Host as a conflict', {
  category: 'harness', reason: 'Source development has no installed Control Host identity; the preview must fail explicitly instead of returning an opaque server error.',
}, async () => {
  const releases = [release('control-host', '1.0.0', 'server-host-v1'), release('business-host', '1.0.0', 'server-host-v1')]
  const { controller } = controllerFixture([], [], releases, undefined, async () => {
    throw new Error('installed control-host identity is unavailable or invalid')
  })
  try {
    await assert.rejects(() => controller.preview({ scope: 'server', nodeIds: [], targets: [], allLatest: true }, 'owner'),
      (error: any) => error?.status === 409 && /installed control-host identity is unavailable/.test(error.message))
  } finally { await controller.close() }
})
