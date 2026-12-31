// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { testGate, waitFor } from '../../../../../engineering/testing/async.js'
import { checkPluginReleaseDependencies, checkPluginReleaseMetadata } from '../../../../../engineering/release/contracts/plugin-release-validation.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { PluginScheduler } from '../../../../client/plugins/src/plugin-scheduler.js'
import { checkedActivationPolicy, checkedCatalogDependencyDeclarations, checkedDependencyDeclarations, checkedScheduleDeclaration, checkedScheduleDeclarations, isEagerActivation, isLazyDependency } from '../../../../shared/plugin-validation/declarations.js'

const repoRoot = join(import.meta.dirname, '../../../../..')

async function findBusinessManifests(directory: string): Promise<string[]> {
  const results: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) results.push(...await findBusinessManifests(fullPath))
    else if (entry.isFile() && entry.name === 'manifest.json') results.push(fullPath)
  }
  return results.sort()
}

caseTest('activation policy validator accepts explicit policies and preserves omitted default without materializing', {
  category: 'unit',
  reason: 'Guards the explicit activation manifest contract and prevents silent fallback for invalid values.',
}, () => {
  checkpoint.equal(checkedActivationPolicy(undefined), undefined)
  checkpoint.equal(checkedActivationPolicy('eager'), 'eager')
  checkpoint.equal(checkedActivationPolicy('on-demand'), 'on-demand')
  checkpoint.equal(isEagerActivation({}), false)
  checkpoint.equal(isEagerActivation({ activation: 'on-demand' }), false)
  checkpoint.equal(isEagerActivation({ activation: 'eager' }), true)
  for (const invalid of ['', 'lazy', 'auto', null, 1, true, {}]) {
    checkpoint.throws(() => checkedActivationPolicy(invalid), /invalid plugin activation policy/)
  }
})

caseTest('schedule declaration validator accepts valid interval and cron specs and rejects malformed inputs', {
  category: 'unit',
  reason: 'Validates both static manifest schedules and dynamic Host API schedule registrations.',
}, () => {
  checkpoint.deepEqual(checkedScheduleDeclarations(undefined), [])
  checkpoint.deepEqual(
    checkedScheduleDeclaration({ id: 'sync-job', intervalMs: 500, initialDelayMs: 50, action: 'sync.tick', payload: { mode: 'fast' } }),
    { id: 'sync-job', intervalMs: 500, initialDelayMs: 50, action: 'sync.tick', payload: { mode: 'fast' } },
  )
  checkpoint.deepEqual(
    checkedScheduleDeclaration({ id: 'cron-job', cron: '*/5 * * * *', action: 'cron.run' }),
    { id: 'cron-job', cron: '*/5 * * * *', action: 'cron.run' },
  )
  checkpoint.deepEqual(
    checkedScheduleDeclaration({ id: 'cron-sec', cron: '*/2 * * * * *', action: 'cron.sec' }),
    { id: 'cron-sec', cron: '*/2 * * * * *', action: 'cron.sec' },
  )
  for (const invalid of [
    null,
    [],
    { id: 'bad id', intervalMs: 100, action: 'ok' },
    { id: 'ok', intervalMs: 100, action: 'BadAction' },
    { id: 'both', intervalMs: 100, cron: '* * * * *', action: 'ok' },
    { id: 'neither', action: 'ok' },
    { id: 'too-fast', intervalMs: 5, action: 'ok' },
    { id: 'float', intervalMs: 100.5, action: 'ok' },
    { id: 'bad-cron', cron: 'not a cron', action: 'ok' },
    { id: 'delay-with-cron', cron: '* * * * *', initialDelayMs: 10, action: 'ok' },
    { id: 'neg-delay', intervalMs: 100, initialDelayMs: -1, action: 'ok' },
    { id: 'extra', intervalMs: 100, action: 'ok', unknownField: true },
    { id: 'oversized', intervalMs: 100, action: 'ok', payload: 'x'.repeat(20_000) },
  ]) {
    checkpoint.throws(() => checkedScheduleDeclaration(invalid))
  }
  checkpoint.throws(() => checkedScheduleDeclarations([
    { id: 'dup', intervalMs: 100, action: 'a' },
    { id: 'dup', intervalMs: 200, action: 'b' },
  ]), /duplicate plugin schedule id/)
})

