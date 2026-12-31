// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CustomExtensionManager } from '../../../client/plugins/src/custom-extension-management.js'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { SlotContribution } from '../../../client/ui/src/contracts/slot-contribution.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import type { BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { CustomExtensionHost } from '../../../client/core/src/extensions/host.js'
import { currentUiSlots, syncUiBundles } from '../../../client/ui/src/extension-runtime.js'

import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { setBrowserTelemetryTestHook } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'

flowTest('headless, partial and full UI plugins share persistent lifecycle, management and versioned Trace', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-plugin-shapes-'))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'shape-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const releaseBrowserHook = setBrowserTelemetryTestHook(record => records.push(record))
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
  const extensions = new CustomExtensionHost(host, { components: () => host.components() }, runtime => new CustomExtensionManager(runtime, { reportInvalid: error => { throw error } }))
  const prepare = async (version: string, slots?: SlotContribution['slot'][], fail = false, uiApi: '2' | '3' | '4' = '2', uiVersion = version) => {
    const directory = join(root, version)
    await mkdir(directory)
    const contributions = slots?.map(slot => ({ id: `owner-${slot}`, slot, title: `Owner ${slot}`, ...(slot === 'card' ? { target: 'home.activity' } : {}) }))
    const manifest: BundleManifest = { id: 'owner-shapes', version, hostApi: '2', activation: 'eager', publisher: 'Ordinary Owner', business: 'business.mjs', contract: 'contract.mjs',
      ...(slots ? { ui: 'ui.mjs', uiApi, contributions } : {}) }
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(directory, 'contract.mjs'), 'export const contract = 1')
    await writeFile(join(directory, 'business.mjs'), `
      import { appendFile } from 'node:fs/promises';
      export const version = ${JSON.stringify(version)};
      export default function(ctx) {
        const timer = setInterval(() => {}, 1000);
        ctx.effect(() => async () => { clearInterval(timer); await appendFile(${JSON.stringify(join(root, 'disposed'))}, version + '\\n'); });
        ctx.provide('owner-shapes', { version, health() { ${fail ? "throw new Error('candidate unhealthy')" : ''} },
          async call(input) { return ctx.observe.run('owner.work', { componentId: 'owner-shapes', version }, async operation => { operation.result({ outcome: 'completed' }); return { version, input, uiLoaded: Boolean(globalThis.__shapeUiLoaded) }; }); }
        });
      }
    `)
    if (slots) await writeFile(join(directory, 'ui.mjs'), `
      globalThis.__shapeUiLoaded = true;
      export const version = ${JSON.stringify(uiVersion)}; export const uiApi = ${JSON.stringify(uiApi)}; export function mount() {}
      export default function(ctx, config) { for (const slot of ${JSON.stringify(contributions)}) { const unregister = config.register(slot); ctx.effect(() => unregister); } }
    `)
    return { manifest, directory }
  }
  const ui = () => syncUiBundles(host.contributions().map(bundle => ({ ...bundle, module: pathToFileURL(host.uiFile(bundle.id)!).href })), undefined, browserObservation)
  try {
    await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored', attributes: { installed: 0, active: 0 } }, async (assert: Assertions) => { await host.restore(); assert.equal(host.installed().length, 0) })
    let previousVersion: string | undefined
    for (const [version, slots] of [['1.0.0', undefined], ['2.0.0', ['settings']], ['3.0.0', ['page', 'settings', 'card']], ['3.1.0', ['page', 'settings', 'card']], ['4.0.0', undefined]] as const) {
      const candidate = await prepare(version, slots && [...slots], false, version === '3.1.0' ? '4' : version === '3.0.0' ? '3' : '2')
      await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'owner-shapes', terminal: 'ok', attributes: { version } }, async (assert: Assertions) => {
        await host.apply(candidate.manifest, candidate.directory)
        const managed = extensions.get('owner-shapes')
        assert.equal(managed.version, version)
        assert.equal(managed.health, 'healthy')
        assert.equal(managed.enabled, true)
        assert.equal(managed.publisher, 'Ordinary Owner')
        assert.deepEqual(managed.contributions.pages?.map(page => page.id), slots?.includes('page' as never) ? ['owner-page'] : [])
        assert.equal(host.uiFile('owner-shapes') !== undefined, slots !== undefined)
        if (previousVersion) assert.ok((await readFile(join(root, 'disposed'), 'utf8')).trim().split('\n').includes(previousVersion), `${previousVersion} released its resources`)
      })
      const synced = bindObservedOperation(flow, () => records, { name: 'ui.bundles.sync', componentId: 'web-ui', terminal: 'ok', checkpoints: {
        slots: { event: 'ui.bundles.synced', attributes: { requested: slots ? 1 : 0, active: slots ? 1 : 0, slots: slots?.length ?? 0 } },
      } })
      await synced.checkpoint('slots', (assert: Assertions) => synced.run(async () => {
        assert.deepEqual((await ui()).map(slot => slot.slot), slots ?? [])
        if (version === '4.0.0') assert.deepEqual(currentUiSlots(), [], 'removing the UI unloads all old contributions')
        await waitForTraceOperation(synced.records, { name: 'ui.bundles.sync', componentId: 'web-ui', status: 'ok' })
      }))
      await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'owner-shapes', terminal: 'ok', attributes: { version } }, async (assert: Assertions) => {
        assert.deepEqual(await host.call('owner-shapes', { work: 1 }), { version, input: { work: 1 }, uiLoaded: false })
      })
      previousVersion = version
    }
    const failed = await prepare('5.0.0', ['page'], true)
    await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'owner-shapes', terminal: 'error', attributes: { version: '5.0.0' } }, async (assert: Assertions) => {
      await assert.rejects(host.apply(failed.manifest, failed.directory), /candidate unhealthy/)
      assert.equal(extensions.get('owner-shapes').version, '4.0.0')
    })
    const mismatchedUi = await prepare('5.1.0', ['page'], false, '2', '9.9.9')
    await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'owner-shapes', terminal: 'error', attributes: { version: '5.1.0' } }, async (assert: Assertions) => {
      await assert.rejects(host.apply(mismatchedUi.manifest, mismatchedUi.directory), /UI module version must match/)
      assert.equal(extensions.get('owner-shapes').version, '4.0.0')
    })
    await observedOperation(flow, () => records, { name: 'plugin.disable', componentId: 'owner-shapes', terminal: 'ok', event: 'plugin.disabled', attributes: { version: '4.0.0', existed: true } }, async (assert: Assertions) => {
      await extensions.disable('owner-shapes')
      assert.equal(extensions.get('owner-shapes').enabled, false)
      assert.equal(extensions.get('owner-shapes').health, 'offline')
      assert.ok((await readFile(join(root, 'disposed'), 'utf8')).trim().split('\n').includes('4.0.0'))
    })
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'owner-shapes', terminal: 'error' }, async (assert: Assertions) => { await assert.rejects(host.call('owner-shapes', {}), /not loaded/) })
    await observedOperation(flow, () => records, { name: 'plugin.enable', componentId: 'owner-shapes', terminal: 'ok', attributes: { version: '4.0.0' } }, async (assert: Assertions) => { await extensions.enable('owner-shapes'); assert.equal(extensions.get('owner-shapes').health, 'healthy') })
    await observedOperation(flow, () => records, { name: 'plugins.close', componentId: 'teams-core', terminal: 'ok', event: 'plugins.shutdown.disposed', attributes: { remaining: 0 } }, async (assert: Assertions) => { await host.close(); assert.equal(host.loaded.size, 0) })
    const restored = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
    try {
      await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored', attributes: { installed: 1, active: 1, disabled: 0, rollback: 1 } }, async (assert: Assertions) => { await restored.restore(); assert.equal(restored.components()[0].version, '4.0.0') })
      await observedOperation(flow, () => records, { name: 'plugin.rollback', componentId: 'owner-shapes', terminal: 'ok' }, async (assert: Assertions) => {
        assert.equal((await restored.rollback('owner-shapes')).version, '3.1.0')
        assert.equal(restored.contributions()[0].contributions.length, 3)
      })
      await observedOperation(flow, () => records, { name: 'plugin.rollback', componentId: 'missing-plugin', terminal: 'error' }, async (assert: Assertions) => {
        await assert.rejects(restored.rollback('missing-plugin'), /previous bundle version is not available/)
        assert.equal(restored.contributions()[0].contributions.length, 3)
      })
      await observedOperation(flow, () => records, { name: 'plugins.close', componentId: 'teams-core', terminal: 'ok', event: 'plugins.shutdown.disposed', attributes: { remaining: 0 } }, async (assert: Assertions) => {
        await restored.close()
        const disposed = (await readFile(join(root, 'disposed'), 'utf8')).trim().split('\n')
        for (const version of ['1.0.0', '2.0.0', '3.0.0', '3.1.0', '4.0.0']) assert.ok(disposed.includes(version), `${version} released its resources`)
      })
    } finally { await restored.close() }
  } finally {
    await syncUiBundles([], undefined, browserObservation)
    await host.close()
    await telemetry.shutdown()
    releaseBrowserHook()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('invalid UI declarations fail before starting a plugin', { category: 'business' }, async flow => {
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'shape-validation', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation)
  const base: BundleManifest = { id: 'owner-invalid-ui', version: '1.0.0', hostApi: '2', business: 'business.js', contract: 'contract.js' }
  try {
    for (const candidate of [
      { ...base, contributions: [{ id: 'page', slot: 'page', title: 'Page' }] },
      { ...base, uiApi: '2' }, { ...base, ui: 'ui.js' }, { ...base, ui: '../ui.js', uiApi: '2' },
      { ...base, ui: 'ui.js', uiApi: '5' }, { ...base, uiApi: '3' },
      { ...base, contributions: {} }, { ...base, ui: 'ui.js', uiApi: '2', contributions: [null] },
      { ...base, ui: 'ui.js', uiApi: '2', contributions: [1, 2].map(() => ({ id: 'same', slot: 'page', title: 'Page' })) },
    ]) await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: base.id, terminal: 'error', attributes: { version: base.version } }, async (assert: Assertions) => {
      await assert.rejects(host.apply(candidate as BundleManifest, '/unused-artifact'), /UI|contributions|entry/)
      assert.equal(host.loaded.size, 0)
    })
  } finally { await host.close(); await telemetry.shutdown() }
})

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { uiStateRuntime } from '../../../client/ui/src/ui-state-runtime.js'
caseTest('API 8 state manifests survive Core projection and reject undeclared publishing namespaces', { category: 'unit', reason: 'Runs real plugin admission, Core bundle projection and browser fiber registration against an isolated artifact; no business data or installed client is changed.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-ui-state-manifest-')), context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'ui-state-manifest', emit() {} }); telemetry.provide(context)
  const hosts = ['client-core', 'client-ui', 'client-installer'].map(componentId => ({ componentId, version: '1.0.0', hostApi: 'component-v1', supportedUiApis: ['8'] }))
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => hosts)
  const ref = { id: 'state-owner.identity', version: 1 }
  const extensions = { provides: [ref], consumes: [] }
  const manifest: BundleManifest = { id: 'state-owner', version: '1.0.0', hostApi: '2', business: 'business.mjs', contract: 'contract.mjs', ui: 'ui.mjs', uiApi: '8', contributions: [], uiExtensions: extensions }
  try {
    const directory = join(root, 'source'); await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(directory, 'business.mjs'), `export const version='1.0.0';export default function(ctx){ctx.provide('state-owner',{version,health(){},async call(input){return input}})}`)
    await writeFile(join(directory, 'contract.mjs'), 'export const contract=1')
    await writeFile(join(directory, 'ui.mjs'), `export const version='1.0.0',uiApi='8',uiExtensions=${JSON.stringify(extensions)};export default function(ctx,config){config.provide(${JSON.stringify(ref)}).publish({ready:true})}`)
    await host.restore()
    await host.apply(manifest, directory)
    const projected = host.contributions()
    checkpoint.deepEqual(projected[0].uiExtensions, extensions)
    projected[0].uiExtensions!.provides[0].version = 9
    checkpoint.equal(host.contributions()[0].uiExtensions!.provides[0].version, 1, 'browser projection does not mutate the host manifest')
    await syncUiBundles(host.contributions().map(bundle => ({ ...bundle, module: pathToFileURL(host.uiFile(bundle.id)!).href })), undefined, browserObservation)
    checkpoint.deepEqual(uiStateRuntime.read(ref), { status: 'ready', revision: uiStateRuntime.read(ref).revision, value: { ready: true } })
    await checkpoint.rejects(host.apply({ ...manifest, uiExtensions: undefined }, '/unused-artifact'), /requires uiExtensions/)
    await checkpoint.rejects(host.apply({ ...manifest, uiExtensions: { provides: [{ id: 'other.identity', version: 1 }], consumes: [] } }, '/unused-artifact'), /namespace/)
    checkpoint.deepEqual(await host.call('state-owner', { probe: true }), { probe: true })
  } finally { await syncUiBundles([], undefined, browserObservation); await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
