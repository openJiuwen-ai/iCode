// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { MessageChannel } from 'node:worker_threads'
import { ChildSampling, nextDelay } from '../../../shared/plugin-isolation/child-sampling.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { IsolatedPlugin } from '../../../shared/plugin-isolation/isolated-plugin.js'
import type { ClientComponentsSnapshot } from '../../../shared/plugin-contracts/client-components.js'

const initial: ClientComponentsSnapshot = { contractVersion: 1, revision: 0, ready: false, components: [] }

caseTest('component notifications copy public snapshots, ignore old revisions, isolate listeners and stop on disposal', { category: 'trace-contract', reason: 'A real Worker verifies the generic one-way notification capability and its bounded lifecycle without domain IDs or host dispatch.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'component-notifications-')), file = join(root, 'plugin.mjs')
  const { context, records } = observedTestContext('component-notifications')
  let worker: IsolatedPlugin | undefined
  try {
    await writeFile(file, `import { writeFile } from 'node:fs/promises';
      export const version = '1.0.0';
      export default (ctx, config) => {
        const components = config.components;
        const copy = components.getSnapshot(); copy.ready = true; copy.components.push({ id: 'mutated-copy' });
        let notifications = 0, invalidListener = false;
        try { components.subscribe(null) } catch { invalidListener = true }
        components.subscribe(() => { throw new Error('sync listener failed') });
        components.subscribe(async () => { throw new Error('async listener failed') });
        const unsubscribe = components.subscribe(() => { notifications++ });
        ctx.effect(() => async () => {
          let unavailable = 0;
          for (const read of [() => components.getSnapshot(), () => components.subscribe(() => {})]) {
            try { read() } catch { unavailable++ }
          }
          await writeFile(config.dataDir + '/disposed.json', JSON.stringify({ notifications, unavailable }));
        });
        ctx.provide('component-observer', { version, health: () => true, call: async input => {
          if (input?.unsubscribe) unsubscribe();
          return { notifications, invalidListener, snapshot: components.getSnapshot() };
        } });
      }`)
    worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'startup'), componentId: 'component-observer', version: '1.0.0', hostApi: '4', moduleUrl: pathToFileURL(file).href, config: { dataDir: root, components: initial } }, 2_000, 2_000)
    const read = () => worker!.invoke('call', [{}]) as Promise<{ notifications: number; invalidListener: boolean; snapshot: ClientComponentsSnapshot }>
    checkpoint.deepEqual(await read(), { notifications: 0, invalidListener: true, snapshot: initial }, 'getSnapshot returns a copy within the actual Worker')
    const next: ClientComponentsSnapshot = { contractVersion: 1, revision: 1, ready: true, components: [{ id: 'unfamiliar-provider', type: 'feature', version: '1.0.0', active: true }] }
    worker.publishComponents(next)
    checkpoint.deepEqual(await read(), { notifications: 1, invalidListener: true, snapshot: next }, 'other listeners still receive the new state after both failure kinds')
    await waitFor(async () => records.filter(record => record.name === 'plugin.components.listener.failed'), value => value.length >= 2, 'listener errors reported through the real Worker observation bridge', 3_000)
    worker.publishComponents(initial); worker.publishComponents(next)
    checkpoint.equal((await read()).notifications, 1, 'stale and duplicate snapshots do not trigger listeners')
    checkpoint.throws(() => worker!.publishComponents({ ...next, revision: -1 }), /Invalid client component/)
    await worker.invoke('call', [{ unsubscribe: true }])
    worker.publishComponents({ ...next, revision: 2 })
    checkpoint.equal((await read()).notifications, 1)
    checkpoint.equal((await read()).snapshot.revision, 2)
    await worker.dispose()
    worker.publishComponents({ ...next, revision: 3 })
    checkpoint.deepEqual(JSON.parse(await readFile(join(root, 'disposed.json'), 'utf8')), { notifications: 1, unavailable: 2 }, 'disposal revokes reads/subscriptions and later publications cannot reactivate them')
  } finally { await worker?.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('invalid initial component snapshots reject the Worker before plugin startup effects', { category: 'unit', reason: 'Real Worker bootstrap validates its portable initial capability before running a native plugin.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'component-snapshot-invalid-')), file = join(root, 'plugin.mjs')
  const { context } = observedTestContext('component-snapshot-invalid')
  try {
    await writeFile(file, `import { writeFile } from 'node:fs/promises'; export const version = '1.0.0'; export default async (ctx, config) => { await writeFile(config.dataDir + '/started', 'unexpected'); ctx.provide('invalid-snapshot', { version, health: () => true, call: async () => true }) }`)
    await checkpoint.rejects(IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'startup'), componentId: 'invalid-snapshot', version: '1.0.0', hostApi: '4', moduleUrl: pathToFileURL(file).href, config: { dataDir: root, components: { ...initial, revision: -1 } } }, 2_000, 2_000), /Invalid client component/)
    await checkpoint.rejects(readFile(join(root, 'started')), { code: 'ENOENT' })
  } finally { await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('child resource cadence limits bursts and slows stable processes', {
  category: 'unit', reason: 'Bound the extra diagnostic work separately from operation lifetimes.',
}, () => {
  const watch = { pid: 1, due: 0, stable: 0, burst: 0 }
  const delay = (mib: number) => nextDelay(watch, { state: 'sampled', rssBytes: mib * 1024 ** 2, cpuMs: 1 }) / 60_000
  checkpoint.deepEqual([delay(1), delay(1), delay(1), delay(201), delay(401), delay(601), delay(801)], [5, 5, 15, 1, 1, 1, 5])
  checkpoint.equal(nextDelay(watch, { state: 'unavailable' }), 300_000)
})

caseTest('child resource reads batch across ports and stop on close', {
  category: 'unit', reason: 'A shared host must bound work and never poll a short lived child.',
}, async t => {
  let now = 0
  const calls: number[][] = []
  const sampler = new ChildSampling(async ids => { calls.push(ids); throw new Error('controlled failure') }, () => now)
  const ports = Array.from({ length: 101 }, () => new MessageChannel())
  const closed = new Promise<void>(resolve => ports[0].port2.once('close', resolve))
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    ports.forEach(({ port2 }, i) => sampler.add(i + 1, port2))
    ports[0].port1.close()
    await closed
    now = 29_000
    t.mock.timers.tick(now)
    checkpoint.equal(calls.length, 0)
    const received = new Promise(resolve => ports[1].port1.once('message', resolve))
    now += 2000
    t.mock.timers.tick(2000)
    checkpoint.deepEqual(await received, { state: 'unavailable' })
    now += 500
    t.mock.timers.tick(500)
    checkpoint.deepEqual(calls.map(ids => ids.length), [64, 36])
    checkpoint.equal(new Set(calls.flat()).size, 100)
    checkpoint.equal(sampler.snapshot().batches, 2)
    checkpoint.equal(sampler.snapshot().targets, 100)
    checkpoint.ok(!calls.flat().includes(1))
  } finally {
    for (const { port1, port2 } of ports) { port1.close(); port2.close() }
    t.mock.timers.reset()
  }
})