caseTest('only account-access declares eager activation and agent-adapter-icode declares static maintenance schedule', {
  category: 'unit',
  reason: 'Dynamically scans all business/**/manifest.json plugins so only account-access stays eager after PR 2 and agent-adapter-icode declares its static maintenance schedule.',
}, async () => {
  const expectedEager = ['account-access']
  const manifestPaths = await findBusinessManifests(join(repoRoot, 'business'))
  const clientPlugins: Array<{ id: string; eager: boolean; schedules: ReturnType<typeof checkedScheduleDeclarations> }> = []
  for (const manifestPath of manifestPaths) {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as { id: string; client?: { activation?: unknown; schedules?: unknown } }
    if (!parsed.client) continue
    checkedActivationPolicy(parsed.client.activation)
    clientPlugins.push({
      id: parsed.id,
      eager: isEagerActivation(parsed.client as { activation?: 'eager' | 'on-demand' }),
      schedules: checkedScheduleDeclarations(parsed.client.schedules),
    })
  }
  checkpoint.ok(clientPlugins.length >= 27, `expected at least 27 client plugins under business/, found ${clientPlugins.length}`)
  const actualEager = clientPlugins.filter(item => item.eager).map(item => item.id).sort()
  checkpoint.deepEqual(actualEager, expectedEager, 'unexpected eager client plugins found in business/**/manifest.json')
  const icode = clientPlugins.find(item => item.id === 'agent-adapter-icode')
  checkpoint.ok(icode, 'agent-adapter-icode manifest must exist')
  checkpoint.deepEqual(icode!.schedules, [{ id: 'chrys-maintenance', intervalMs: 1_800_000, action: 'chrys.maintenance' }])
})

caseTest('PluginScheduler enforces manifest immutability, per-plugin cap, pause/resume skipping, drain/close boundaries, and post-error recovery', {
  category: 'unit',
  reason: 'Verifies PluginScheduler unit contracts for static/dynamic isolation, 64-schedule cap, pause/resume, drain/close, and error resilience.',
  timeout: 10_000,
}, async () => {
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'scheduler-unit-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const loggedErrors: Array<{ message: string; meta: unknown }> = []
  const baseLogger = context.logger('plugin.scheduler')
  const origLogger = context.logger.bind(context)
  ;(context as unknown as { logger: (name?: string) => typeof baseLogger }).logger = ((name?: string) => {
    const target = origLogger(name)
    if (name !== 'plugin.scheduler') return target
    return Object.assign(Object.create(target), {
      error: (message: string, meta?: unknown) => {
        loggedErrors.push({ message, meta })
      },
    })
  }) as unknown as typeof context.logger

  const dispatched: Array<{ pluginId: string; action: string; scheduleId: string }> = []
  let releaseDrainGate: (() => void) | undefined
  let drainStarted: (() => void) | undefined
  let releaseCloseGate: (() => void) | undefined
  let closeStarted: (() => void) | undefined
  let failOnce = true

  const scheduler = new PluginScheduler(context, async (pluginId, input) => {
    dispatched.push({ pluginId, action: input.action, scheduleId: input.scheduleId })
    if (input.action === 'gate.drain') {
      drainStarted?.()
      await new Promise<void>(resolve => { releaseDrainGate = resolve })
    } else if (input.action === 'gate.close') {
      closeStarted?.()
      await new Promise<void>(resolve => { releaseCloseGate = resolve })
    } else if (input.action === 'flaky.tick' && failOnce) {
      failOnce = false
      throw new Error('simulated tick failure')
    }
  })

  try {
    scheduler.syncManifestSchedules('cap-plugin', [
      { id: 'static-0', intervalMs: 60_000, action: 'static.noop' },
    ])
    checkpoint.throws(
      () => scheduler.registerDynamic('cap-plugin', { id: 'static-0', intervalMs: 1_000, action: 'override' }),
      /declared in manifest and cannot be overwritten dynamically/,
    )
    checkpoint.throws(
      () => scheduler.unregisterDynamic('cap-plugin', 'static-0'),
      /declared in manifest and cannot be unregistered dynamically/,
    )

    for (let i = 1; i < 64; i++) {
      scheduler.registerDynamic('cap-plugin', { id: `dyn-${i}`, intervalMs: 60_000, action: 'dyn.noop' })
    }
    checkpoint.equal(scheduler.list('cap-plugin').length, 64)
    scheduler.registerDynamic('cap-plugin', { id: 'dyn-1', intervalMs: 30_000, action: 'dyn.updated' })
    checkpoint.throws(
      () => scheduler.registerDynamic('cap-plugin', { id: 'dyn-64', intervalMs: 60_000, action: 'dyn.overflow' }),
      /exceeded maximum schedule count \(64\)/,
    )
    scheduler.clearPlugin('cap-plugin')

    scheduler.pausePlugin('pause-plugin')
    scheduler.registerDynamic('pause-plugin', { id: 'p-job', intervalMs: 30, initialDelayMs: 15, action: 'pause.tick' })
    await waitFor(
      () => records.some(r => r.name === 'plugin.schedule.skipped' && r.attributes?.componentId === 'pause-plugin' && r.attributes?.reason === 'paused'),
      Boolean,
      'paused schedule must emit plugin.schedule.skipped with reason paused',
      2_000,
    )
    checkpoint.equal(dispatched.filter(d => d.pluginId === 'pause-plugin').length, 0, 'paused plugin must not dispatch ticks')
    scheduler.resumePlugin('pause-plugin')
    await waitFor(
      () => dispatched.some(d => d.pluginId === 'pause-plugin' && d.scheduleId === 'p-job'),
      Boolean,
      'resumed plugin must resume firing ticks',
      2_000,
    )
    scheduler.clearPlugin('pause-plugin')

    scheduler.registerDynamic('flaky-plugin', { id: 'flaky-job', intervalMs: 30, initialDelayMs: 10, action: 'flaky.tick' })
    await waitFor(
      () => dispatched.filter(d => d.pluginId === 'flaky-plugin').length >= 2,
      Boolean,
      'schedule must continue firing after a failed tick',
      2_000,
    )
    checkpoint.ok(
      loggedErrors.some(entry => entry.message === 'plugin.schedule.failed'),
      'failed tick must log plugin.schedule.failed',
    )
    scheduler.clearPlugin('flaky-plugin')

    const drainEntered = new Promise<void>(resolve => { drainStarted = resolve })
    scheduler.registerDynamic('drain-plugin', { id: 'drain-job', intervalMs: 60_000, initialDelayMs: 10, action: 'gate.drain' })
    await drainEntered
    let drainSettled = false
    const drainPromise = scheduler.drainPlugin('drain-plugin', 2_000).then(() => { drainSettled = true })
    await new Promise(r => setTimeout(r, 30))
    checkpoint.equal(drainSettled, false, 'drainPlugin must wait until in-flight tick completes')
    releaseDrainGate!()
    await drainPromise
    checkpoint.equal(drainSettled, true)
    scheduler.clearPlugin('drain-plugin')

    const closeEntered = new Promise<void>(resolve => { closeStarted = resolve })
    scheduler.registerDynamic('close-plugin', { id: 'close-job', intervalMs: 60_000, initialDelayMs: 10, action: 'gate.close' })
    await closeEntered
    let closeSettled = false
    const closePromise = scheduler.close(2_000).then(() => { closeSettled = true })
    checkpoint.throws(
      () => scheduler.registerDynamic('close-plugin', { id: 'after-close', intervalMs: 1_000, action: 'noop' }),
      /plugin scheduler is closing/,
    )
    await new Promise(r => setTimeout(r, 30))
    checkpoint.equal(closeSettled, false, 'close must wait for in-flight tick completion')
    releaseCloseGate!()
    await closePromise
    checkpoint.equal(closeSettled, true)
  } finally {
    await scheduler.close(1_000)
    await telemetry.shutdown()
    await context.fiber.dispose()
  }
})

