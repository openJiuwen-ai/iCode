// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { holdTimeout } from '../../../../engineering/testing/async.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { observedOperation, bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { promises as fsPromises } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { packSampleBundle } from '../../../../engineering/tests/fixtures/tool-management/client-pack.js'
import { type BundleArtifact } from '../../../../engineering/tests/fixtures/tool-management/server-pack.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

async function waitForFile(file: string) {
  for (let index = 0; index < 200; index++) {
    try { await readFile(file); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${file}`)
}

const lines = async (file: string): Promise<string[]> => readFile(file, 'utf8').then(value => value.trim().split('\n').filter(Boolean), error => {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
  throw error
})

async function withInventoryCommitFailure<T>(inventoryFile: string, work: () => Promise<T>): Promise<T> {
  const originalRename = fsPromises.rename
  fsPromises.rename = (async (oldPath, newPath) => {
    if (String(newPath) === inventoryFile) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, rename -> '${inventoryFile}'`), { code: 'EISDIR' })
    }
    return originalRename(oldPath, newPath)
  }) as typeof fsPromises.rename
  syncBuiltinESMExports()
  try {
    return await work()
  } finally {
    fsPromises.rename = originalRename
    syncBuiltinESMExports()
  }
}

flowTest('Core lifecycle timeout preserves old calls and cleanup failure preserves the committed candidate', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lifecycle-'))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'lifecycle-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation, 30)
  const artifact = async (version: string) => {
    const packedPath = join(root, `${version}.json`)
    await packSampleBundle(version, packedPath)
    const packed = JSON.parse(await readFile(packedPath, 'utf8')) as BundleArtifact
    const directory = join(root, version)
    await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([name, content]) => writeFile(join(directory, name), content)))
    return { manifest: packed.manifest, directory }
  }
  const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => records, { name, componentId: 'sample-tool-management', terminal }, body)
  let finish!: () => void
  let call: Promise<void> | undefined
  let disposeRetired: (() => Promise<void>) | undefined
  try {
    const v1 = await artifact('1.0.0')
    const v2 = await artifact('2.0.0')
    await observe('plugin.apply', 'ok', async (assert: Assertions) => { assert.equal((await host.apply(v1.manifest, v1.directory)).version, '1.0.0') })
    const old = host.loaded.get(v1.manifest.id)!
    const originalCall = old.service.call.bind(old.service)
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { finish = resolve })
    old.service.call = async () => { entered(); await held; return 'old-completed' }
    call = observe('plugin.call', 'ok', async (assert: Assertions) => { assert.equal(await host.call(v1.manifest.id, {}), 'old-completed') })
    await started
    await observe('plugin.apply', 'error', async (assert: Assertions) => {
      await assert.rejects(host.apply(v2.manifest, v2.directory), /drain timed out/)
      assert.equal(host.loaded.get(v1.manifest.id), old)
      assert.equal(old.drained.length, 0, 'timed-out waiters must not accumulate')
    })
    finish()
    await call
    old.service.call = originalCall
    await observe('plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal((await host.call(v1.manifest.id, { tool: 'check' }) as { version: string }).version, '1.0.0')
    })
    const oldFiber = old.fiber
    disposeRetired = () => oldFiber.dispose()
    old.fiber = new Proxy(old.fiber, { get(target, key) {
      if (key === 'dispose') return () => new Promise<void>(() => {})
      return Reflect.get(target, key)
    } })
    const cleanup = bindObservedOperation(flow, () => records, { name: 'plugin.apply', componentId: v1.manifest.id, terminal: 'error', checkpoints: {
      failed: { event: 'plugin.cleanup.failed', attributes: { version: '1.0.0' } },
    } })
    await cleanup.checkpoint('failed', (assert: Assertions) => cleanup.run(async () => {
      await assert.rejects(host.apply(v2.manifest, v2.directory), /dispose timed out after 30ms/)
      assert.equal(host.loaded.get(v1.manifest.id)?.manifest.version, '2.0.0', 'cleanup rejection must retain the committed candidate')
      await telemetry.flush()
      assert.ok(cleanup.records().some(record => record.name === 'plugin.cleanup.failed' && record.status === 'error' && record.error?.message.includes('dispose timed out after 30ms')))
    }))
    await observe('plugin.call', 'ok', async (assert: Assertions) => {
      assert.equal((await host.call(v1.manifest.id, { tool: 'check' }) as { version: string }).version, '2.0.0')
    })
    await disposeRetired(); disposeRetired = undefined
    const replacement = bindObservedOperation(flow, () => records, { name: 'plugin.apply', componentId: v1.manifest.id, terminal: 'ok', checkpoints: {
      applied: { event: 'operation.completed', attributes: { name: 'plugin.apply', version: '1.0.0' } },
    } })
    const disable = bindObservedOperation(flow, () => records, { name: 'plugin.disable', componentId: v1.manifest.id, terminal: 'ok', checkpoints: {
      disabled: { event: 'plugin.disabled', attributes: { version: '1.0.0', existed: true } },
    } })
    const [applied] = await Promise.all([replacement.run(() => host.apply(v1.manifest, v1.directory)), disable.run(() => host.disable(v1.manifest.id))])
    await replacement.checkpoint('applied', (assert: Assertions) => { assert.equal(applied.version, '1.0.0') })
    await disable.checkpoint('disabled', (assert: Assertions) => { assert.equal(host.components().length, 0, 'concurrent disable must run after the preceding replacement') })
  } finally {
    finish?.()
    try {
      try { await call } finally {
        try { await host.close() } finally { await disposeRetired?.() }
      }
    } finally {
      try { await context.fiber.dispose() } finally {
        try { await telemetry.shutdown() } finally { await rm(root, { recursive: true, force: true }) }
      }
    }
  }
})

