// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { syncUiBundles, type UiBundle } from '../../../client/ui/src/app.js'
import { subscribeUiFailures, uiBundleFailures } from '../../../client/ui/src/extension-runtime.js'
import type { SlotContribution } from '../../../client/ui/src/contracts/slot-contribution.js'
import { observeBrowserOperation, tracedFetch, tracedJson } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'


flowTest('unknown UI bundles own their slots across rejected updates, replacement and disposal', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-ui-bundles-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'ui-bundle-test' })
  const releaseBrowserHook = setBrowserTelemetryTestHook(record => records.push(record))
  const observed = async <T>(terminal: 'ok' | 'error', attributes: Record<string, number>, body: (assert: Assertions) => Promise<T>) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'ui.bundles.sync', componentId: 'web-ui', terminal, checkpoints: {
      result: { event: terminal === 'ok' ? 'ui.bundles.synced' : 'operation.failed', attributes: { ...attributes, ...(terminal === 'error' ? { name: 'ui.bundles.sync' } : {}) } },
    } })
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const result = await body(assert)
      await waitForTraceOperation(operation.records, { name: 'ui.bundles.sync', componentId: 'web-ui', status: terminal })
      return result
    }))
  }
  const artifact = async (id: string, version: string, uiApi = '2') => {
    const path = join(root, `${id}-${version}-${uiApi}.mjs`)
    await writeFile(path, `
      export const version = ${JSON.stringify(version)};
      export const uiApi = ${JSON.stringify(uiApi)};
      export const events = [];
      export function mount() {}
      let withdraw;
      export const withdrawNavigationTwice = () => { withdraw(); withdraw(); };
      export default function(ctx, config) {
        events.push('started');
        withdraw = config.register({ id: 'navigation', slot: 'settings', title: 'Unknown plugin' });
        const page = config.register({ id: 'page', slot: 'page', title: 'Unknown plugin page' });
        ctx.effect(() => () => { withdraw(); page(); events.push('disposed'); });
      }
    `)
    const bundle: UiBundle = { id, version, module: pathToFileURL(path).href }
    return { bundle, module: await importFixtureModule(bundle.module) as { events: string[]; withdrawNavigationTwice(): void } }
  }
  try {
    const first = await artifact('unknown-alpha', '1.0.0')
    const second = await artifact('unknown-beta', '1.0.0')
    const replacement = await artifact('unknown-alpha', '2.0.0', '3')
    const incompatible = await artifact('unknown-alpha', '3.0.0', '1')
    await observed('ok', { requested: 2, active: 2, slots: 4 }, async (assert: Assertions) => {
      const loaded = await syncUiBundles([first.bundle, second.bundle], undefined, browserObservation)
      assert.deepEqual(loaded.map(slot => [slot.bundleId, slot.slot]), [
        ['unknown-alpha', 'settings'], ['unknown-alpha', 'page'], ['unknown-beta', 'settings'], ['unknown-beta', 'page'],
      ])
    })
    await observed('error', { requested: 2 }, async (assert: Assertions) => {
      await assert.rejects(syncUiBundles([{ ...first.bundle, version: '9.0.0' }, second.bundle], undefined, browserObservation), /UI version mismatch/)
    })
    await observed('error', { requested: 2 }, async (assert: Assertions) => {
      await assert.rejects(syncUiBundles([incompatible.bundle, second.bundle], undefined, browserObservation), /UI API is not supported/)
    })
    await observed('error', { requested: 2 }, async (assert: Assertions) => {
      await assert.rejects(syncUiBundles([{ ...first.bundle, version: '9.0.0', module: replacement.bundle.module }, second.bundle], undefined, browserObservation), /UI version mismatch/)
      assert.deepEqual(first.module.events, ['started'])
      assert.deepEqual(incompatible.module.events, [])
    })
    first.module.withdrawNavigationTwice()
    const retained = await observed('ok', { requested: 2, active: 2, slots: 3 }, async (assert: Assertions) => {
      const retained = await syncUiBundles([first.bundle, second.bundle], undefined, browserObservation)
      assert.deepEqual(retained.map(slot => [slot.bundleId, slot.slot]), [
        ['unknown-alpha', 'page'], ['unknown-beta', 'settings'], ['unknown-beta', 'page'],
      ], 'repeating one contribution cleanup must not remove another contribution')
      return retained
    })
    await observed('ok', { requested: 1, active: 2, slots: 3 }, async (assert: Assertions) => {
      const deferred = await syncUiBundles([replacement.bundle], () => true, browserObservation)
      assert.deepEqual(deferred, retained, 'editing keeps both changed and removed UI bundles mounted')
      assert.deepEqual(first.module.events, ['started'])
      assert.deepEqual(second.module.events, ['started'])
      assert.deepEqual(replacement.module.events, [])
    })
    let checks = 0
    await observed('ok', { requested: 2, active: 2, slots: 3 }, async (assert: Assertions) => {
      assert.deepEqual(await syncUiBundles([replacement.bundle, second.bundle], () => ++checks > 1, browserObservation), retained,
        'editing that starts while the replacement module loads also preserves the mounted UI')
      assert.deepEqual(replacement.module.events, [])
    })
    await observed('ok', { requested: 2, active: 2, slots: 4 }, async (assert: Assertions) => {
      const updated = await syncUiBundles([replacement.bundle, second.bundle], undefined, browserObservation)
      assert.equal(updated.length, 4)
      assert.deepEqual(first.module.events, ['started', 'disposed'])
      assert.deepEqual(replacement.module.events, ['started'])
      assert.deepEqual(second.module.events, ['started'])
    })
    await observed('ok', { requested: 1, active: 1, slots: 2 }, async (assert: Assertions) => {
      const remaining = await syncUiBundles([second.bundle], undefined, browserObservation)
      assert.ok(remaining.every(slot => slot.bundleId === 'unknown-beta'))
      assert.deepEqual(replacement.module.events, ['started', 'disposed'])
    })
    await observed('error', { requested: 1 }, async (assert: Assertions) => {
      await assert.rejects(syncUiBundles([incompatible.bundle], undefined, browserObservation), /UI API is not supported/)
      assert.deepEqual(currentUiSlots(), [], 'removed siblings are withdrawn even when a candidate fails')
      assert.deepEqual(second.module.events, ['started', 'disposed'])
    })
    await observed('ok', { requested: 0, active: 0, slots: 0 }, async (assert: Assertions) => {
      assert.deepEqual(await syncUiBundles([], undefined, browserObservation), [])
      assert.deepEqual(second.module.events, ['started', 'disposed'])
    })
  } finally {
    await syncUiBundles([], undefined, browserObservation)
    await telemetry.shutdown()
    releaseBrowserHook()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('UI bundle synchronization uses its supplied browser observation capability', { category: 'trace-contract', reason: 'The generic loader must use host-supplied observation without initializing a second browser SDK.' }, async () => {
  let calls = 0
  const observation = { tracedFetch, tracedJson,
    observeBrowserOperation: (async (_name, _attributes, body) => { calls++; return body({ event() {} }) }) as typeof observeBrowserOperation,
  }
  const synchronize = syncUiBundles as (bundles: UiBundle[], defer: undefined, capability: typeof observation) => Promise<unknown>
  checkpoint.deepEqual(await synchronize([], undefined, observation), [])
  checkpoint.equal(calls, 1)
})
caseTest('UI API 5 requires complete manifest registration and preserves active declaration snapshots', { category: 'unit', reason: 'The generic UI loader consumes controlled module declarations; no business service is simulated.' }, async () => {
  const observation = { observeBrowserOperation: (async (_name, _attributes, body) => body({ event() {} })) as typeof observeBrowserOperation }
  const page: SlotContribution = { id: 'page', slot: 'page', title: 'Declared page', groupId: 'shared' }
  const bundle = (version: string, declarations: SlotContribution[], registered: SlotContribution[] = declarations): UiBundle => ({
    id: 'declaration-owner', version, uiApi: '5', contributions: declarations,
    module: `data:text/javascript,${encodeURIComponent(`export const version=${JSON.stringify(version)};export const uiApi='5';export function mount(){};export default function(ctx,config){for(const item of ${JSON.stringify(registered)})config.register(item)}`)}`,
  })
  const first = bundle('1', [page])
  try {
    await checkpoint.rejects(syncUiBundles([{ ...first, contributions: undefined }], undefined, observation), /requires manifest contributions/)
    checkpoint.deepEqual(currentUiSlots(), [])
    await syncUiBundles([first], undefined, observation)
    checkpoint.deepEqual(currentUiBundles(), [first], 'subsequent synchronizations must retain the active manifest and API')
    const exposed = currentUiBundles()
    exposed[0].contributions![0].groupId = 'team'
    first.contributions![0].groupId = 'personal'
    checkpoint.equal(currentUiBundles()[0].contributions![0].groupId, 'shared', 'neither caller input nor returned snapshots may mutate active declarations')
    first.contributions![0].groupId = 'shared'
    for (const malformed of [null, {}, [null]]) {
      await checkpoint.rejects(syncUiBundles([{ ...first, id: 'invalid-declarations', contributions: malformed as unknown as SlotContribution[] }, first], undefined, observation), /manifest contributions|identity and title/)
      checkpoint.equal(currentUiSlots().filter(slot => slot.bundleId === first.id).length, 1, 'one malformed manifest must not prevent healthy synchronization')
    }
    await syncUiBundles(currentUiBundles(), undefined, observation)
    await checkpoint.rejects(syncUiBundles([{ ...first, contributions: [{ ...page, groupId: 'team' }] }], undefined, observation), /changed without a new module/)
    await checkpoint.rejects(syncUiBundles([bundle('2', [page, { ...page, id: 'extra' }], [page])], undefined, observation), /did not register every manifest contribution/)
    checkpoint.equal(currentUiBundles()[0].version, '1')
    checkpoint.equal(currentUiSlots()[0].groupId, 'shared')
    const second = bundle('3', [{ ...page, groupId: 'personal', title: 'Renamed page' }])
    await syncUiBundles([second], () => true, observation)
    checkpoint.deepEqual(currentUiBundles(), [first])
    await syncUiBundles([second], undefined, observation)
    checkpoint.deepEqual(currentUiBundles(), [second])
    checkpoint.equal(currentUiSlots()[0].groupId, 'personal')
  } finally { await syncUiBundles([], undefined, observation) }
})
import { currentUiSlots, currentUiBundles } from '../../../client/ui/src/extension-runtime.js'
import { setBrowserTelemetryTestHook } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'

caseTest('UI bundle imports overlap while commit order remains deterministic', { category: 'unit', reason: 'Protects startup parallelism without changing slot order or per-bundle commit semantics.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-ui-import-parallel-'))
  const starts: Array<{ id: string; at: number }> = []
  ;(globalThis as { __uiImportStarts?: typeof starts }).__uiImportStarts = starts
  const artifact = async (id: string): Promise<UiBundle> => {
    const file = join(root, `${id}.mjs`)
    await writeFile(file, `globalThis.__uiImportStarts.push({ id: ${JSON.stringify(id)}, at: performance.now() }); await new Promise(resolve => setTimeout(resolve, 200)); export const version = '1.0.0'; export const uiApi = '4'; export default function(ctx, config) { config.register({ id: 'page-${id}', slot: 'page', title: ${JSON.stringify(id)} }) } export function mount() {}`)
    return { id, version: '1.0.0', module: pathToFileURL(file).href }
  }
  try {
    const bundles = await Promise.all([artifact('parallel-a'), artifact('parallel-b')])
    const slots = await syncUiBundles(bundles, undefined, browserObservation)
    checkpoint.ok(starts.length === 2 && Math.max(...starts.map(item => item.at)) - Math.min(...starts.map(item => item.at)) < 60, `module imports overlap: ${JSON.stringify(starts)}`)
    checkpoint.deepEqual(slots.filter(slot => slot.slot === 'page').map(slot => slot.bundleId), ['parallel-a', 'parallel-b'], 'commit order follows the requested bundle order')
  } finally {
    await syncUiBundles([], undefined, browserObservation)
    delete (globalThis as { __uiImportStarts?: typeof starts }).__uiImportStarts
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('parallel bundle preload isolates a rejected module from a healthy sibling', { category: 'unit', reason: 'A rejected dynamic import must remain assigned to its bundle and not suppress a healthy sibling commit.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-ui-import-reject-'))
  const goodFile = join(root, 'good.mjs'), badFile = join(root, 'bad.mjs')
  await writeFile(goodFile, `export const version = '1.0.0'; export const uiApi = '4'; export default function(ctx, config) { config.register({ id: 'page-good', slot: 'page', title: 'good' }) } export function mount() {}`)
  await writeFile(badFile, `throw new Error('parallel import failed')`)
  const bundles: UiBundle[] = [
    { id: 'parallel-bad', version: '1.0.0', module: pathToFileURL(badFile).href },
    { id: 'parallel-good', version: '1.0.0', module: pathToFileURL(goodFile).href },
  ]
  try {
    await checkpoint.rejects(syncUiBundles(bundles, undefined, browserObservation), /parallel import failed/)
    checkpoint.ok(currentUiSlots().some(slot => slot.bundleId === 'parallel-good'), 'healthy sibling remains committed')
    checkpoint.ok(!currentUiSlots().some(slot => slot.bundleId === 'parallel-bad'), 'rejected bundle has no active slot')
  } finally {
    await syncUiBundles([], undefined, browserObservation)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('UI bundles support async disposer arrays, surface disposer errors, and reject ctx.observe access', {
  category: 'unit',
  reason: 'Verifies Teams-native UiPluginContext handles async contribution registration, surfaces cleanup throws instead of swallowing into Cordis logger, and blocks Node-only observe.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-ui-native-context-'))
  const observation = { observeBrowserOperation: (async (_name, _attributes, body) => body({ event() {} })) as typeof observeBrowserOperation }
  const asyncFile = join(root, 'async-ui.mjs')
  const throwingFile = join(root, 'throwing-ui.mjs')
  const observeFile = join(root, 'observe-ui.mjs')
  await writeFile(asyncFile, `
    export const version = '1.0.0'
    export const uiApi = '4'
    export function mount() {}
    export default async function(ctx, config) {
      await Promise.resolve()
      return [config.register({ id: 'async-page', slot: 'page', title: 'Async Page' })]
    }
  `)
  await writeFile(throwingFile, `
    export const version = '1.0.0'
    export const uiApi = '4'
    export function mount() {}
    export default function(ctx, config) {
      ctx.effect(() => () => { throw new Error('ui disposer boom') })
      return [config.register({ id: 'throw-page', slot: 'page', title: 'Throw Page' })]
    }
  `)
  await writeFile(observeFile, `
    export const version = '1.0.0'
    export const uiApi = '4'
    export function mount() {}
    export default function(ctx, config) {
      void ctx.observe
      return [config.register({ id: 'obs-page', slot: 'page', title: 'Observe Page' })]
    }
  `)
  try {
    const slots = await syncUiBundles([{ id: 'async-ui', version: '1.0.0', module: pathToFileURL(asyncFile).href }], undefined, observation)
    checkpoint.equal(slots.some(slot => slot.id === 'async-page'), true)

    const notified: string[] = []
    const unsubscribe = subscribeUiFailures(message => notified.push(message))
    try {
      await syncUiBundles([{ id: 'throwing-ui', version: '1.0.0', module: pathToFileURL(throwingFile).href }], undefined, observation)
      await checkpoint.rejects(syncUiBundles([], undefined, observation), /ui disposer boom/)
      checkpoint.match(uiBundleFailures().get('throwing-ui') ?? '', /ui disposer boom/)
      checkpoint.ok(notified.some(msg => msg.includes('throwing-ui') && msg.includes('ui disposer boom')))
      await syncUiBundles([], undefined, observation)
      checkpoint.equal(uiBundleFailures().has('throwing-ui'), false)
    } finally {
      unsubscribe()
    }

    const rollbackFailFile = join(root, 'rollback-fail-ui.mjs')
    await writeFile(rollbackFailFile, `
      export const version = '1.0.0'
      export const uiApi = '4'
      export function mount() {}
      export default function(ctx) {
        ctx.effect(() => () => { throw new Error('rollback-disposer-boom') })
        throw new Error('startup-boom')
      }
    `)
    await checkpoint.rejects(
      syncUiBundles([{ id: 'rollback-fail-ui', version: '1.0.0', module: pathToFileURL(rollbackFailFile).href }], undefined, observation),
      (error: Error) => error.message.includes('startup-boom') && error.message.includes('rollback-disposer-boom'),
    )

    await checkpoint.rejects(
      syncUiBundles([{ id: 'observe-ui', version: '1.0.0', module: pathToFileURL(observeFile).href }], undefined, observation),
      /observe service is not available/,
    )
  } finally {
    await syncUiBundles([], undefined, observation).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('syncUiBundles bounds concurrent imports and schedules startup-declared bundles first without hardcoded IDs', {
  category: 'unit',
  reason: 'Controlled dynamic module fixtures verify bounded import concurrency and contract-driven startup prioritization while preserving non-startup commit order.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-ui-import-limit-'))
  const state = {
    inFlight: 0,
    maxInFlight: 0,
    starts: [] as string[],
    releases: [] as Array<() => void>,
    waiters: [] as Array<() => void>,
  }
  const notify = () => {
    const callbacks = state.waiters.splice(0)
    for (const fn of callbacks) fn()
  }
  const waitForStarts = async (count: number) => {
    while (state.starts.length < count) {
      await new Promise<void>(resolve => state.waiters.push(resolve))
    }
  }
  ;(globalThis as { __uiImportLimit?: unknown }).__uiImportLimit = {
    enter(id: string) {
      state.inFlight++
      if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight
      state.starts.push(id)
      let release!: () => void
      const gate = new Promise<void>(resolve => {
        release = () => {
          state.inFlight--
          resolve()
        }
      })
      state.releases.push(release)
      notify()
      return gate
    },
  }
  const makeBundle = async (id: string, slot: 'page' | 'startup'): Promise<UiBundle> => {
    const file = join(root, `${id}.mjs`)
    const contribution: SlotContribution = { id: `${id}-slot`, slot, title: id }
    await writeFile(file, `
      await globalThis.__uiImportLimit.enter(${JSON.stringify(id)});
      export const version = '1.0.0';
      export const uiApi = '5';
      export function mount() {}
      export default function(_ctx, config) { config.register(${JSON.stringify(contribution)}); }
    `)
    return {
      id,
      version: '1.0.0',
      uiApi: '5',
      contributions: [contribution],
      module: pathToFileURL(file).href,
    }
  }
  try {
    const pageIds = Array.from({ length: 8 }, (_, index) => `z-page-${index + 1}`)
    const pageBundles = await Promise.all(pageIds.map(id => makeBundle(id, 'page')))
    const startupBundle = await makeBundle('synthetic-startup-gate', 'startup')
    const requested = [...pageBundles.slice(0, 6), startupBundle, ...pageBundles.slice(6)]
    const syncPromise = syncUiBundles(requested, undefined, browserObservation)
    await waitForStarts(3)
    checkpoint.equal(state.starts[0], 'synthetic-startup-gate')
    checkpoint.equal(state.inFlight, 3)
    checkpoint.equal(state.maxInFlight, 3)
    while (state.releases.length > 0 || state.starts.length < requested.length) {
      const release = state.releases.shift()
      if (release) release()
      else await new Promise<void>(resolve => state.waiters.push(resolve))
    }
    const slots = await syncPromise
    checkpoint.equal(state.maxInFlight, 3)
    checkpoint.deepEqual(
      slots.filter(slot => slot.slot === 'page').map(slot => slot.bundleId),
      pageIds,
    )
    checkpoint.deepEqual(
      slots.filter(slot => slot.slot === 'startup').map(slot => slot.bundleId),
      ['synthetic-startup-gate'],
    )
  } finally {
    while (state.releases.length > 0) state.releases.shift()!()
    await syncUiBundles([], undefined, browserObservation).catch(() => undefined)
    delete (globalThis as { __uiImportLimit?: unknown }).__uiImportLimit
    await rm(root, { recursive: true, force: true })
  }
})