caseTest('PluginScheduler keeps one active run across repeated replacements and dispatches the latest interval after it drains', {
  category: 'unit',
  reason: 'A waking plugin may renew a running job before dispatch returns. Only overlapping ticks should be skipped, even if that dispatch fails.',
  timeout: 10_000,
}, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = testGate(t, 'first dispatch after renewal')
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'scheduler-replace', record: record => { records.push(record) } })
  telemetry.provide(context)
  const original = { id: 'sync', intervalMs: 80, initialDelayMs: 10, action: 'tick.first' }
  const latest = { id: 'sync', intervalMs: 60, initialDelayMs: 20, action: 'tick.latest', payload: { revision: 3 } }
  const calls: unknown[] = []
  let control = 0
  const scheduler = new PluginScheduler(context, async (pluginId, input) => {
    if (pluginId === 'control') {
      control++
      return
    }
    calls.push(input)
    if (calls.length === 1) {
      scheduler.registerDynamic(pluginId, { ...original, intervalMs: 30 })
      await gate.enter()
      throw new Error('first dispatch failed after renewal')
    }
  })
  try {
    scheduler.registerDynamic('control', original)
    scheduler.registerDynamic('worker', original)
    t.mock.timers.tick(10)
    await gate.entered
    scheduler.registerDynamic('worker', latest)
    checkpoint.throws(() => scheduler.registerDynamic('worker', { ...latest, intervalMs: 1 }), /invalid plugin schedule intervalMs/)
    checkpoint.deepEqual(scheduler.list('worker'), [{ ...latest, source: 'dynamic' }])
    t.mock.timers.tick(20)
    checkpoint.equal(calls.length, 1)
    checkpoint.deepEqual(records.filter(r => r.name === 'plugin.schedule.skipped').map(r => r.attributes?.reason), ['reentrant'])

    const draining = scheduler.drainPlugin('worker', 1_000)
    gate.release()
    await draining
    await scheduler.drainPlugin('control', 1_000)
    t.mock.timers.tick(59)
    checkpoint.equal(calls.length, 1)
    t.mock.timers.tick(1)
    await scheduler.drainPlugin('worker', 1_000)
    await scheduler.drainPlugin('control', 1_000)
    t.mock.timers.tick(60)
    await scheduler.drainPlugin('worker', 1_000)
    t.mock.timers.tick(20)
    await scheduler.drainPlugin('control', 1_000)
    checkpoint.equal(control, 3)
    checkpoint.deepEqual(calls, [
      { scheduleId: 'sync', action: 'tick.first' },
      { scheduleId: 'sync', action: 'tick.latest', payload: { revision: 3 } },
      { scheduleId: 'sync', action: 'tick.latest', payload: { revision: 3 } },
    ])
    checkpoint.deepEqual(records.filter(r => r.name === 'plugin.schedule.trigger' && r.attributes?.componentId === 'worker').map(r => r.status), ['error', 'ok', 'ok'])
  } finally {
    gate.release()
    await scheduler.close(1_000)
    await telemetry.shutdown()
    await context.fiber.dispose()
  }
})