flowTest('Core shutdown waits for an initializing bundle and rejects new work', { category: 'business',  timeout: 5_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-shutdown-'))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'shutdown-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation, 100)
  const entered = join(root, 'entered')
  const released = join(root, 'released')
  const disposed = join(root, 'disposed')
  let applying: Promise<unknown> | undefined
  let closing: Promise<void> | undefined
  try {
    const artifact = await packSampleBundle('1.0.0', join(root, 'artifact.json'))
    artifact.manifest.activation = 'eager'
    await writeFile(join(root, 'manifest.json'), JSON.stringify(artifact.manifest))
    await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(root, name), content)))
    await writeFile(join(root, artifact.manifest.business), `
      export const version = '1.0.0';
      import { existsSync, writeFileSync } from 'node:fs';
      export default async function(ctx) {
        writeFileSync(${JSON.stringify(entered)}, '1');
        while (!existsSync(${JSON.stringify(released)})) await new Promise(resolve => setTimeout(resolve, 5));
        ctx.effect(() => () => writeFileSync(${JSON.stringify(disposed)}, '1'));
        ctx.provide('sample-tool-management', { version, health: () => true, call: async () => 'ok' });
      }
    `)
    const apply = bindObservedOperation(flow, () => records, { name: 'plugin.apply', componentId: artifact.manifest.id, terminal: 'ok', checkpoints: {
      applied: { event: 'operation.completed', attributes: { name: 'plugin.apply', version: '1.0.0' } },
    } })
    const close = bindObservedOperation(flow, () => records, { name: 'plugins.close', componentId: 'teams-core', terminal: 'ok', checkpoints: {
      waiting: { event: 'plugins.shutdown.waiting', attributes: { pendingChanges: 1, restoring: false } },
      disposed: { event: 'plugins.shutdown.disposed', attributes: { remaining: 0 } },
    } })
    applying = apply.run(() => host.apply(artifact.manifest, root))
    await waitForFile(entered)
    closing = close.run(() => host.close())
    await close.checkpoint('waiting', (assert: Assertions) => {
      assert.equal(host.close(), closing, 'repeated shutdown shares the same operation')
    })
    for (const [name, run] of [
      ['plugin.apply', () => host.apply(artifact.manifest, root)],
      ['plugin.disable', () => host.disable(artifact.manifest.id)],
      ['plugin.call', () => host.call(artifact.manifest.id, {})],
    ] as const) {
      await observedOperation(flow, () => records, { name, componentId: artifact.manifest.id, terminal: 'error' }, async (assert: Assertions) => {
        await assert.rejects(run(), /host is closing/)
      })
    }
    await writeFile(released, '1')
    await apply.checkpoint('applied', async (assert: Assertions) => {
      assert.equal((await applying as { version: string }).version, '1.0.0')
    })
    await close.checkpoint('disposed', async (assert: Assertions) => {
      await closing
      await waitForFile(disposed)
      assert.equal(host.loaded.size, 0)
    })
  } finally {
    await writeFile(released, '1')
    await Promise.allSettled([applying, closing])
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Core releases the plugin lifecycle queue when initialization never completes', { category: 'business',  timeout: 5_000 }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-init-timeout-'))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'init-timeout-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation, 30)
  const entered = join(root, 'entered')
  const released = join(root, 'released')
  try {
    const artifact = await packSampleBundle('1.0.0', join(root, 'artifact.json'))
    artifact.manifest.activation = 'eager'
    await writeFile(join(root, 'manifest.json'), JSON.stringify(artifact.manifest))
    await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(root, name), content)))
    await writeFile(join(root, artifact.manifest.business), `
      export const version = '1.0.0';
      import { existsSync, writeFileSync } from 'node:fs';
      export default async ctx => {
        writeFileSync(${JSON.stringify(entered)}, '1');
        while (!existsSync(${JSON.stringify(released)})) await new Promise(resolve => setTimeout(resolve, 5));
        ctx.provide('sample-tool-management', { version, health: () => true, call: async () => version });
      };
    `)
    const initializationDeadline = holdTimeout(t, 30)
    await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: artifact.manifest.id, terminal: 'error' }, async (assert: Assertions) => {
      const applying = host.apply(artifact.manifest, root)
      const rejected = assert.rejects(applying, /initialization timed out after 30ms/)
      await initializationDeadline.armed()
      await waitForFile(entered)
      assert.equal(initializationDeadline.pending(), 1, 'initialization must enter before its held deadline expires')
      await initializationDeadline()
      await rejected
      assert.equal(host.loaded.size, 0)
    })
    await writeFile(released, '1')
    const deadlinesBeforeRecovery = initializationDeadline.scheduled()
    await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: artifact.manifest.id, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.apply(artifact.manifest, root)).version, '1.0.0')
      assert.ok(initializationDeadline.scheduled() > deadlinesBeforeRecovery, 'recovery must arm its own initialization deadline')
      assert.equal(initializationDeadline.pending(), 0, 'the real Worker ready message must clear the recovery deadline')
    })
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: artifact.manifest.id, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal(await host.call(artifact.manifest.id, {}), '1.0.0')
    })
  } finally {
    await writeFile(released, '1')
    await host.close()
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Core archives declared bundle files and rejects corruption before replacing an active instance', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bundle-archive-'))
  const source = join(root, 'source')
  await mkdir(source)
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'archive-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'owned'), undefined), createPluginIsolationObservation, 100)
  try {
    const artifact = await packSampleBundle('1.0.0', join(root, 'artifact.json'))
    artifact.manifest.activation = 'eager'
    artifact.manifest.assets = ['helper.js']
    await writeFile(join(source, 'manifest.json'), JSON.stringify(artifact.manifest))
    await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(source, name), content)))
    await writeFile(join(source, 'helper.js'), 'export const value = "original"')
    await writeFile(join(source, 'private.txt'), 'not a plugin asset')
    await writeFile(join(source, artifact.manifest.business), `
      import { value } from './helper.js';
      export const version = '1.0.0';
      export default ctx => ctx.provide('sample-tool-management', { version, health: () => true, call: async () => value });
    `)
    const observe = (name: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
      observedOperation(flow, () => records, { name, componentId: artifact.manifest.id, terminal }, body)
    const archive = bindObservedOperation(flow, () => records, { name: 'plugin.apply', componentId: artifact.manifest.id, terminal: 'ok', checkpoints: {
      archived: { event: 'operation.completed', attributes: { name: 'plugin.apply' } },
    } })
    await archive.run(() => host.apply(artifact.manifest, source))
    const active = host.loaded.get(artifact.manifest.id)!
    await archive.checkpoint('archived', async (assert: Assertions) => {
      assert.notEqual(active.directory, source)
      assert.ok(active.directory.startsWith(join(root, 'owned')))
      await assert.rejects(readFile(join(active.directory, 'private.txt')), { code: 'ENOENT' })
    })
    await observe('plugin.call', 'ok', async (assert: Assertions) => { assert.equal(await host.call(artifact.manifest.id, {}), 'original') })
    await writeFile(join(active.directory, 'helper.js'), 'corrupt')
    await observe('plugin.apply', 'error', async (assert: Assertions) => {
      await assert.rejects(host.apply(artifact.manifest, source), /archived bundle file is corrupt/)
      assert.equal(host.loaded.get(artifact.manifest.id), active)
    })
    await observe('plugin.apply', 'error', async (assert: Assertions) => {
      await assert.rejects(host.apply(artifact.manifest, active.directory), /content does not match its address/)
      assert.equal(host.loaded.get(artifact.manifest.id), active)
    })
    await observe('plugin.call', 'ok', async (assert: Assertions) => { assert.equal(await host.call(artifact.manifest.id, {}), 'original') })
    await writeFile(join(active.directory, 'helper.js'), 'export const value = "original"')
    await rm(source, { recursive: true })
    await observedOperation(flow, () => records, { name: 'plugin.disable', componentId: artifact.manifest.id, terminal: 'ok', event: 'plugin.disabled', attributes: { version: '1.0.0', existed: true } }, async (assert: Assertions) => {
      await host.disable(artifact.manifest.id)
      assert.equal(host.loaded.has(artifact.manifest.id), false)
    })
    await observe('plugin.apply', 'ok', async (assert: Assertions) => {
      await host.apply(artifact.manifest, active.directory)
      assert.equal(host.loaded.get(artifact.manifest.id)!.directory, active.directory)
    })
    await observe('plugin.call', 'ok', async (assert: Assertions) => { assert.equal(await host.call(artifact.manifest.id, {}), 'original') })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Core inventory commits before activation and restores active, disabled and rollback revisions without rewriting the snapshot', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-native-inventory-'))
  const archives = join(root, 'archives')
  const inventoryFile = join(root, 'inventory.json')
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'native-inventory-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const eventsFile = join(root, 'events')
  const failFile = join(root, 'fail')
  const createHost = () => new BundleHost(context, createClientInstallationServices(archives, inventoryFile), createPluginIsolationObservation, 1_000)
  let host = createHost()
  const observe = (name: string, componentId: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => records, { name, componentId, terminal }, body)
  const call = (id: string, version: string) => observe('plugin.call', id, 'ok', async (assert: Assertions) => { assert.equal(await host.call(id, {}), version) })
  const restore = (installed: number, active: number, disabled: number, rollback: number, body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored', attributes: { activate: true, installed, active, disabled, rollback } }, body)
  const source = async (id: string, version: string) => {
    const directory = join(root, `${id}-${version}`)
    await mkdir(directory)
    const artifact = await packSampleBundle(version, join(directory, 'artifact.json'))
    const manifest = { ...artifact.manifest, id, activation: 'eager' as const }
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(directory, name), content)))
    await writeFile(join(directory, manifest.business), `
      export const version = ${JSON.stringify(version)};
      import { appendFileSync, existsSync } from 'node:fs';
      export default ctx => {
        appendFileSync(${JSON.stringify(eventsFile)}, ${JSON.stringify(`start:${id}:${version}\n`)});
        ctx.effect(() => () => appendFileSync(${JSON.stringify(eventsFile)}, ${JSON.stringify(`stop:${id}:${version}\n`)}));
        ctx.provide(${JSON.stringify(id)}, { version, health: () => {
          if (existsSync(${JSON.stringify(failFile)}) && ${JSON.stringify(id)} === 'second') throw new Error('injected health failure');
          return true;
        }, call: async () => version });
      };
    `)
    return { manifest, directory }
  }
  try {
    const v1 = await source('first', '1.0.0')
    const v2 = await source('first', '2.0.0')
    const other = await source('second', '1.0.0')
    await observe('plugin.apply', 'first', 'error', async (assert: Assertions) => { await assert.rejects(host.apply(v1.manifest, v1.directory), /finish restoring/) })
    await restore(0, 0, 0, 0, async (assert: Assertions) => { await host.restore(); assert.equal(host.installed().length, 0) })
    await observe('plugin.apply', 'first', 'ok', async (assert: Assertions) => { assert.equal((await host.apply(v1.manifest, v1.directory)).version, '1.0.0') })
    const active = host.loaded.get('first')!
    const original = await readFile(inventoryFile, 'utf8')
    await withInventoryCommitFailure(inventoryFile, async () => {
      await observe('plugin.apply', 'first', 'error', async (assert: Assertions) => {
        await assert.rejects(host.apply(v2.manifest, v2.directory), { code: 'EISDIR' })
        assert.ok((await lines(eventsFile)).includes('stop:first:2.0.0'), 'uncommitted candidate must be disposed')
        assert.equal(host.loaded.get('first'), active)
        assert.equal(await readFile(inventoryFile, 'utf8'), original)
      })
      await observe('plugin.disable', 'first', 'error', async (assert: Assertions) => {
        await assert.rejects(host.disable('first'), { code: 'EISDIR' })
        assert.equal(host.loaded.get('first'), active)
        assert.equal(await readFile(inventoryFile, 'utf8'), original)
      })
    })
    await call('first', '1.0.0')
    const bind = (id: string, version: string) => bindObservedOperation(flow, () => records, { name: 'plugin.apply', componentId: id, terminal: 'ok', checkpoints: {
      committed: { event: 'operation.completed', attributes: { name: 'plugin.apply', version } },
    } })
    const upgrade = bind('first', '2.0.0')
    const sibling = bind('second', '1.0.0')
    const [upgraded, added] = await Promise.all([upgrade.run(() => host.apply(v2.manifest, v2.directory)), sibling.run(() => host.apply(other.manifest, other.directory))])
    await upgrade.checkpoint('committed', (assert: Assertions) => { assert.equal(upgraded.version, '2.0.0'); assert.equal(host.installed().length, 2, 'independent commits must retain both plugins') })
    await sibling.checkpoint('committed', (assert: Assertions) => { assert.equal(added.version, '1.0.0'); assert.equal(host.installed().length, 2) })
    await writeFile(join(v2.directory, v2.manifest.business), 'export const version = "2.0.0"; export default () => {}')
    await observe('plugin.apply', 'first', 'error', async (assert: Assertions) => { await assert.rejects(host.apply(v2.manifest, v2.directory), /retained bundle version cannot change its contents/) })
    await call('first', '2.0.0')
    await observedOperation(flow, () => records, { name: 'plugin.disable', componentId: 'first', terminal: 'ok', event: 'plugin.disabled', attributes: { version: '2.0.0', existed: true } }, async (assert: Assertions) => {
      await host.disable('first')
      const first = host.installed().find(entry => entry.current.manifest.id === 'first')!
      assert.equal(first.enabled, false)
      assert.equal(first.previous?.manifest.version, '1.0.0')
      first.enabled = true
      assert.equal(host.installed().find(entry => entry.current.manifest.id === 'first')!.enabled, false, 'callers cannot mutate inventory')
    })
    const committed = await readFile(inventoryFile, 'utf8')
    await observe('plugins.close', 'teams-core', 'ok', async (assert: Assertions) => {
      await host.close()
      assert.equal(await readFile(inventoryFile, 'utf8'), committed, 'shutdown must not persist disabled state')
    })
    await Promise.all([v1, v2, other].map(entry => rm(entry.directory, { recursive: true })))
    await writeFile(eventsFile, '')
    host = createHost()
    await restore(2, 1, 1, 1, async (assert: Assertions) => {
      await host.restore()
      assert.deepEqual(await lines(eventsFile), ['start:second:1.0.0'], 'disabled and rollback revisions must not initialize')
      assert.equal(await readFile(inventoryFile, 'utf8'), committed)
    })
    await call('second', '1.0.0')
    await observe('plugin.call', 'first', 'error', async (assert: Assertions) => { await assert.rejects(host.call('first', {}), /not loaded/) })
    const retained = host.installed().find(entry => entry.current.manifest.id === 'first')!
    await observe('plugin.apply', 'first', 'ok', async (assert: Assertions) => {
      await host.apply(retained.current.manifest, join(archives, retained.current.digest))
      assert.equal(host.installed().find(entry => entry.current.manifest.id === 'first')!.previous?.digest, retained.previous!.digest)
    })
    await call('first', '2.0.0')
    const previous = retained.previous!
    await observe('plugin.apply', 'first', 'ok', async (assert: Assertions) => { assert.equal((await host.apply(previous.manifest, join(archives, previous.digest))).version, '1.0.0') })
    await call('first', '1.0.0')
    const latest = await readFile(inventoryFile, 'utf8')
    await observe('plugins.close', 'teams-core', 'ok', async (assert: Assertions) => { await host.close(); assert.equal(host.loaded.size, 0) })
    const rollbackFile = join(archives, retained.current.digest, retained.current.manifest.business)
    const rollbackBytes = await readFile(rollbackFile)
    await writeFile(rollbackFile, 'corrupt rollback bytes')
    await writeFile(eventsFile, '')
    host = createHost()
    await observe('plugins.restore', 'teams-core', 'error', async (assert: Assertions) => {
      await assert.rejects(host.restore(), /content does not match its address/)
      assert.deepEqual(await lines(eventsFile), [], 'corrupt rollback artifacts reject the whole restore before initialization')
      assert.equal(await readFile(inventoryFile, 'utf8'), latest)
    })
    await writeFile(rollbackFile, rollbackBytes)
    await observe('plugins.close', 'teams-core', 'ok', async (assert: Assertions) => { await host.close(); assert.equal(host.loaded.size, 0) })
    const corrupted = JSON.parse(latest)
    corrupted.at(-1).current.digest = '../escape'
    await writeFile(inventoryFile, JSON.stringify(corrupted))
    await writeFile(eventsFile, '')
    host = createHost()
    await observe('plugins.restore', 'teams-core', 'error', async (assert: Assertions) => {
      await assert.rejects(host.restore(), /invalid native bundle revision/)
      assert.deepEqual(await lines(eventsFile), [])
      assert.equal(await readFile(inventoryFile, 'utf8'), JSON.stringify(corrupted))
    })
    await writeFile(inventoryFile, latest)
    await writeFile(failFile, 'second')
    await writeFile(eventsFile, '')
    await restore(2, 1, 0, 1, async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.loaded.size, 1, 'an independent business plugin remains usable')
      const failed = host.components().find(item => item.id === 'second')!
      assert.equal(failed.health, 'critical')
      assert.match(failed.lastError!, /injected health failure/)
      assert.ok((await lines(eventsFile)).includes('start:second:1.0.0'), 'failed candidate was started and its worker was terminated')
      assert.equal(await readFile(inventoryFile, 'utf8'), latest)
    })
    await rm(failFile)
    await observe('plugins.close', 'teams-core', 'ok', async (assert: Assertions) => { await host.close(); assert.equal(host.loaded.size, 0) })
    host = createHost()
    await restore(2, 2, 0, 1, async (assert: Assertions) => { await host.restore(); assert.equal(host.loaded.size, 2) })
    await call('first', '1.0.0')
  } finally {
    await host.close()
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Native handoff rejects incomplete legacy state and retries an interrupted inventory commit without changing the source', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-native-migration-'))
  const legacyFile = join(root, 'bundles.json')
  const inventoryFile = join(root, 'native-inventory.json')
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'migration-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'archives'), inventoryFile), createPluginIsolationObservation, 100)
  try {
    const artifact = await packSampleBundle('1.0.0', join(root, 'artifact.json'))
    artifact.manifest.activation = 'eager'
    const id = artifact.manifest.id
    const directory = join(root, id, '1.0.0')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    await Promise.all(Object.entries(artifact.files).map(([name, contents]) => writeFile(join(directory, name), contents)))
    const revision = { version: '1.0.0', path: directory, manifest: artifact.manifest }
    const valid = { id, current: revision, previous: revision }
    const invalid = [
      null,
      { ...valid, id: '../invalid' },
      { ...valid, current: null },
      { ...valid, current: { ...revision, version: 1 } },
      { ...valid, current: { ...revision, path: join(root, 'outside') } },
      { ...valid, current: { ...revision, manifest: [] } },
      { ...valid, current: { ...revision, manifest: { ...artifact.manifest, version: 'wrong' } } },
      { ...valid, previous: null },
      { ...valid, previous: { ...revision, path: 'relative/path' } },
    ]
    for (const rows of [...invalid.map(row => [row]), [valid, valid], [valid, { id: 'invalid-tail', current: null }]]) {
      const original = JSON.stringify(rows)
      await writeFile(legacyFile, original)
      await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'error', attributes: { activate: true } }, async (assert: Assertions) => {
        await assert.rejects(host.restore(legacyFile), /bundle|manifest/)
        assert.equal(host.loaded.size, 0)
        assert.equal(await readFile(legacyFile, 'utf8'), original)
        await assert.rejects(readFile(inventoryFile), { code: 'ENOENT' })
      })
    }
    const original = JSON.stringify([valid])
    await writeFile(legacyFile, original)
    await withInventoryCommitFailure(inventoryFile, async () => {
      await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'error', attributes: { activate: true } }, async (assert: Assertions) => {
        await assert.rejects(host.restore(legacyFile), { code: 'EISDIR' })
        assert.equal(host.loaded.size, 0)
        assert.equal(await readFile(legacyFile, 'utf8'), original)
        await assert.rejects(readFile(inventoryFile), { code: 'ENOENT' })
      })
    })
    const restore = bindObservedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', checkpoints: {
      migrated: { event: 'plugins.inventory.migrated', attributes: { installed: 1, rollback: 1 } },
      restored: { event: 'plugins.restored', attributes: { activate: true, installed: 1, active: 1, disabled: 0, rollback: 1 } },
    } })
    await restore.run(() => host.restore(legacyFile))
    await restore.checkpoint('migrated', async (assert: Assertions) => { assert.equal(await readFile(legacyFile, 'utf8'), original) })
    await restore.checkpoint('restored', (assert: Assertions) => { assert.equal(host.installed()[0].previous?.manifest.version, '1.0.0') })
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: id, terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      assert.equal((await host.call(id, { tool: 'check' }) as { version: string }).version, '1.0.0')
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Core peer calls share lifecycle gates and cannot escape their request', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-client-peer-'))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'client-peer-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'archives'), join(root, 'inventory.json')), createPluginIsolationObservation, 20)
  let finish!: () => void
  try {
    await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored', attributes: { installed: 0, active: 0 } }, async (assert: Assertions) => { await host.restore(); assert.equal(host.installed().length, 0) })
    for (const id of ['peer-alpha', 'peer-beta']) {
      const packed = await packSampleBundle('1.0.0', join(root, `${id}.json`))
      const directory = join(root, id)
      await mkdir(directory)
      const manifest = { ...packed.manifest, id, hostApi: '4', dependencies: [{ componentId: id === 'peer-alpha' ? 'peer-beta' : 'peer-alpha', range: ">=1.0.0 <2.0.0-0" }] }
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      await Promise.all(Object.entries(packed.files).map(([name, content]) => writeFile(join(directory, name), content.replaceAll('sample-tool-management', id))))
      await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: id, terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => { assert.equal((await host.apply(manifest, directory)).version, '1.0.0') })
    }
    const alpha = host.loaded.get('peer-alpha')!
    const beta = host.loaded.get('peer-beta')!
    let enter!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const held = new Promise<void>(resolve => { finish = resolve })
    alpha.service.call = async (_input, peer) => peer!('peer-beta', {})
    beta.service.call = async () => { enter(); await held; return 'completed' }
    const observe = (name: string, componentId: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
      observedOperation(flow, () => records, { name, componentId, terminal }, body)
    const peer = bindObservedOperation(flow, () => records, { name: 'plugin.dependency.call', componentId: 'peer-alpha', terminal: 'ok', parentOperations: [{ name: 'plugin.call', componentId: 'peer-alpha' }], checkpoints: {
      entered: { event: 'operation.started', attributes: { name: 'plugin.dependency.call', 'dependency.target': 'peer-beta' } },
      completed: { event: 'operation.completed', attributes: { name: 'plugin.dependency.call', 'dependency.target': 'peer-beta' } },
    } })
    const calling = peer.run(() => host.call('peer-alpha', {}))
    await entered
    await peer.checkpoint('entered', (assert: Assertions) => { assert.equal(alpha.active, 1); assert.equal(beta.active, 1) })
    await observe('plugin.disable', 'peer-beta', 'error', async (assert: Assertions) => {
      await assert.rejects(host.disable('peer-beta'), /drain timed out/)
      assert.equal(host.loaded.get('peer-beta'), beta)
    })
    finish()
    await peer.checkpoint('completed', async (assert: Assertions) => {
      assert.equal(await calling, 'completed')
      await waitForTraceOperation(peer.records, { name: 'plugin.call', componentId: 'peer-alpha', status: 'ok' })
      assert.equal(alpha.active, 0)
      assert.equal(beta.active, 0)
    })
    beta.service.call = async (_input, peer) => peer!('peer-alpha', {})
    await observe('plugin.call', 'peer-alpha', 'error', async (assert: Assertions) => { await assert.rejects(host.call('peer-alpha', {}), /call cycle/) })
    let retained: Parameters<typeof alpha.service.call>[1]
    alpha.service.call = async (_input, peer) => { retained = peer; return 'saved' }
    await observe('plugin.call', 'peer-alpha', 'ok', async (assert: Assertions) => { assert.equal(await host.call('peer-alpha', {}), 'saved') })
    await observedOperation(flow, () => records, { name: 'plugin.dependency.call', componentId: 'peer-alpha', terminal: 'error', attributes: { 'dependency.target': 'peer-beta' } }, async (assert: Assertions) => { await assert.rejects(retained!('peer-beta', {}), /context has ended/) })
    alpha.service.call = async (_input, peer) => peer!('../outside', {})
    await observe('plugin.call', 'peer-alpha', 'error', async (assert: Assertions) => { await assert.rejects(host.call('peer-alpha', {}), /invalid plugin target id/) })
    await observedOperation(flow, () => records, { name: 'plugin.disable', componentId: 'peer-beta', terminal: 'ok', event: 'plugin.disabled', attributes: { version: '1.0.0', existed: true } }, async (assert: Assertions) => { await host.disable('peer-beta'); assert.equal(host.loaded.has('peer-beta'), false) })
    alpha.service.call = async (_input, peer) => peer!('peer-beta', {})
    await observe('plugin.call', 'peer-alpha', 'error', async (assert: Assertions) => { await assert.rejects(host.call('peer-alpha', {}), /requires peer-beta@>=1.0.0/) })
  } finally {
    finish?.()
    await host.close()
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('preparing a plugin release preserves running calls and inventory, then explicit activation survives host restart and rejects corrupt bytes', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-plugin-prepared-'))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'plugin-prepared-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const inventory = join(root, 'inventory.json')
  const createHost = () => new BundleHost(context, createClientInstallationServices(join(root, 'archives'), inventory), createPluginIsolationObservation, 100)
  let host = createHost()
  const release = async (version: string) => {
    const artifact = await packSampleBundle(version, join(root, `${version}.json`))
    artifact.manifest.activation = 'eager'
    if (version === '2.0.0') {
      delete artifact.files[artifact.manifest.ui!]
      delete artifact.manifest.ui
      delete artifact.manifest.uiApi
      artifact.manifest.contributions = []
    }
    const bytes = Buffer.from(JSON.stringify(artifact))
    return { bytes, manifest: { componentId: artifact.manifest.id, version, hostApi: artifact.manifest.hostApi,
      sha256: sha256(bytes), publisher: 'plugin-preparation-test', artifact: 'https://artifacts.example.test/' + version } }
  }
  try {
    const restore = () => observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored' }, async (assert: Assertions) => { await host.restore(); assert.equal(host.installed().length, host.loaded.size) })
    const close = () => observedOperation(flow, () => records, { name: 'plugins.close', componentId: 'teams-core', terminal: 'ok', event: 'plugins.shutdown.disposed', attributes: { remaining: 0 } }, async (assert: Assertions) => { await host.close(); assert.equal(host.loaded.size, 0) })
    await restore()
    const first = await release('1.0.0'), next = await release('2.0.0')
    const released = <T>(transaction: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<T>) =>
      observedOperation(flow, () => records, { name: 'plugin.release', componentId: first.manifest.componentId, terminal, attributes: { 'update.transaction.id': transaction } }, body)
    const call = (version: string) => observedOperation(flow, () => records, { name: 'plugin.call', componentId: first.manifest.componentId, terminal: 'ok', attributes: { version } }, async (assert: Assertions) => {
      assert.equal((await host.call(first.manifest.componentId, { tool: 'check' }) as { version: string }).version, version)
    })
    await released('initial', 'ok', async (assert: Assertions) => { assert.equal((await host.applyRelease(first.manifest, '', undefined, 'initial', first.bytes)).version, '1.0.0') })
    const preceding = await readFile(inventory, 'utf8')
    const candidate = await observedOperation(flow, () => records, { name: 'plugin.release', componentId: next.manifest.componentId, terminal: 'ok', event: 'update.staged', attributes: { version: '2.0.0', phase: 'staged', 'update.transaction.id': 'prepare' } }, async (assert: Assertions) => {
      const candidate = await host.prepareRelease(next.manifest, undefined, 'prepare', next.bytes)
      assert.equal(await readFile(inventory, 'utf8'), preceding)
      assert.equal(candidate.sourceSha256, next.manifest.sha256)
      return candidate
    })
    await call('1.0.0')
    await close()
    host = createHost()
    await restore()
    const retained = JSON.parse(JSON.stringify(candidate))
    const business = join(host.directory(retained.digest), retained.manifest.business)
    const original = await readFile(business)
    await writeFile(business, Buffer.concat([original, Buffer.from('\n// corrupt candidate')]))
    await released('corrupt', 'error', async (assert: Assertions) => {
      await assert.rejects(host.activatePreparedRelease(retained, next.manifest, 'corrupt'), /differs from the confirmed release bytes/)
      assert.equal(await readFile(inventory, 'utf8'), preceding)
    })
    await released('corrupt-version', 'error', async (assert: Assertions) => {
      await assert.rejects(host.activatePreparedRelease(retained, next.manifest, 'corrupt-version', 'version'), /differs from the confirmed release bytes/)
      assert.equal(await readFile(inventory, 'utf8'), preceding)
    })
    await call('1.0.0')
    await writeFile(business, original)
    const otherArtifact = JSON.parse(next.bytes.toString())
    otherArtifact.files[otherArtifact.manifest.business] += '\n// same version, different release'
    const otherBytes = Buffer.from(JSON.stringify(otherArtifact))
    const otherRelease = { ...next.manifest, sha256: sha256(otherBytes) }
    const other = await released('other-release', 'ok', async (assert: Assertions) => {
      const other = await host.prepareRelease(otherRelease, undefined, 'other-release', otherBytes)
      assert.notEqual(other.digest, retained.digest)
      assert.equal(other.sourceSha256, otherRelease.sha256)
      return other
    })
    await released('swapped-archive', 'error', async (assert: Assertions) => { await assert.rejects(host.activatePreparedRelease({ ...retained, digest: other.digest }, next.manifest, 'swapped-archive'), /differs from the confirmed release bytes/) })
    await released('swapped-source', 'error', async (assert: Assertions) => {
      await assert.rejects(host.activatePreparedRelease(other, next.manifest, 'swapped-source'), /source does not match/)
      assert.equal(await readFile(inventory, 'utf8'), preceding)
    })
    await call('1.0.0')
    const source = join(root, 'native-release-artifacts', `${next.manifest.sha256}.json`)
    await writeFile(source, Buffer.concat([next.bytes, Buffer.from(' ')]))
    await released('corrupt-source', 'error', async (assert: Assertions) => { await assert.rejects(host.activatePreparedRelease(retained, next.manifest, 'corrupt-source'), /source checksum mismatch/) })
    await released('retain-corrupt-source', 'error', async (assert: Assertions) => { await assert.rejects(host.prepareRelease(next.manifest, undefined, 'retain-corrupt-source', next.bytes), /source artifact is corrupt/) })
    await rm(source)
    await released('missing-source', 'error', async (assert: Assertions) => {
      await assert.rejects(host.activatePreparedRelease(retained, next.manifest, 'missing-source'), { code: 'ENOENT' })
      assert.equal(await readFile(inventory, 'utf8'), preceding)
    })
    await call('1.0.0')
    await writeFile(source, next.bytes)
    await observedOperation(flow, () => records, { name: 'plugin.release', componentId: next.manifest.componentId, terminal: 'ok', event: 'update.completed', attributes: { version: '2.0.0', phase: 'completed', 'update.transaction.id': 'confirmed' } }, async (assert: Assertions) => {
      await host.activatePreparedRelease(retained, next.manifest, 'confirmed')
      assert.deepEqual(host.contributions(), [], 'a prepared backend-only upgrade withdraws its previous UI')
    })
    await call('2.0.0')
  } finally {
    await host.close()
    await telemetry.shutdown()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('ordinary plugin rollback restores the exact local baseline without historical publication proof', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-local-rollback-')), context = new Context(), records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'local-rollback', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const createHost = () => new BundleHost(context, createClientInstallationServices(join(root, 'archives'), join(root, 'inventory.json')), createPluginIsolationObservation, 100)
  let host = createHost()
  try {
    await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok' }, async (assert: Assertions) => { await host.restore(); assert.equal(host.installed().length, 0) })
    const local = await packSampleBundle('1.0.0', join(root, 'local.json')), directory = join(root, 'local')
    await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(local.manifest))
    for (const [name, content] of Object.entries(local.files)) await writeFile(join(directory, name), content)
    await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: local.manifest.id, terminal: 'ok' }, async (assert: Assertions) => {
      await host.apply(local.manifest, directory)
      assert.equal(host.installed()[0]!.current.sourceSha256, undefined)
    })
    const baseline = host.installed(), next = await packSampleBundle('2.0.0', join(root, 'next.json'))
    const bytes = Buffer.from(JSON.stringify(next)), release = { componentId: next.manifest.id, version: next.manifest.version, hostApi: next.manifest.hostApi,
      publisher: 'rollback-test', artifact: 'https://artifacts.example.test/2', sha256: sha256(bytes) }
    const prepared = await observedOperation(flow, () => records, { name: 'plugin.release', componentId: local.manifest.id, terminal: 'ok' }, async (assert: Assertions) => {
      const candidate = await host.prepareRelease(release, undefined, 'next-prepare', bytes)
      assert.equal(candidate.manifest.version, '2.0.0')
      return candidate
    })
    await observedOperation(flow, () => records, { name: 'plugin.release', componentId: local.manifest.id, terminal: 'ok' }, async (assert: Assertions) => {
      await host.activatePreparedRelease(prepared, release, 'next', 'version')
      assert.equal(host.installed()[0]!.current.manifest.version, '2.0.0')
    })
    await observedOperation(flow, () => records, { name: 'plugins.deployment.restore', componentId: 'teams-core', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.restoreFrozenCombination(baseline, [local.manifest.id]), /no source artifact proof/)
    })
    await observedOperation(flow, () => records, { name: 'plugins.deployment.restore', componentId: 'teams-core', terminal: 'ok' }, async (assert: Assertions) => {
      await host.restoreFrozenCombination(baseline, [local.manifest.id], true, 'version')
      assert.equal(JSON.stringify(host.installed()), JSON.stringify(baseline))
    })
    await host.close(); host = createHost()
    await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok' }, async (assert: Assertions) => {
      await host.restore()
      assert.equal(JSON.stringify(host.installed()), JSON.stringify(baseline))
    })
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: local.manifest.id, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.call(local.manifest.id, { tool: 'check' }) as { version: string }).version, '1.0.0')
    })
    const file = join(host.directory(baseline[0]!.current.digest), local.manifest.business)
    await writeFile(file, (await readFile(file, 'utf8')) + '\n// corrupt local rollback files')
    await observedOperation(flow, () => records, { name: 'plugins.deployment.restore', componentId: 'teams-core', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.restoreFrozenCombination(baseline, [local.manifest.id], true, 'version'), /content changed|corrupt|differ|does not match its address/)
    })
  } finally { await host.close(); await context.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