caseTest('PluginScheduler drains withdrawn runs without rearming them on completion or restart', {
  category: 'unit',
  reason: 'Unregistering or clearing a job revokes its timer and persisted declaration, while an unfinished dispatch still excludes same-key work and holds shutdown.',
  timeout: 10_000,
}, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = testGate(t, 'withdrawn dispatch')
  const root = await mkdtemp(join(tmpdir(), 'icode-scheduler-withdraw-'))
  const storeFile = join(root, 'plugin-schedules.json')
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'scheduler-withdraw', record: record => { records.push(record) } })
  telemetry.provide(context)
  const spec = { id: 'sync', intervalMs: 30, action: 'tick.run' }
  let calls = 0
  const scheduler = new PluginScheduler(context, async () => {
    if (++calls === 1) await gate.enter()
  }, undefined, storeFile)
  try {
    scheduler.registerDynamic('worker', spec)
    await scheduler.persistDynamicSchedules()
    t.mock.timers.tick(30)
    await gate.entered
    checkpoint.equal(scheduler.unregisterDynamic('worker', spec.id), true)
    await scheduler.persistDynamicSchedules()
    checkpoint.deepEqual(JSON.parse(await readFile(storeFile, 'utf8')).plugins, {})
    scheduler.restorePluginDynamicSchedules('worker')
    checkpoint.deepEqual(scheduler.list('worker'), [])
    const draining = scheduler.drainPlugin('worker', 10)
    t.mock.timers.tick(10)
    await checkpoint.rejects(draining, /schedule drain timed out/)
    scheduler.pausePlugin('worker')
    scheduler.registerDynamic('worker', spec)
    await scheduler.persistDynamicSchedules()
    t.mock.timers.tick(30)
    scheduler.resumePlugin('worker')
    t.mock.timers.tick(30)
    checkpoint.equal(calls, 1)
    checkpoint.deepEqual(records.filter(r => r.name === 'plugin.schedule.skipped').map(r => r.attributes?.reason), ['paused', 'reentrant'])
    scheduler.clearPlugin('worker')
    await scheduler.persistDynamicSchedules()
    const closing = scheduler.close(10)
    t.mock.timers.tick(10)
    await checkpoint.rejects(closing, /plugin scheduler shutdown timed out/)
    gate.release()
    await scheduler.close(1_000)
    const restarted = new PluginScheduler(context, async () => { calls++ }, undefined, storeFile)
    try {
      await restarted.loadPersistedDynamicSchedules()
      restarted.restorePluginDynamicSchedules('worker')
      checkpoint.deepEqual(restarted.list('worker'), [])
      t.mock.timers.tick(100)
      checkpoint.equal(calls, 1)
    } finally {
      await restarted.close(1_000)
    }
  } finally {
    gate.release()
    await scheduler.close(1_000)
    await telemetry.shutdown()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('checkPluginReleaseMetadata rejects invalid activation policy and schedule declarations', {
  category: 'unit',
  reason: 'Ensures release metadata validation explicitly rejects invalid activation and schedules before publication.',
}, () => {
  const baseRelease = { componentId: 'sample-plugin' }
  const baseArtifact = { pluginScope: { layer: 'business' as const, id: 'sample-plugin' } }

  checkPluginReleaseMetadata({ ...baseArtifact }, baseRelease)
  checkPluginReleaseMetadata({ ...baseArtifact, activation: 'eager' }, baseRelease)
  checkPluginReleaseMetadata({
    ...baseArtifact,
    activation: 'on-demand',
    schedules: [{ id: 'hourly-sync', cron: '0 * * * *', action: 'sync.run' }],
  }, baseRelease)

  for (const invalidActivation of ['', 'lazy', 'auto', 123, null]) {
    checkpoint.throws(
      () => checkPluginReleaseMetadata({ ...baseArtifact, activation: invalidActivation }, baseRelease),
      /invalid plugin activation policy/,
    )
  }

  for (const invalidSchedules of [
    'not-an-array',
    [{ id: 'bad id', intervalMs: 100, action: 'ok' }],
    [{ id: 'both', intervalMs: 100, cron: '* * * * *', action: 'ok' }],
    [{ id: 'bad-cron', cron: 'invalid cron', action: 'ok' }],
    [{ id: 'dup', intervalMs: 100, action: 'a' }, { id: 'dup', intervalMs: 200, action: 'b' }],
  ]) {
    checkpoint.throws(
      () => checkPluginReleaseMetadata({ ...baseArtifact, schedules: invalidSchedules }, baseRelease),
    )
  }
})

caseTest('PluginScheduler persists dynamic schedules atomically, restores them across restarts, and fails loudly on corrupted store files', {
  category: 'unit',
  reason: 'Verifies dynamic schedules survive Core restarts without waking dormant plugins and never silently swallow corrupted persistence files.',
  timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-scheduler-persist-'))
  const storeFile = join(root, 'plugin-schedules.json')
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'scheduler-persist-test', emit: () => {} })
  telemetry.provide(context)
  try {
    const first = new PluginScheduler(context, async () => ({}), undefined, storeFile)
    await first.loadPersistedDynamicSchedules()
    first.registerDynamic('persisted-plugin', { id: 'task-1', intervalMs: 60_000, initialDelayMs: 20, action: 'task.run', payload: { taskId: '1' } })
    await first.persistDynamicSchedules()
    await first.close(1_000)

    const dispatched: Array<{ pluginId: string; action: string; scheduleId: string; payload?: unknown }> = []
    const second = new PluginScheduler(context, async (pluginId, input) => {
      dispatched.push({ pluginId, ...input })
    }, undefined, storeFile)
    try {
      await second.loadPersistedDynamicSchedules()
      second.restorePluginDynamicSchedules('persisted-plugin')
      checkpoint.equal(second.list('persisted-plugin').length, 1)
      await waitFor(() => dispatched.length, n => n >= 1, 'restored dynamic schedule must fire', 2_000)
      checkpoint.deepEqual(dispatched[0], { pluginId: 'persisted-plugin', action: 'task.run', scheduleId: 'task-1', payload: { taskId: '1' } })

      second.clearPlugin('persisted-plugin')
      await second.persistDynamicSchedules()
    } finally {
      await second.close(1_000)
    }

    const third = new PluginScheduler(context, async () => ({}), undefined, storeFile)
    try {
      await third.loadPersistedDynamicSchedules()
      third.restorePluginDynamicSchedules('persisted-plugin')
      checkpoint.deepEqual(third.list('persisted-plugin'), [], 'clearPlugin + persist must remove persisted dynamic schedules')
    } finally {
      await third.close(1_000)
    }

    await writeFile(storeFile, '{"version": 999, "plugins": {}}')
    const corrupt = new PluginScheduler(context, async () => ({}), undefined, storeFile)
    await checkpoint.rejects(corrupt.loadPersistedDynamicSchedules(), /invalid persisted plugin schedules store schema/)
    await corrupt.close(1_000)
  } finally {
    await telemetry.shutdown()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('PluginScheduler rejects malformed persisted store matrix without clearing state, enforces 0o600 and serialized concurrent persistence, and preserves manifest precedence on restore', {
  category: 'unit',
  reason: 'Covers persistence schema corruption matrix, non-ENOENT read errors, 0o600 permissions, concurrent persistDynamicSchedules serialization, and static manifest collision safety.',
  timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-scheduler-persist-edges-'))
  const storeFile = join(root, 'plugin-schedules.json')
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'scheduler-persist-edges-test', emit: () => {} })
  telemetry.provide(context)
  try {
    const writer = new PluginScheduler(context, async () => ({}), undefined, storeFile)
    try {
      const pending: Promise<void>[] = []
      for (let i = 0; i < 10; i++) {
        writer.registerDynamic('alpha-plugin', { id: `job-${i}`, intervalMs: 60_000, action: 'tick.run', payload: { i } })
        pending.push(writer.persistDynamicSchedules())
      }
      for (let i = 0; i < 5; i++) {
        writer.unregisterDynamic('alpha-plugin', `job-${i}`)
        pending.push(writer.persistDynamicSchedules())
      }
      writer.registerDynamic('alpha-plugin', { id: 'shared-id', intervalMs: 60_000, action: 'dynamic.override' })
      pending.push(writer.persistDynamicSchedules())
      await Promise.all(pending)

      if (process.platform !== 'win32') {
        const info = await stat(storeFile)
        checkpoint.equal(info.mode & 0o777, 0o600, 'plugin-schedules.json must be written with 0o600 permissions')
      }
      const onDisk = JSON.parse(await readFile(storeFile, 'utf8')) as { version: number; plugins: Record<string, Array<{ id: string; action: string }>> }
      checkpoint.equal(onDisk.version, 1)
      checkpoint.deepEqual(
        onDisk.plugins['alpha-plugin']?.map(s => s.id),
        writer.list('alpha-plugin').map(s => s.id),
        'concurrent persistDynamicSchedules must converge on final in-memory state',
      )
      checkpoint.equal((await readdir(root)).includes('plugin-schedules.json.tmp'), false, 'no staged tmp file remains after atomic rename')
    } finally {
      await writer.close(1_000)
    }

    const collisionHost = new PluginScheduler(context, async () => ({}), undefined, storeFile)
    try {
      await collisionHost.loadPersistedDynamicSchedules()
      collisionHost.syncManifestSchedules('alpha-plugin', [
        { id: 'shared-id', intervalMs: 30_000, action: 'manifest.owner' },
      ])
      collisionHost.restorePluginDynamicSchedules('alpha-plugin')
      const listed = collisionHost.list('alpha-plugin')
      const shared = listed.find(s => s.id === 'shared-id')
      checkpoint.deepEqual(shared, { id: 'shared-id', intervalMs: 30_000, action: 'manifest.owner', source: 'manifest' }, 'persisted dynamic entry must not overwrite static manifest schedule')
      checkpoint.ok(listed.some(s => s.id === 'job-5' && s.source === 'dynamic'), 'non-colliding persisted dynamic entries still restore')

      const overflowSchedules = Array.from({ length: 65 }, (_, i) => ({ id: `overflow-${i}`, intervalMs: 60_000, action: 'tick.run' }))
      const malformedCases: Array<{ label: string; content: string; pattern: RegExp }> = [
        { label: 'corrupted JSON syntax', content: '{"version": 1, "plugins": {', pattern: /JSON|Unexpected/i },
        { label: 'non-object top-level array', content: '[]', pattern: /invalid persisted plugin schedules store/ },
        { label: 'non-object plugins field', content: '{"version":1,"plugins":[]}', pattern: /invalid persisted plugin schedules store schema/ },
        { label: 'invalid pluginId traversal', content: JSON.stringify({ version: 1, plugins: { '../bad': [] } }), pattern: /invalid persisted schedules for plugin/ },
        { label: 'invalid pluginId uppercase', content: JSON.stringify({ version: 1, plugins: { BadPlugin: [] } }), pattern: /invalid persisted schedules for plugin/ },
        { label: 'non-array schedules list', content: JSON.stringify({ version: 1, plugins: { 'alpha-plugin': 'bad' } }), pattern: /invalid persisted schedules for plugin/ },
        { label: 'invalid schedule declaration', content: JSON.stringify({ version: 1, plugins: { 'alpha-plugin': [{ id: 'bad', action: 'tick.run' }] } }), pattern: /intervalMs|cron|invalid/i },
        { label: 'duplicate schedule id', content: JSON.stringify({ version: 1, plugins: { 'alpha-plugin': [{ id: 'dup', intervalMs: 60_000, action: 'a' }, { id: 'dup', intervalMs: 60_000, action: 'b' }] } }), pattern: /duplicate persisted schedule id/ },
        { label: 'exceeds 64 schedules cap', content: JSON.stringify({ version: 1, plugins: { 'alpha-plugin': overflowSchedules } }), pattern: /invalid persisted schedules for plugin/ },
        { label: 'invalid cron expression', content: JSON.stringify({ version: 1, plugins: { 'alpha-plugin': [{ id: 'bad-cron', cron: '99 * * * *', action: 'tick.run' }] } }), pattern: /cron|constraint|invalid/i },
      ]
      for (const item of malformedCases) {
        await writeFile(storeFile, item.content)
        await checkpoint.rejects(collisionHost.loadPersistedDynamicSchedules(), item.pattern, `must reject ${item.label}`)
      }

      const dirStorePath = join(root, 'store-is-dir')
      await mkdir(dirStorePath)
      const dirScheduler = new PluginScheduler(context, async () => ({}), undefined, dirStorePath)
      try {
        await checkpoint.rejects(dirScheduler.loadPersistedDynamicSchedules(), /EISDIR|illegal operation/i, 'non-ENOENT read error must surface explicitly')
      } finally {
        await dirScheduler.close(1_000)
      }

      collisionHost.clearPlugin('other-nonexistent')
      const beforeRestore = collisionHost.list('alpha-plugin').map(s => s.id)
      collisionHost.restorePluginDynamicSchedules('alpha-plugin')
      checkpoint.deepEqual(collisionHost.list('alpha-plugin').map(s => s.id), beforeRestore)
      await writeFile(storeFile, JSON.stringify({ version: 1, plugins: { 'keep-plugin': [{ id: 'kept-job', intervalMs: 60_000, action: 'keep.run' }] } }))
      const preserved = new PluginScheduler(context, async () => ({}), undefined, storeFile)
      try {
        await preserved.loadPersistedDynamicSchedules()
        await writeFile(storeFile, 'corrupted{{{')
        await checkpoint.rejects(preserved.loadPersistedDynamicSchedules(), /JSON|Unexpected/i)
        preserved.restorePluginDynamicSchedules('keep-plugin')
        checkpoint.deepEqual(preserved.list('keep-plugin').map(s => s.id), ['kept-job'], 'failed loadPersistedDynamicSchedules must not clear previously loaded state')
      } finally {
        await preserved.close(1_000)
      }
    } finally {
      await collisionHost.close(1_000)
    }
  } finally {
    await telemetry.shutdown()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('PluginScheduler detaches triggered ticks from registering operation context and assigns a fresh trace and operationId per firing', {
  category: 'unit',
  reason: 'Regression guard ensuring dynamic schedules registered inside an active operation do not inherit its traceId/parentSpanId/operationId or reuse one operationId across consecutive ticks.',
  timeout: 10_000,
}, async () => {
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'scheduler-trace-isolation-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const dispatched: number[] = []
  const scheduler = new PluginScheduler(context, async () => {
    dispatched.push(Date.now())
  })
  try {
    let outerOperationId: string | undefined
    await context.observe.run('outer.register-schedule', { componentId: 'trace-plugin' }, async operation => {
      outerOperationId = operation.id
      scheduler.registerDynamic('trace-plugin', { id: 'detached-tick', intervalMs: 25, initialDelayMs: 15, action: 'tick.run' })
    })
    await waitFor(() => dispatched.length, count => count >= 2, 'at least two scheduled ticks must fire', 2_000)
    scheduler.clearPlugin('trace-plugin')
    await scheduler.drainPlugin('trace-plugin', 2_000)
    await telemetry.flush()

    const outerSpan = records.find(r => r.kind === 'span' && r.name === 'outer.register-schedule')
    checkpoint.ok(outerSpan, 'outer registering operation span must be recorded')
    const triggerSpans = records.filter(r => r.kind === 'span' && r.name === 'plugin.schedule.trigger' && r.attributes?.componentId === 'trace-plugin')
    checkpoint.ok(triggerSpans.length >= 2, 'at least two trigger spans must be recorded')

    const seenOpIds = new Set<string>()
    const seenTraceIds = new Set<string>()
    for (const span of triggerSpans) {
      checkpoint.ok(span.operationId, 'each trigger span must have an operationId')
      checkpoint.notEqual(span.operationId, outerOperationId, 'trigger must not inherit registering operationId')
      checkpoint.notEqual(span.traceId, outerSpan!.traceId, 'trigger must not inherit registering traceId')
      checkpoint.equal(span.parentSpanId, undefined, 'trigger must start a fresh root trace without caller parentSpanId')
      checkpoint.equal(seenOpIds.has(span.operationId!), false, 'consecutive ticks must not share an operationId')
      checkpoint.equal(seenTraceIds.has(span.traceId), false, 'consecutive ticks must not share a traceId')
      seenOpIds.add(span.operationId!)
      seenTraceIds.add(span.traceId)
    }
  } finally {
    await scheduler.close(1_000)
    await telemetry.shutdown()
    await context.fiber.dispose()
  }
})

caseTest('dependency activation validator enforces on-demand/eager contracts, rejects service/resource activation, and aligns release metadata', {
  category: 'unit',
  reason: 'Verifies ComponentDependency.activation validation, non-materialized default, release metadata equality, and production lazy dependency declarations in agent-management/agent-execution/agent-resources/hook-management/adapters.',
}, async () => {
  const normalized = checkedDependencyDeclarations([
    { componentId: 'dep-default', range: '>=1.0.0 <2.0.0-0' },
    { componentId: 'dep-eager', range: '>=1.0.0 <2.0.0-0', activation: 'eager' },
    { componentId: 'dep-lazy', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' },
    { componentId: 'dep-opt-lazy', range: '>=1.0.0 <2.0.0-0', optional: true, activation: 'on-demand' },
  ], 'owner-plugin')
  checkpoint.equal('activation' in normalized[0]!, false, 'omitted dependency activation must not be materialized')
  checkpoint.equal(isLazyDependency(normalized[0]!), false)
  checkpoint.equal(isLazyDependency(normalized[1]!), false)
  checkpoint.equal(isLazyDependency(normalized[2]!), true)
  checkpoint.equal(isLazyDependency(normalized[3]!), true)

  for (const invalid of ['', 'lazy', 'auto', true, 1, null, {}]) {
    checkpoint.throws(
      () => checkedDependencyDeclarations([{ componentId: 'dep-a', range: '>=1.0.0 <2.0.0-0', activation: invalid }], 'owner-plugin'),
      /invalid, duplicate or self dependency/,
    )
  }
  checkpoint.throws(
    () => checkedDependencyDeclarations([{ componentId: 'svc-a', range: '>=1.0.0 <2.0.0-0', host: 'service', activation: 'on-demand' }], 'owner-plugin'),
    /service dependencies cannot declare client worker activation policy/,
  )
  checkpoint.throws(
    () => checkedDependencyDeclarations([{ componentId: 'res-a', range: '>=1.0.0 <2.0.0-0', host: 'resource', activation: 'on-demand' }], 'owner-plugin'),
    /resource dependencies cannot declare calls or optional loading/,
  )

  checkPluginReleaseDependencies(
    [{ componentId: 'dep-lazy', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' }],
    { componentId: 'owner-plugin', dependencies: [{ componentId: 'dep-lazy', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' }] },
  )
  checkpoint.throws(
    () => checkPluginReleaseDependencies(
      [{ componentId: 'dep-lazy', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' }],
      { componentId: 'owner-plugin', dependencies: [{ componentId: 'dep-lazy', range: '>=1.0.0 <2.0.0-0' }] },
    ),
    /release dependencies do not match/,
  )

  const readClientDeps = async (rel: string) => {
    const parsed = JSON.parse(await readFile(join(repoRoot, rel), 'utf8')) as { client: { id: string; dependencies: unknown } }
    return checkedDependencyDeclarations(parsed.client.dependencies, parsed.client.id)
  }
  const mgmtDeps = await readClientDeps('business/foundation/agent-management/manifest.json')
  for (const dep of mgmtDeps.filter(d => d.componentId.startsWith('agent-adapter-') || d.componentId === 'agent-execution')) {
    checkpoint.equal(dep.activation, 'on-demand', `agent-management dependency ${dep.componentId} must declare activation: on-demand`)
  }
  const execDeps = await readClientDeps('business/foundation/agent-execution/manifest.json')
  for (const dep of execDeps.filter(d => d.componentId.startsWith('agent-adapter-') || d.componentId === 'hook-management')) {
    checkpoint.equal(dep.activation, 'on-demand', `agent-execution dependency ${dep.componentId} must declare activation: on-demand`)
  }
  const resDeps = await readClientDeps('business/domain/agent-resources/manifest.json')
  for (const id of ['agent-management', 'mcp-market', 'skill-market']) {
    checkpoint.equal(resDeps.find(d => d.componentId === id)?.activation, 'on-demand', `agent-resources dependency ${id} must declare activation: on-demand`)
  }
})

caseTest('strict dependency validation rejects unknown fields while catalog read validation preserves future extensions intact', {
  category: 'unit',
  reason: 'Verifies strict publish/runtime rejection of typos/unknown dependency keys alongside non-stripping forward-compatible catalog validation.',
}, () => {
  const futureDep = {
    componentId: 'dep-a',
    range: '>=1.0.0 <2.0.0-0',
    futureRuntimeHint: 'lazy-v2',
    optional: true as const,
  }
  checkpoint.throws(
    () => checkedDependencyDeclarations([futureDep], 'owner-plugin'),
    /unknown dependency field: futureRuntimeHint/,
    'strict publish/runtime validation must reject unknown dependency fields',
  )
  checkpoint.throws(
    () => checkedDependencyDeclarations([{ componentId: 'dep-a', range: '>=1.0.0 <2.0.0-0', activaton: 'on-demand' }], 'owner-plugin'),
    /unknown dependency field: activaton/,
    'typos like activaton must fail fast at build/publish time',
  )

  const preserved = checkedCatalogDependencyDeclarations([futureDep], 'owner-plugin')
  checkpoint.deepEqual(preserved, [futureDep], 'catalog read must preserve unknown future dependency fields without stripping')
  checkpoint.equal(
    JSON.stringify(preserved),
    JSON.stringify([futureDep]),
    'catalog read must preserve key order so release snapshot bytes remain identical',
  )

  checkpoint.throws(
    () => checkedCatalogDependencyDeclarations([{ ...futureDep, activation: 'invalid' }], 'owner-plugin'),
    /invalid, duplicate or self dependency/,
  )
  checkpoint.throws(
    () => checkedCatalogDependencyDeclarations([{ componentId: 'dep-a', version: '1.0.0', range: '>=1.0.0 <2.0.0-0' }], 'owner-plugin'),
    /invalid, duplicate or self dependency/,
  )
  checkpoint.throws(
    () => checkedCatalogDependencyDeclarations([JSON.parse('{"componentId":"dep-a","range":">=1.0.0 <2.0.0-0","constructor":"bad"}')], 'owner-plugin'),
    /forbidden dependency field: constructor/,
  )

  checkpoint.throws(
    () => checkPluginReleaseDependencies([futureDep], { componentId: 'owner-plugin', dependencies: [futureDep] }),
    /unknown dependency field: futureRuntimeHint/,
  )
  checkpoint.doesNotThrow(() => checkPluginReleaseDependencies([futureDep], { componentId: 'owner-plugin', dependencies: [futureDep] }, { allowUnknownFields: true }))
  const tamperedDep = { ...futureDep, futureRuntimeHint: 'tampered' } as unknown as NonNullable<Parameters<typeof checkPluginReleaseDependencies>[1]['dependencies']>[number]
  checkpoint.throws(
    () => checkPluginReleaseDependencies([futureDep], { componentId: 'owner-plugin', dependencies: [tamperedDep] }, { allowUnknownFields: true }),
    /release dependencies do not match/,
  )
  checkpoint.throws(
    () => checkPluginReleaseDependencies([futureDep], { componentId: 'owner-plugin', dependencies: [{ componentId: 'dep-a', range: '>=1.0.0 <2.0.0-0', optional: true }] }, { allowUnknownFields: true }),
    /release dependencies do not match/,
  )
})
