// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { holdTimeout, waitFor } from '../../../../../engineering/testing/async.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { FeatureBundleManifest } from '../../../../shared/plugin-contracts/declarations.js'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import { startCore } from '../../../../client/core/src/runtime.js'

interface TestBundleSpec {
  manifest: FeatureBundleManifest
  files: Record<string, string>
  enabled?: boolean
  market?: { name: string; registry: string }
}

async function materializeInventory(artifactRoot: string, inventoryFile: string, specs: TestBundleSpec[]): Promise<void> {
  const rows = []
  for (const spec of specs) {
    const encoded = Object.fromEntries(Object.keys(spec.files).sort().map(name => [name, Buffer.from(spec.files[name]!).toString('base64')]))
    const digest = sha256(Buffer.from(JSON.stringify({ manifest: spec.manifest, files: encoded })))
    const directory = join(artifactRoot, digest)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(spec.manifest))
    for (const [name, content] of Object.entries(spec.files)) {
      await writeFile(join(directory, name), content)
    }
    rows.push({
      current: { manifest: spec.manifest, digest },
      enabled: spec.enabled ?? true,
      ...(spec.market ? { market: spec.market } : {}),
    })
  }
  await writeFile(inventoryFile, JSON.stringify(rows))
}

function createHostHarness(root: string, records: TelemetryRecord[], idleTimeoutMs = 15 * 60_000, drainTimeoutMs = 5_000) {
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'lazy-activation-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const artifactRoot = join(root, 'native-artifacts')
  const inventoryFile = join(root, 'native-inventory.json')
  const host = new BundleHost(
    context,
    createClientInstallationServices(artifactRoot, inventoryFile),
    createPluginIsolationObservation,
    drainTimeoutMs,
    undefined,
    undefined,
    30_000,
    undefined,
    undefined,
    undefined,
    idleTimeoutMs,
  )
  return {
    context,
    telemetry,
    artifactRoot,
    inventoryFile,
    host,
    async close() {
      await host.close()
      await telemetry.shutdown()
      await context.fiber.dispose()
    },
  }
}

caseTest('static metadata endpoints serve on-demand plugins without waking their Workers', {
  category: 'unit',
  reason: 'Verifies zero-wakeup catalog reads for UI contributions, ui.js, CLI commands, components, and extensions.',
  timeout: 15_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-static-'))
  const markerFile = join(root, 'started.jsonl')
  const credential = 'lazy-static-cred'
  const artifactRoot = join(root, 'native-artifacts')
  const inventoryFile = join(root, 'native-inventory.json')
  try {
    await materializeInventory(artifactRoot, inventoryFile, [
      {
        manifest: {
          id: 'eager-core-plugin',
          version: '1.0.0',
          hostApi: '5',
          activation: 'eager',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'platform', id: 'eager-core-plugin' },
        },
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs'; export const version = '1.0.0'; export default ctx => { appendFileSync(${JSON.stringify(markerFile)}, 'eager-core-plugin\\n'); ctx.provide('eager-core-plugin', { version, health: () => true, call: async () => ({ ok: true }) }) }`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'dormant-ui-cli',
          version: '1.2.0',
          hostApi: '5',
          uiApi: '2',
          startup: 'optional',
          business: 'business.mjs',
          ui: 'ui.mjs',
          contract: 'contract.mjs',
          contributions: [{ id: 'dormant-page', slot: 'page', title: 'Dormant Page' }],
          cliCommands: [{
            id: 'ping',
            action: 'cli.ping',
            effect: 'read',
            inputContract: 'dormant.ping.input.v1',
            outputContract: 'dormant.ping.output.v1',
            definition: { path: ['dormant', 'ping'], description: 'Ping dormant plugin', options: [], arguments: [] },
          }],
          pluginScope: { layer: 'business', id: 'dormant-ui-cli' },
        },
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs'; export const version = '1.2.0'; export default ctx => { appendFileSync(${JSON.stringify(markerFile)}, 'dormant-ui-cli\\n'); ctx.provide('dormant-ui-cli', { version, health: () => true, call: async input => ({ status: 'ok', value: { woken: true, input } }) }) }`,
          'ui.mjs': `export const version = '1.2.0'; export const uiApi = '2'; export default () => null`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    const core = await startCore({ port: 0, credential, dataDir: root })
    try {
      const headers = { authorization: `Bearer ${credential}` }
      const base = `http://127.0.0.1:${core.port}`

      const contribRes = await fetch(`${base}/api/bundles/contributions`, { headers })
      checkpoint.equal(contribRes.status, 200)
      const contribBody = await contribRes.json() as { bundles: Array<{ id: string; module: string; contributions: unknown[] }> }
      const dormantContrib = contribBody.bundles.find(b => b.id === 'dormant-ui-cli')
      checkpoint.ok(dormantContrib, 'on-demand plugin UI contribution must be served from static inventory')
      checkpoint.equal(dormantContrib!.contributions.length, 1)

      const uiRes = await fetch(`${base}${dormantContrib!.module}`, { headers })
      checkpoint.equal(uiRes.status, 200)
      checkpoint.match(uiRes.headers.get('cache-control') ?? '', /immutable/)
      checkpoint.match(await uiRes.text(), /export const version = '1\.2\.0'/)

      const cliRes = await fetch(`${base}/api/cli/commands`, { headers })
      checkpoint.equal(cliRes.status, 200)
      const cliBody = await cliRes.json() as { commands: Array<{ componentId: string; id: string }> }
      checkpoint.ok(cliBody.commands.some(c => c.componentId === 'dormant-ui-cli' && c.id === 'ping'), 'CLI directory must list on-demand commands without waking Worker')

      const compRes = await fetch(`${base}/api/components`, { headers })
      const compBody = await compRes.json() as { components: Array<{ id: string; health: string }> }
      checkpoint.equal(compBody.components.find(c => c.id === 'dormant-ui-cli')?.health, 'healthy')

      const extRes = await fetch(`${base}/api/extensions`, { headers })
      const extBody = await extRes.json() as { extensions: Array<{ id: string; enabled: boolean; health: string }> }
      const dormantExt = extBody.extensions.find(e => e.id === 'dormant-ui-cli')
      checkpoint.equal(dormantExt?.enabled, true)
      checkpoint.equal(dormantExt?.health, 'healthy')

      const startedBeforeExec = (await readFile(markerFile, 'utf8')).trim().split('\n')
      checkpoint.deepEqual(startedBeforeExec, ['eager-core-plugin'])

      const execRes = await fetch(`${base}/api/cli/execute`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ componentId: 'dormant-ui-cli', commandId: 'ping', values: {} }),
      })
      checkpoint.equal(execRes.status, 200)
      const execBody = await execRes.json() as { result: { status: string; value: { woken: boolean } } }
      checkpoint.equal(execBody.result.status, 'ok')
      checkpoint.equal(execBody.result.value.woken, true)

      const startedAfterExec = (await readFile(markerFile, 'utf8')).trim().split('\n')
      checkpoint.deepEqual(startedAfterExec, ['eager-core-plugin', 'dormant-ui-cli'])
    } finally {
      await core.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ensureActive wakes local dependency chain in startupOrder with single-flight deduplication and covers peer/dispatch/configure/terminal', {
  category: 'unit',
  reason: 'Verifies concurrent single-flight activation, dependency chain ordering, and all runtime entrypoints.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-wakeup-'))
  const startLog = join(root, 'starts.jsonl')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records)
  try {
    const mkPlugin = (id: string, body: string, extra: Partial<FeatureBundleManifest> = {}): TestBundleSpec => ({
      manifest: {
        id,
        version: '1.0.0',
        hostApi: '5',
        startup: 'optional',
        business: 'business.mjs',
        contract: 'contract.mjs',
        pluginScope: { layer: 'platform', id },
        ...extra,
      },
      files: {
        'business.mjs': `import { appendFileSync } from 'node:fs'; import { threadId } from 'node:worker_threads'; export const version = '1.0.0'; export default async ctx => { await new Promise(r => setTimeout(r, 30)); appendFileSync(${JSON.stringify(startLog)}, JSON.stringify({ id: ${JSON.stringify(id)}, threadId }) + '\\n'); ${body} }`,
        'contract.mjs': 'export {}',
      },
    })

    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      mkPlugin('leaf-provider', `ctx.provide('leaf-provider', { version, health: () => true, call: async input => ({ from: 'leaf', input }) })`),
      mkPlugin('mid-service', `ctx.provide('mid-service', { version, health: () => true, call: async (input, callPlugin) => ({ from: 'mid', leaf: await callPlugin('leaf-provider', input) }) })`, {
        dependencies: [{ componentId: 'leaf-provider', range: '>=1.0.0 <2.0.0-0' }],
      }),
      mkPlugin('top-consumer', `ctx.provide('top-consumer', { version, health: () => true, call: async (input, callPlugin) => ({ from: 'top', mid: await callPlugin('mid-service', input) }) })`, {
        dependencies: [{ componentId: 'mid-service', range: '>=1.0.0 <2.0.0-0' }],
      }),
      mkPlugin('dispatch-caller', `ctx.provide('dispatch-caller', { version, health: () => true, call: async (input, _callPlugin) => ({ dispatched: await config.dispatch.call(input.target, input.payload) }) })`, {
        hostDispatch: true,
      }),
      mkPlugin('dispatch-target', `let cfg = null; ctx.provide('dispatch-target', { version, health: () => true, configure: async values => { cfg = values }, call: async input => ({ target: 'dispatch-target', input, cfg }) })`, {
        dispatchActions: ['hook.deliver'],
      }),
    ])

    const callerSpec = mkPlugin('dispatch-caller', `ctx.provide('dispatch-caller', { version, health: () => true, call: async () => ({}) })`, { hostDispatch: true })
    callerSpec.files['business.mjs'] = `import { appendFileSync } from 'node:fs'; import { threadId } from 'node:worker_threads'; export const version = '1.0.0'; export default async (ctx, config) => { appendFileSync(${JSON.stringify(startLog)}, JSON.stringify({ id: 'dispatch-caller', threadId }) + '\\n'); ctx.provide('dispatch-caller', { version, health: () => true, call: async input => ({ dispatched: await config.dispatch.call(input.target, input.payload) }) }) }`
    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      mkPlugin('leaf-provider', `ctx.provide('leaf-provider', { version, health: () => true, call: async input => ({ from: 'leaf', input }) })`),
      mkPlugin('mid-service', `ctx.provide('mid-service', { version, health: () => true, call: async (input, callPlugin) => ({ from: 'mid', leaf: await callPlugin('leaf-provider', input) }) })`, {
        dependencies: [{ componentId: 'leaf-provider', range: '>=1.0.0 <2.0.0-0' }],
      }),
      mkPlugin('top-consumer', `ctx.provide('top-consumer', { version, health: () => true, call: async (input, callPlugin) => ({ from: 'top', mid: await callPlugin('mid-service', input) }) })`, {
        dependencies: [{ componentId: 'mid-service', range: '>=1.0.0 <2.0.0-0' }],
      }),
      callerSpec,
      mkPlugin('dispatch-target', `let cfg = null; ctx.provide('dispatch-target', { version, health: () => true, configure: async values => { cfg = values }, call: async input => ({ target: 'dispatch-target', input, cfg }) })`, {
        dispatchActions: ['hook.deliver'],
      }),
    ])

    await h.host.restore(undefined, true)
    checkpoint.equal(h.host.loaded.size, 0, 'no on-demand plugins should be loaded at boot')

    const results = await Promise.all([1, 2, 3, 4, 5].map(n => h.host.call('top-consumer', { n })))
    checkpoint.equal(results.length, 5)
    for (let i = 0; i < 5; i++) {
      checkpoint.deepEqual(results[i], { from: 'top', mid: { from: 'mid', leaf: { from: 'leaf', input: { n: i + 1 } } } })
    }
    const starts = (await readFile(startLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { id: string; threadId: number })
    checkpoint.deepEqual(starts.map(s => s.id), ['leaf-provider', 'mid-service', 'top-consumer'], 'dependency chain must wake in startupOrder with single-flight deduplication')

    await checkpoint.rejects(
      h.host.call('dispatch-caller', { target: 'dispatch-target', payload: { action: 'forbidden.action' } }),
      /did not open the requested dispatch action/,
    )
    checkpoint.equal(h.host.loaded.has('dispatch-target'), false, 'unauthorized dispatch must not wake target')

    const dispatched = await h.host.call('dispatch-caller', { target: 'dispatch-target', payload: { action: 'hook.deliver', x: 7 } })
    checkpoint.deepEqual(dispatched, { dispatched: { target: 'dispatch-target', input: { action: 'hook.deliver', x: 7 }, cfg: null } })
    checkpoint.equal(h.host.loaded.has('dispatch-target'), true)

    h.host.loaded.get('dispatch-target')!.lastUsedAt = 0
    await h.host.evictIdleNow()
    checkpoint.equal(h.host.loaded.has('dispatch-target'), false)
    await h.host.configure('dispatch-target', { level: 'strict' })
    checkpoint.equal(h.host.loaded.has('dispatch-target'), true)
    checkpoint.deepEqual(await h.host.call('dispatch-target', { action: 'check' }), { target: 'dispatch-target', input: { action: 'check' }, cfg: { level: 'strict' } })
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('idle eviction protects eager plugins, active busy locks, terminal leases, and running consumers, then cleanly re-activates on next call', {
  category: 'unit',
  reason: 'Verifies safe idle eviction conditions, busy-lock/lease protection, Worker disposal, and seamless re-activation.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-eviction-'))
  const eventsFile = join(root, 'events.jsonl')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records, 120)
  try {
    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      {
        manifest: {
          id: 'always-eager',
          version: '1.0.0',
          hostApi: '5',
          activation: 'eager',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'platform', id: 'always-eager' },
        },
        files: {
          'business.mjs': `export const version = '1.0.0'; export default ctx => ctx.provide('always-eager', { version, health: () => true, call: async () => ({ eager: true }) })`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'busy-lock-plugin',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'busy-lock-plugin' },
        },
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs'; import { threadId } from 'node:worker_threads';
            export const version = '1.0.0';
            export default ctx => {
              let locked = false;
              appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ event: 'start', id: 'busy-lock-plugin', threadId }) + '\\n');
              ctx.effect(() => () => { appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ event: 'dispose', id: 'busy-lock-plugin', threadId }) + '\\n'); });
              ctx.provide('busy-lock-plugin', {
                version,
                health: () => true,
                isBusy: () => locked,
                call: async input => {
                  if (input?.lock !== undefined) locked = Boolean(input.lock);
                  return { locked, threadId };
                },
              });
            }`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'terminal-plugin',
          version: '1.0.0',
          hostApi: '6',
          sourceKind: 'teams',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'terminal-plugin' },
        },
        files: {
          'business.mjs': `export const version = '1.0.0';
            export default ctx => {
              ctx.provide('terminal-plugin', {
                version,
                health: () => true,
                call: async () => ({ ok: true }),
                terminal: {
                  issue: async (terminalId) => ({ ticket: 't-' + terminalId }),
                  consume: async () => ({ target: 'ws://127.0.0.1:1', canWrite: () => true, close: async () => {} }),
                },
              });
            }`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    await h.host.restore(undefined, true)
    checkpoint.deepEqual([...h.host.loaded.keys()], ['always-eager'])

    const first = await h.host.call('busy-lock-plugin', { lock: true }) as { locked: boolean; threadId: number }
    checkpoint.equal(first.locked, true)

    const browser = { protocol: 1 as const, session: { sessionId: 's'.repeat(43), expiresAt: Date.now() + 60_000 } }
    const ticket = await h.host.issueTerminal('terminal-plugin', 'term-1', {}, browser)
    checkpoint.deepEqual(ticket, { ticket: 't-term-1' })
    const lease = await h.host.openTerminal('terminal-plugin', 't-term-1', 'term-1', browser)

    await new Promise(r => setTimeout(r, 260))
    checkpoint.equal(h.host.loaded.has('always-eager'), true, 'eager plugin must never be evicted')
    checkpoint.equal(h.host.loaded.has('busy-lock-plugin'), true, 'plugin with isBusy() === true must not be evicted')
    checkpoint.equal(h.host.loaded.has('terminal-plugin'), true, 'plugin with active terminal lease must not be evicted')

    await h.host.call('busy-lock-plugin', { lock: false })
    await lease.close()

    await waitFor(
      () => !h.host.loaded.has('busy-lock-plugin') && !h.host.loaded.has('terminal-plugin'),
      Boolean,
      'idle on-demand plugins must be evicted after lock and lease release',
      3_000,
    )
    checkpoint.equal(h.host.loaded.has('always-eager'), true, 'eager plugin remains loaded')
    checkpoint.equal(h.host.components().find(c => c.id === 'busy-lock-plugin')?.health, 'healthy')

    const second = await h.host.call('busy-lock-plugin', {}) as { locked: boolean; threadId: number }
    checkpoint.equal(second.locked, false)
    checkpoint.notEqual(second.threadId, first.threadId, 're-activated plugin must run in a fresh Worker')

    const lifecycleEvents = (await readFile(eventsFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { event: string; threadId: number })
    checkpoint.ok(lifecycleEvents.some(e => e.event === 'dispose' && e.threadId === first.threadId), 'evicted Worker must run dispose cleanly')
    checkpoint.ok(records.some(r => r.name === 'plugin.evicted.idle' && r.attributes?.componentId === 'busy-lock-plugin'))
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a scheduled call can recover a stopped Worker without waiting on its own tick', {
  category: 'unit',
  reason: 'Exercises real Worker cancellation, scheduler-driven recovery and subsequent foreground calls on the replacement.',
  timeout: 15_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-schedule-recovery-'))
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records, 60_000, 1_000)
  const id = 'scheduled-recovery'
  try {
    await materializeInventory(h.artifactRoot, h.inventoryFile, [{
      manifest: {
        id, version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs',
        pluginScope: { layer: 'business', id },
      },
      files: {
        'contract.mjs': 'export {}',
        'business.mjs': `import { threadId } from 'node:worker_threads';
          export const version = '1.0.0';
          export default ctx => {
            let ticks = 0;
            ctx.provide('scheduled-recovery', { version, health: () => true, async call(input) {
              if (input.action === 'pending') return new Promise(() => {});
              if (input.action === 'tick') ticks++;
              return { threadId, ticks };
            } });
          }`,
      },
    }])
    await h.host.restore(undefined, true)
    const status = async () => await h.host.call(id, { action: 'status' }) as { threadId: number; ticks: number }
    const original = await status()
    const controller = new AbortController()
    const pending = h.host.call(id, { action: 'pending' }, undefined, {
      terminateOnCancel: true, signal: controller.signal, timeoutMs: 5_000,
    })
    const rejected = checkpoint.rejects(pending, { name: 'AbortError' })
    await status()
    controller.abort()
    await rejected
    checkpoint.equal(h.host.components().find(item => item.id === id)?.health, 'critical')

    h.host.scheduler.registerDynamic(id, { id: 'recover', intervalMs: 60_000, initialDelayMs: 10, action: 'tick' })
    const trigger = () => records.find(r => r.kind === 'span' && r.name === 'plugin.schedule.trigger' && r.attributes?.componentId === id)
    await waitFor(trigger, Boolean, 'first tick should finish', 5_000)
    checkpoint.equal(trigger()?.status, 'ok', trigger()?.error?.message)
    const replacement = await status()
    checkpoint.notEqual(replacement.threadId, original.threadId)
    checkpoint.equal(replacement.ticks, 1)
    checkpoint.equal(records.filter(r => r.kind === 'span' && r.name === 'plugin.worker.recover').length, 1)
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('framework schedules wake dormant plugins for manifest and dynamic interval/cron jobs, prevent reentrancy, correlate Trace, and clean up on disable', {
  category: 'unit',
  reason: 'Verifies Core main-thread unified scheduler for manifest static schedules, Host API dynamic interval/cron schedules, non-reentrancy, Trace spans, and disable cleanup.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-schedules-'))
  const logFile = join(root, 'schedule-ticks.jsonl')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records, 100)
  try {
    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      {
        manifest: {
          id: 'scheduled-worker',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'scheduled-worker' },
          schedules: [
            { id: 'static-heartbeat', intervalMs: 80, initialDelayMs: 40, action: 'tick.static', payload: { kind: 'manifest' } },
          ],
        },
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs'; import { threadId } from 'node:worker_threads';
            export const version = '1.0.0';
            export default (ctx, config) => {
              let slowInFlight = 0;
              ctx.provide('scheduled-worker', {
                version,
                health: () => true,
                call: async input => {
                  if (input?.action === 'register.dynamic') {
                    await config.schedules.register({ id: 'dyn-interval', intervalMs: 70, initialDelayMs: 20, action: 'tick.dynamic', payload: { n: 1 } });
                    await config.schedules.register({ id: 'dyn-slow', intervalMs: 40, initialDelayMs: 10, action: 'tick.slow' });
                    await config.schedules.register({ id: 'dyn-cron', cron: '* * * * * *', action: 'tick.cron' });
                    return { list: await config.schedules.list() };
                  }
                  if (input?.action === 'unregister.dynamic') {
                    return { removed: await config.schedules.unregister(input.id) };
                  }
                  if (input?.action === 'tick.slow') {
                    slowInFlight++;
                    const concurrent = slowInFlight;
                    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ action: input.action, scheduleId: input.scheduleId, concurrent, threadId }) + '\\n');
                    await new Promise(r => setTimeout(r, 140));
                    slowInFlight--;
                    return { ok: true };
                  }
                  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ action: input?.action, scheduleId: input?.scheduleId, payload: input?.payload, threadId }) + '\\n');
                  return { ok: true };
                },
              });
            }`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    await h.host.restore(undefined, true)
    checkpoint.equal(h.host.loaded.size, 0, 'manifest schedule registration must not wake on-demand plugin at boot')

    const readTicks = async () => {
      try {
        return (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { action: string; scheduleId: string; payload?: unknown; concurrent?: number; threadId: number })
      } catch {
        return []
      }
    }
    await waitFor(readTicks, ticks => ticks.some(t => t.action === 'tick.static' && t.scheduleId === 'static-heartbeat'), 'static manifest schedule must wake dormant plugin', 3_000)
    const staticTicks = await readTicks()
    checkpoint.deepEqual(staticTicks.find(t => t.scheduleId === 'static-heartbeat')?.payload, { kind: 'manifest' })

    const reg = await h.host.call('scheduled-worker', { action: 'register.dynamic' }) as { list: Array<{ id: string; source: string }> }
    checkpoint.deepEqual(reg.list.map(s => `${s.id}:${s.source}`), [
      'dyn-cron:dynamic',
      'dyn-interval:dynamic',
      'dyn-slow:dynamic',
      'static-heartbeat:manifest',
    ])

    await waitFor(
      readTicks,
      ticks => ticks.some(t => t.scheduleId === 'dyn-interval') && ticks.some(t => t.scheduleId === 'dyn-cron') && ticks.some(t => t.scheduleId === 'dyn-slow'),
      'dynamic interval and cron schedules must fire',
      4_000,
    )

    const allTicks = await readTicks()
    const slowTicks = allTicks.filter(t => t.scheduleId === 'dyn-slow')
    checkpoint.ok(slowTicks.length >= 1)
    checkpoint.ok(slowTicks.every(t => t.concurrent === 1), 'non-reentrant guard must prevent overlapping executions')
    checkpoint.ok(records.some(r => r.name === 'plugin.schedule.skipped' && r.attributes?.reason === 'reentrant'), 'reentrant skip must be observed')

    await h.telemetry.flush()
    const triggerSpans = records.filter(r =>
      r.kind === 'span'
      && r.name === 'plugin.schedule.trigger'
      && r.attributes?.componentId === 'scheduled-worker'
      && r.status === 'ok',
    )
    checkpoint.ok(triggerSpans.length >= 1, 'expected at least one successful plugin.schedule.trigger span')
    const validTraceId = /^[0-9a-f]{32}$/
    const validSpanId = /^[0-9a-f]{16}$/
    const correlated = triggerSpans.find(trigger => {
      if (!validTraceId.test(trigger.traceId) || trigger.traceId === '0'.repeat(32)) return false
      if (!validSpanId.test(trigger.spanId) || trigger.spanId === '0'.repeat(16)) return false
      if (trigger.attributes?.['result.triggered'] !== true) return false
      return records.some(child =>
        child.kind === 'span'
        && child.name === 'plugin.call'
        && child.status === 'ok'
        && child.attributes?.componentId === 'scheduled-worker'
        && child.traceId === trigger.traceId
        && child.parentSpanId === trigger.spanId,
      )
    })
    checkpoint.ok(correlated, 'plugin.schedule.trigger must share traceId with and be parentSpanId of its underlying plugin.call span')

    const unreg = await h.host.call('scheduled-worker', { action: 'unregister.dynamic', id: 'dyn-slow' }) as { removed: boolean }
    checkpoint.equal(unreg.removed, true)

    await h.host.disable('scheduled-worker')
    checkpoint.deepEqual(h.host.scheduler.list('scheduled-worker'), [], 'disable must clear all static and dynamic schedules')
    const countAfterDisable = (await readTicks()).length
    await new Promise(r => setTimeout(r, 250))
    checkpoint.equal((await readTicks()).length, countAfterDisable, 'no ticks may fire after plugin disable')
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('idle eviction protects provider with running dependent consumer and skips eviction when isBusy fails or times out', {
  category: 'unit',
  reason: 'Verifies dependent consumer protection during provider idle eviction and fail-safe protection when isBusy throws or times out.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-eviction-guards-'))
  const consumerEnteredFile = join(root, 'consumer-entered')
  const consumerReleaseFile = join(root, 'consumer-release')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records, 120, 150)
  try {
    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      {
        manifest: {
          id: 'dep-provider',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'platform', id: 'dep-provider' },
        },
        files: {
          'business.mjs': `export const version = '1.0.0'; export default ctx => ctx.provide('dep-provider', { version, health: () => true, call: async () => ({ provider: true }) })`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'dep-consumer',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'dep-consumer' },
          dependencies: [{ componentId: 'dep-provider', range: '>=1.0.0 <2.0.0-0' }],
        },
        files: {
          'business.mjs': `import { existsSync, writeFileSync } from 'node:fs';
            export const version = '1.0.0';
            export default ctx => ctx.provide('dep-consumer', {
              version,
              health: () => true,
              call: async (_input, callPlugin) => {
                const res = await callPlugin('dep-provider', {});
                writeFileSync(${JSON.stringify(consumerEnteredFile)}, 'entered');
                while (!existsSync(${JSON.stringify(consumerReleaseFile)})) {
                  await new Promise(r => setTimeout(r, 20));
                }
                return { consumer: true, res };
              },
            })`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'busy-throws-plugin',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'busy-throws-plugin' },
        },
        files: {
          'business.mjs': `export const version = '1.0.0';
            export default ctx => ctx.provide('busy-throws-plugin', {
              version,
              health: () => true,
              isBusy: () => { throw new Error('busy probe exploded') },
              call: async () => ({ ok: true }),
            })`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'busy-timeout-plugin',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'busy-timeout-plugin' },
        },
        files: {
          'business.mjs': `export const version = '1.0.0';
            export default ctx => ctx.provide('busy-timeout-plugin', {
              version,
              health: () => true,
              isBusy: () => new Promise(() => {}),
              call: async () => ({ ok: true }),
            })`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    await h.host.restore(undefined, true)

    const consumerCall = h.host.call('dep-consumer', {})
    await waitFor(
      async () => {
        try { await readFile(consumerEnteredFile, 'utf8'); return true } catch { return false }
      },
      Boolean,
      'dep-consumer must enter in-flight state',
      3_000,
    )
    checkpoint.equal(h.host.loaded.has('dep-provider'), true)
    checkpoint.equal(h.host.loaded.has('dep-consumer'), true)

    h.host.loaded.get('dep-provider')!.lastUsedAt = 0
    await h.host.evictIdleNow()
    checkpoint.equal(h.host.loaded.has('dep-provider'), true, 'provider must not be evicted while dependent consumer is active')
    checkpoint.ok(h.host.loaded.get('dep-provider')!.lastUsedAt > 0, 'protected provider must refresh lastUsedAt to prevent immediate post-release sniping')

    await writeFile(consumerReleaseFile, 'go')
    await consumerCall
    h.host.loaded.get('dep-consumer')!.lastUsedAt = 0
    h.host.loaded.get('dep-provider')!.lastUsedAt = 0
    const [evicted, overlappingEvicted] = await Promise.all([h.host.evictIdleNow(), h.host.evictIdleNow()])
    checkpoint.deepEqual(evicted, ['dep-consumer', 'dep-provider'])
    checkpoint.deepEqual(overlappingEvicted, [])
    checkpoint.equal(h.host.loaded.has('dep-consumer'), false)
    checkpoint.equal(h.host.loaded.has('dep-provider'), false)

    await h.host.call('busy-throws-plugin', {})
    await h.host.call('busy-timeout-plugin', {})
    h.host.loaded.get('busy-throws-plugin')!.lastUsedAt = 0
    h.host.loaded.get('busy-timeout-plugin')!.lastUsedAt = 0
    const evictedOnFailure = await h.host.evictIdleNow()
    checkpoint.deepEqual(evictedOnFailure, [])
    checkpoint.equal(h.host.loaded.has('busy-throws-plugin'), true, 'plugin whose isBusy() throws must not be evicted')
    checkpoint.equal(h.host.loaded.has('busy-timeout-plugin'), true, 'plugin whose isBusy() times out must not be evicted')

    await h.telemetry.flush()
    checkpoint.ok(
      records.some(r => r.name === 'plugin.eviction.busy-check.failed' && r.attributes?.componentId === 'busy-throws-plugin'),
      'throwing isBusy() must emit plugin.eviction.busy-check.failed',
    )
    checkpoint.ok(
      records.some(r => r.name === 'plugin.eviction.busy-check.failed' && r.attributes?.componentId === 'busy-timeout-plugin'),
      'timed-out isBusy() must emit plugin.eviction.busy-check.failed',
    )
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ensureActive recovers after concurrent startup failure, rejects cyclic dependencies, and rejects invalid ICODE_PLUGIN_IDLE_TIMEOUT_MS', {
  category: 'unit',
  reason: 'Verifies single-flight failure recovery without deadlock, explicit rejection of cyclic dependencies, and strict ICODE_PLUGIN_IDLE_TIMEOUT_MS validation.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-recovery-'))
  const failFlag = join(root, 'fail-startup')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records)
  const prevIdleEnv = process.env.ICODE_PLUGIN_IDLE_TIMEOUT_MS
  try {
    await writeFile(failFlag, '1')
    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      {
        manifest: {
          id: 'flaky-startup',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'flaky-startup' },
        },
        files: {
          'business.mjs': `import { existsSync } from 'node:fs';
            export const version = '1.0.0';
            export default async ctx => {
              await new Promise(r => setTimeout(r, 30));
              if (existsSync(${JSON.stringify(failFlag)})) throw new Error('boom on first boot');
              ctx.provide('flaky-startup', { version, health: () => true, call: async input => ({ recovered: true, input }) });
            }`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'cycle-a',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'platform', id: 'cycle-a' },
          dependencies: [{ componentId: 'cycle-b', range: '>=1.0.0 <2.0.0-0' }],
        },
        files: {
          'business.mjs': `export const version = '1.0.0'; export default ctx => ctx.provide('cycle-a', { version, health: () => true, call: async () => ({ a: true }) })`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: {
          id: 'cycle-b',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'platform', id: 'cycle-b' },
          dependencies: [{ componentId: 'cycle-a', range: '>=1.0.0 <2.0.0-0' }],
        },
        files: {
          'business.mjs': `export const version = '1.0.0'; export default ctx => ctx.provide('cycle-b', { version, health: () => true, call: async () => ({ b: true }) })`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    await h.host.restore(undefined, true)

    const failedResults = await Promise.allSettled([
      h.host.call('flaky-startup', { attempt: 1 }),
      h.host.call('flaky-startup', { attempt: 2 }),
      h.host.call('flaky-startup', { attempt: 3 }),
    ])
    checkpoint.equal(failedResults.every(r => r.status === 'rejected'), true, 'all concurrent callers must receive startup error')
    checkpoint.equal(h.host.loaded.has('flaky-startup'), false)

    await rm(failFlag, { force: true })
    const recovered = await h.host.call('flaky-startup', { attempt: 4 })
    checkpoint.deepEqual(recovered, { recovered: true, input: { attempt: 4 } })

    await checkpoint.rejects(
      h.host.call('cycle-a', {}),
      /cycle/i,
    )
    checkpoint.equal(h.host.loaded.has('cycle-a'), false)
    checkpoint.equal(h.host.loaded.has('cycle-b'), false)

    for (const badValue of ['0', '-1', 'abc', '']) {
      process.env.ICODE_PLUGIN_IDLE_TIMEOUT_MS = badValue
      await checkpoint.rejects(
        startCore({ port: 0, credential: 'idle-env-test-cred', dataDir: join(root, `core-${badValue || 'empty'}`) }),
        /invalid plugin idle timeout/,
      )
    }
  } finally {
    if (prevIdleEnv === undefined) delete process.env.ICODE_PLUGIN_IDLE_TIMEOUT_MS
    else process.env.ICODE_PLUGIN_IDLE_TIMEOUT_MS = prevIdleEnv
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('schedules update on plugin apply upgrade, clear on removeMarket uninstall, and drain in-flight ticks across upgrade and host close', {
  category: 'unit',
  reason: 'Verifies schedule synchronization on apply upgrade, full cleanup on uninstall, and in-flight tick draining during plugin change and host shutdown.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-sched-lifecycle-'))
  const logFile = join(root, 'ticks.jsonl')
  const drainEnteredFile = join(root, 'drain-entered')
  const drainReleaseFile = join(root, 'drain-release')
  const drainFinishedFile = join(root, 'drain-finished')
  const closeEnteredFile = join(root, 'close-entered')
  const closeReleaseFile = join(root, 'close-release')
  const closeFinishedFile = join(root, 'close-finished')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records)
  const market = { name: '@teams-user-00000000-0000-0000-0000-000000000001/sched-upgrade', registry: 'http://127.0.0.1:4873' }

  const writeArtifactDir = async (dirName: string, manifest: FeatureBundleManifest, businessSource: string) => {
    const dir = join(root, dirName)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'business.mjs'), businessSource)
    await writeFile(join(dir, 'contract.mjs'), 'export {}')
    return dir
  }

  const readTicks = async () => {
    try {
      return (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { pluginId: string; scheduleId: string; action: string; payload?: unknown })
    } catch {
      return []
    }
  }

  try {
    await h.host.restore(undefined, true)

    const v1Manifest: FeatureBundleManifest = {
      id: 'sched-upgrade',
      version: '1.0.0',
      hostApi: '6',
      sourceKind: 'third-party',
      startup: 'optional',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'sched-upgrade' },
      schedules: [
        { id: 's-old', intervalMs: 50, initialDelayMs: 15, action: 'tick.old', payload: { rev: 1 } },
        { id: 's-keep', intervalMs: 50, initialDelayMs: 15, action: 'tick.keep', payload: { rev: 1 } },
      ],
    }
    const v1Source = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
      export const version = '1.0.0';
      export default (ctx, config) => ctx.provide('sched-upgrade', {
        version,
        health: () => true,
        call: async input => {
          if (input?.action === 'register.dynamic') {
            await config.schedules.register({ id: 'd-job', intervalMs: 50, initialDelayMs: 15, action: 'tick.dyn' });
            await config.schedules.register({ id: 'd-drain', intervalMs: 60_000, initialDelayMs: 15, action: 'tick.drain' });
            return { ok: true };
          }
          if (input?.action === 'tick.drain') {
            writeFileSync(${JSON.stringify(drainEnteredFile)}, 'entered');
            while (!existsSync(${JSON.stringify(drainReleaseFile)})) {
              await new Promise(r => setTimeout(r, 15));
            }
            writeFileSync(${JSON.stringify(drainFinishedFile)}, 'done');
            return { drained: true };
          }
          appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pluginId: 'sched-upgrade', scheduleId: input?.scheduleId, action: input?.action, payload: input?.payload }) + '\\n');
          return { ok: true };
        },
      })`
    const v1Dir = await writeArtifactDir('pkg-v1', v1Manifest, v1Source)
    await h.host.applyMarket(v1Manifest, v1Dir, market)

    await waitFor(
      readTicks,
      ticks => ticks.some(t => t.scheduleId === 's-old') && ticks.some(t => t.scheduleId === 's-keep'),
      'v1 static schedules must fire',
      3_000,
    )
    await h.host.call('sched-upgrade', { action: 'register.dynamic' })
    await waitFor(
      async () => {
        try { await readFile(drainEnteredFile, 'utf8'); return true } catch { return false }
      },
      Boolean,
      'd-drain schedule tick must enter in-flight state before upgrade',
      3_000,
    )

    const v2Manifest: FeatureBundleManifest = {
      ...v1Manifest,
      version: '2.0.0',
      schedules: [
        { id: 's-keep', intervalMs: 50, initialDelayMs: 15, action: 'tick.keep', payload: { rev: 2 } },
        { id: 's-new', intervalMs: 50, initialDelayMs: 15, action: 'tick.new', payload: { rev: 2 } },
      ],
    }
    const v2Source = `import { appendFileSync } from 'node:fs';
      export const version = '2.0.0';
      export default ctx => ctx.provide('sched-upgrade', {
        version,
        health: () => true,
        call: async input => {
          appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pluginId: 'sched-upgrade', scheduleId: input?.scheduleId, action: input?.action, payload: input?.payload }) + '\\n');
          return { ok: true };
        },
      })`
    const v2Dir = await writeArtifactDir('pkg-v2', v2Manifest, v2Source)
    let upgradeDone = false
    const upgradePromise = h.host.applyMarket(v2Manifest, v2Dir, market).then(() => { upgradeDone = true })
    await new Promise(r => setTimeout(r, 60))
    checkpoint.equal(upgradeDone, false, 'plugin upgrade must wait for in-flight schedule tick to drain')
    await writeFile(drainReleaseFile, 'go')
    await upgradePromise
    checkpoint.equal(upgradeDone, true)
    checkpoint.equal(await readFile(drainFinishedFile, 'utf8'), 'done')

    const scheduleIdsAfterUpgrade = h.host.scheduler.list('sched-upgrade').map(s => `${s.id}:${s.source}`)
    checkpoint.equal(scheduleIdsAfterUpgrade.includes('s-old:manifest'), false, 'removed manifest schedule must not remain after upgrade')
    checkpoint.equal(scheduleIdsAfterUpgrade.includes('s-keep:manifest'), true)
    checkpoint.equal(scheduleIdsAfterUpgrade.includes('s-new:manifest'), true)
    const oldCountAfterUpgrade = (await readTicks()).filter(t => t.scheduleId === 's-old').length
    await waitFor(
      readTicks,
      ticks => ticks.some(t => t.scheduleId === 's-keep' && (t.payload as { rev?: number } | undefined)?.rev === 2)
        && ticks.some(t => t.scheduleId === 's-new'),
      'v2 updated and new manifest schedules must fire',
      3_000,
    )
    checkpoint.equal((await readTicks()).filter(t => t.scheduleId === 's-old').length, oldCountAfterUpgrade, 'removed s-old schedule must not fire after upgrade')

    await h.host.removeMarket('sched-upgrade')
    checkpoint.deepEqual(h.host.scheduler.list('sched-upgrade'), [], 'removeMarket must clear all static and dynamic schedules')
    const countAfterRemove = (await readTicks()).length
    await new Promise(r => setTimeout(r, 150))
    checkpoint.equal((await readTicks()).length, countAfterRemove, 'no ticks may fire after removeMarket uninstall')

    const closeManifest: FeatureBundleManifest = {
      id: 'sched-close-drain',
      version: '1.0.0',
      hostApi: '5',
      startup: 'optional',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'sched-close-drain' },
      schedules: [{ id: 's-close', intervalMs: 60_000, initialDelayMs: 15, action: 'tick.close' }],
    }
    const closeSource = `import { existsSync, writeFileSync } from 'node:fs';
      export const version = '1.0.0';
      export default ctx => ctx.provide('sched-close-drain', {
        version,
        health: () => true,
        call: async () => {
          writeFileSync(${JSON.stringify(closeEnteredFile)}, 'entered');
          while (!existsSync(${JSON.stringify(closeReleaseFile)})) {
            await new Promise(r => setTimeout(r, 15));
          }
          writeFileSync(${JSON.stringify(closeFinishedFile)}, 'done');
          return { ok: true };
        },
      })`
    const closeDir = await writeArtifactDir('pkg-close', closeManifest, closeSource)
    await h.host.apply(closeManifest, closeDir)
    await waitFor(
      async () => {
        try { await readFile(closeEnteredFile, 'utf8'); return true } catch { return false }
      },
      Boolean,
      's-close schedule tick must enter in-flight state before host.close()',
      3_000,
    )
    let closeDone = false
    const closePromise = h.host.close().then(() => { closeDone = true })
    await new Promise(r => setTimeout(r, 60))
    checkpoint.equal(closeDone, false, 'host.close() must wait for in-flight schedule tick to drain')
    await writeFile(closeReleaseFile, 'go')
    await closePromise
    checkpoint.equal(closeDone, true)
    checkpoint.equal(await readFile(closeFinishedFile, 'utf8'), 'done')
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('persisted dynamic schedules wake dormant on-demand plugins across BundleHost restart and clear on disable', {
  category: 'unit',
  reason: 'Verifies persistence across restart, renewal during Worker startup, subsequent ticks after idle eviction, and cleanup on disable.',
  timeout: 20_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-sched-restart-'))
  const tickLog = join(root, 'ticks.jsonl')
  const startLog = join(root, 'starts.jsonl')
  const records1: TelemetryRecord[] = []
  const records2: TelemetryRecord[] = []
  const renewal = { id: 'persisted-tick', intervalMs: 12_345, action: 'tick.run', payload: { round: 2 } }
  const readTicks = async () => {
    try {
      return (await readFile(tickLog, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { scheduleId: string; payload?: unknown })
    } catch { return [] }
  }
  const readStarts = async () => {
    try { return (await readFile(startLog, 'utf8')).trim().split('\n').filter(Boolean) } catch { return [] }
  }
  const h1 = createHostHarness(root, records1, 150)
  try {
    await materializeInventory(h1.artifactRoot, h1.inventoryFile, [
      {
        manifest: {
          id: 'dyn-restart-plugin',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'dyn-restart-plugin' },
        },
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs';
            export const version = '1.0.0';
            export default async (ctx, config) => {
              appendFileSync(${JSON.stringify(startLog)}, 'started\\n');
              if ((await config.schedules.list()).some(job => job.id === 'persisted-tick')) {
                await config.schedules.register(${JSON.stringify(renewal)});
              }
              ctx.provide('dyn-restart-plugin', {
                version,
                health: () => true,
                call: async input => {
                  if (input?.action === 'register') {
                    await config.schedules.register({ id: 'persisted-tick', intervalMs: 60_000, initialDelayMs: 40, action: 'tick.run', payload: { round: 1 } });
                    return { ok: true };
                  }
                  if (input?.action === 'tick.run') {
                    appendFileSync(${JSON.stringify(tickLog)}, JSON.stringify({ scheduleId: input.scheduleId, payload: input.payload }) + '\\n');
                    return { ok: true };
                  }
                  return { ok: true };
                },
              });
            }`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    await h1.host.restore(undefined, true)
    checkpoint.deepEqual([...h1.host.loaded.keys()], [], 'on-demand plugin must stay dormant on boot')
    await h1.host.call('dyn-restart-plugin', { action: 'register' })
    await waitFor(readTicks, ticks => ticks.length >= 1, 'initial dynamic schedule must fire', 2_000)
    await h1.close()

    const fireRenewal = holdTimeout(t, renewal.intervalMs)
    const h2 = createHostHarness(root, records2, 150)
    try {
      const startsBeforeRestart = (await readStarts()).length
      const ticksBeforeRestart = (await readTicks()).length
      await h2.host.restore(undefined, true)
      checkpoint.deepEqual([...h2.host.loaded.keys()], [], 'on-demand plugin must remain dormant immediately after restart')
      checkpoint.equal(h2.host.scheduler.list('dyn-restart-plugin').length, 1, 'persisted dynamic schedule must be restored on restart')

      await waitFor(readTicks, ticks => ticks.length > ticksBeforeRestart, 'persisted dynamic schedule must wake plugin after restart', 3_000)
      checkpoint.ok((await readStarts()).length > startsBeforeRestart, 'dormant plugin Worker must have been woken by persisted schedule')

      await waitFor(() => h2.host.loaded.has('dyn-restart-plugin'), loaded => !loaded, 'plugin must be idle-evicted after tick', 3_000)
      checkpoint.equal(h2.host.scheduler.list('dyn-restart-plugin').length, 1, 'schedule remains armed after idle eviction')
      const updated = JSON.parse(await readFile(join(root, 'plugin-schedules.json'), 'utf8'))
      checkpoint.deepEqual(updated.plugins['dyn-restart-plugin'], [renewal])
      for (let i = 0; i < 2; i++) {
        checkpoint.equal(fireRenewal.pending(), 1)
        await fireRenewal()
        await h2.host.scheduler.drainPlugin('dyn-restart-plugin', 3_000)
      }
      await h2.telemetry.flush()
      const triggers = records2.filter(r => r.kind === 'span' && r.name === 'plugin.schedule.trigger' && r.attributes?.componentId === 'dyn-restart-plugin')
      checkpoint.deepEqual(records2.filter(r => r.name === 'plugin.schedule.skipped').map(r => r.attributes?.reason), [])
      checkpoint.deepEqual(triggers.map(r => r.status), ['ok', 'ok', 'ok'])
      checkpoint.deepEqual((await readTicks()).slice(ticksBeforeRestart), [
        { scheduleId: renewal.id, payload: { round: 1 } },
        { scheduleId: renewal.id, payload: renewal.payload },
        { scheduleId: renewal.id, payload: renewal.payload },
      ])

      await h2.host.disable('dyn-restart-plugin')
      checkpoint.equal(fireRenewal.pending(), 0)
      checkpoint.deepEqual(h2.host.scheduler.list('dyn-restart-plugin'), [])
      const persisted = JSON.parse(await readFile(join(root, 'plugin-schedules.json'), 'utf8')) as { version: number; plugins: Record<string, unknown> }
      checkpoint.equal(persisted.version, 1)
      checkpoint.equal(persisted.plugins['dyn-restart-plugin'], undefined, 'disable must remove plugin schedules from plugin-schedules.json')
    } finally {
      await h2.close()
    }
  } finally {
    await h1.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('BundleHost restore isolates disabled and uninstalled persisted schedules and clears plugin-schedules.json on removeMarket and suspendUsage', {
  category: 'unit',
  reason: 'Verifies disabled or uninstalled plugins cannot be mounted or woken from stale plugin-schedules.json entries, and removeMarket/suspendUsage purge persisted schedules so they do not resurrect on restart.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-sched-isolation-'))
  const eventsLog = join(root, 'events.jsonl')
  const records1: TelemetryRecord[] = []
  const records2: TelemetryRecord[] = []
  const readEvents = async () => {
    try {
      return (await readFile(eventsLog, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string; event: string })
    } catch { return [] }
  }
  const makeWorker = (id: string) => `import { appendFileSync } from 'node:fs';
    export const version = '1.0.0';
    export default (ctx, config) => {
      appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ id: ${JSON.stringify(id)}, event: 'start' }) + '\\n');
      ctx.provide(${JSON.stringify(id)}, {
        version,
        health: () => true,
        call: async input => {
          if (input?.action === 'register') {
            await config.schedules.register({ id: 'dyn-job', intervalMs: 60_000, initialDelayMs: 30, action: 'tick.run' });
            return { ok: true };
          }
          appendFileSync(${JSON.stringify(eventsLog)}, JSON.stringify({ id: ${JSON.stringify(id)}, event: input?.action ?? 'call' }) + '\\n');
          return { ok: true };
        },
      });
    }`

  const h1 = createHostHarness(root, records1, 15_000)
  try {
    const market = { name: '@teams-user-00000000-0000-0000-0000-000000000001/market-sched', registry: 'http://127.0.0.1:4873' }
    await materializeInventory(h1.artifactRoot, h1.inventoryFile, [
      {
        enabled: false,
        manifest: {
          id: 'disabled-sched',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'disabled-sched' },
        },
        files: { 'business.mjs': makeWorker('disabled-sched'), 'contract.mjs': 'export {}' },
      },
      {
        enabled: true,
        manifest: {
          id: 'active-sched',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'active-sched' },
        },
        files: { 'business.mjs': makeWorker('active-sched'), 'contract.mjs': 'export {}' },
      },
      {
        enabled: true,
        market,
        manifest: {
          id: 'market-sched',
          version: '1.0.0',
          hostApi: '6',
          sourceKind: 'third-party',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'market-sched' },
        },
        files: { 'business.mjs': makeWorker('market-sched'), 'contract.mjs': 'export {}' },
      },
      {
        enabled: true,
        manifest: {
          id: 'suspended-sched',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'suspended-sched' },
        },
        files: { 'business.mjs': makeWorker('suspended-sched'), 'contract.mjs': 'export {}' },
      },
    ])

    await writeFile(join(root, 'plugin-schedules.json'), JSON.stringify({
      version: 1,
      plugins: {
        'disabled-sched': [{ id: 'stale-disabled', intervalMs: 60_000, initialDelayMs: 20, action: 'tick.run' }],
        'uninstalled-sched': [{ id: 'stale-uninstalled', intervalMs: 60_000, initialDelayMs: 20, action: 'tick.run' }],
        'active-sched': [{ id: 'active-job', intervalMs: 60_000, initialDelayMs: 25, action: 'tick.run' }],
      },
    }))

    await h1.host.restore(undefined, true)
    checkpoint.deepEqual(h1.host.scheduler.list('disabled-sched'), [], 'disabled plugin must not have persisted schedules mounted on restore')
    checkpoint.deepEqual(h1.host.scheduler.list('uninstalled-sched'), [], 'uninstalled plugin must not have persisted schedules mounted on restore')
    checkpoint.equal(h1.host.scheduler.list('active-sched').length, 1, 'enabled plugin restores its persisted schedule')

    await waitFor(readEvents, events => events.some(e => e.id === 'active-sched' && e.event === 'tick.run'), 'active-sched must wake and fire', 3_000)
    await new Promise(r => setTimeout(r, 80))
    const eventsAfterRestore = await readEvents()
    checkpoint.equal(eventsAfterRestore.some(e => e.id === 'disabled-sched'), false, 'disabled plugin must never wake from stale persisted schedules')
    checkpoint.equal(eventsAfterRestore.some(e => e.id === 'uninstalled-sched'), false, 'uninstalled plugin must never wake from stale persisted schedules')
    checkpoint.equal(h1.host.loaded.has('disabled-sched'), false)

    await h1.host.call('market-sched', { action: 'register' })
    await h1.host.call('suspended-sched', { action: 'register' })
    const beforeCleanup = JSON.parse(await readFile(join(root, 'plugin-schedules.json'), 'utf8')) as { plugins: Record<string, unknown> }
    checkpoint.ok(beforeCleanup.plugins['market-sched'], 'market-sched dynamic schedule persisted before removeMarket')
    checkpoint.ok(beforeCleanup.plugins['suspended-sched'], 'suspended-sched dynamic schedule persisted before suspendUsage')

    await h1.host.removeMarket('market-sched')
    await h1.host.suspendUsage('suspended-sched')
    checkpoint.deepEqual(h1.host.scheduler.list('market-sched'), [])
    checkpoint.deepEqual(h1.host.scheduler.list('suspended-sched'), [])
    const afterCleanup = JSON.parse(await readFile(join(root, 'plugin-schedules.json'), 'utf8')) as { plugins: Record<string, unknown> }
    checkpoint.equal(afterCleanup.plugins['market-sched'], undefined, 'removeMarket must purge plugin from plugin-schedules.json')
    checkpoint.equal(afterCleanup.plugins['suspended-sched'], undefined, 'suspendUsage must purge plugin from plugin-schedules.json')
    await h1.close()

    const h2 = createHostHarness(root, records2, 15_000)
    try {
      const eventCountBeforeRestart = (await readEvents()).length
      await h2.host.restore(undefined, true)
      checkpoint.deepEqual(h2.host.scheduler.list('market-sched'), [], 'removed market plugin schedule must not resurrect after restart')
      checkpoint.deepEqual(h2.host.scheduler.list('suspended-sched'), [], 'suspended plugin schedule must not resurrect after restart')
      await new Promise(r => setTimeout(r, 100))
      const postRestartEvents = (await readEvents()).slice(eventCountBeforeRestart)
      checkpoint.equal(postRestartEvents.some(e => e.id === 'market-sched' || e.id === 'suspended-sched'), false, 'removed and suspended plugins must not wake after restart')
    } finally {
      await h2.close()
    }
  } finally {
    await h1.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('on-demand dependencies stay dormant on parent activation, wake individually on call, and evict independently of busy parents', {
  category: 'unit',
  reason: 'Verifies lazy dependency activation semantics: parent ensureActive pre-activates only eager deps, callPlugin wakes the targeted lazy dep on demand, and hasActiveDependentConsumer only retains eager deps during idle eviction.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-dep-activation-'))
  const startLog = join(root, 'starts.jsonl')
  const parentEnteredFile = join(root, 'parent-entered')
  const parentReleaseFile = join(root, 'parent-release')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records, 15_000)
  const readStarts = async () => {
    try {
      return (await readFile(startLog, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { id: string; threadId: number })
    } catch { return [] }
  }
  try {
    const mkWorker = (id: string, body: string, extra: Partial<FeatureBundleManifest> = {}): TestBundleSpec => ({
      manifest: {
        id,
        version: '1.0.0',
        hostApi: '5',
        startup: 'optional',
        business: 'business.mjs',
        contract: 'contract.mjs',
        pluginScope: { layer: 'platform', id },
        ...extra,
      },
      files: {
        'business.mjs': `import { appendFileSync } from 'node:fs'; import { threadId } from 'node:worker_threads';
          export const version = '1.0.0';
          export default ctx => {
            appendFileSync(${JSON.stringify(startLog)}, JSON.stringify({ id: ${JSON.stringify(id)}, threadId }) + '\\n');
            ${body}
          }`,
        'contract.mjs': 'export {}',
      },
    })

    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      mkWorker('eager-dep', `ctx.provide('eager-dep', { version, health: () => true, call: async input => ({ from: 'eager-dep', input }) })`),
      mkWorker('lazy-dep-a', `ctx.provide('lazy-dep-a', { version, health: () => true, call: async input => ({ from: 'lazy-dep-a', threadId, input }) })`),
      mkWorker('lazy-dep-b', `ctx.provide('lazy-dep-b', { version, health: () => true, call: async input => ({ from: 'lazy-dep-b', threadId, input }) })`),
      {
        manifest: {
          id: 'parent-hub',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'platform', id: 'parent-hub' },
          dependencies: [
            { componentId: 'eager-dep', range: '>=1.0.0 <2.0.0-0' },
            { componentId: 'lazy-dep-a', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' },
            { componentId: 'lazy-dep-b', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' },
          ],
        },
        files: {
          'business.mjs': `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'; import { threadId } from 'node:worker_threads';
            export const version = '1.0.0';
            export default ctx => {
              appendFileSync(${JSON.stringify(startLog)}, JSON.stringify({ id: 'parent-hub', threadId }) + '\\n');
              ctx.provide('parent-hub', {
                version,
                health: () => true,
                call: async (input, callPlugin) => {
                  if (input?.action === 'ping') return { ok: true };
                  if (input?.action === 'call-a') return await callPlugin('lazy-dep-a', { k: 1 });
                  if (input?.action === 'hold') {
                    writeFileSync(${JSON.stringify(parentEnteredFile)}, 'entered');
                    while (!existsSync(${JSON.stringify(parentReleaseFile)})) {
                      await new Promise(r => setTimeout(r, 20));
                    }
                    return { held: true };
                  }
                  return { ok: true };
                },
              });
            }`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    await h.host.restore(undefined, true)
    checkpoint.deepEqual(h.host.activeWorkerIds(), [])

    checkpoint.deepEqual(await h.host.call('parent-hub', { action: 'ping' }), { ok: true })
    checkpoint.deepEqual(h.host.activeWorkerIds(), ['eager-dep', 'parent-hub'])
    checkpoint.equal(h.host.loaded.has('lazy-dep-a'), false, 'lazy-dep-a must not wake on parent activation')
    checkpoint.equal(h.host.loaded.has('lazy-dep-b'), false, 'lazy-dep-b must not wake on parent activation')

    const firstA = await h.host.call('parent-hub', { action: 'call-a' }) as { from: string; threadId: number; input: { k: number } }
    checkpoint.equal(firstA.from, 'lazy-dep-a')
    checkpoint.deepEqual(h.host.activeWorkerIds(), ['eager-dep', 'lazy-dep-a', 'parent-hub'])
    checkpoint.equal(h.host.loaded.has('lazy-dep-b'), false, 'uncalled lazy-dep-b must stay dormant')

    const holdCall = h.host.call('parent-hub', { action: 'hold' })
    await waitFor(
      async () => { try { await readFile(parentEnteredFile, 'utf8'); return true } catch { return false } },
      Boolean,
      'parent-hub must enter in-flight hold',
      3_000,
    )
    h.host.loaded.get('eager-dep')!.lastUsedAt = 0
    h.host.loaded.get('lazy-dep-a')!.lastUsedAt = 0
    const evictedWhileBusy = await h.host.evictIdleNow()
    checkpoint.deepEqual(evictedWhileBusy, ['lazy-dep-a'], 'lazy dependency must evict independently even while parent is busy')
    checkpoint.equal(h.host.loaded.has('eager-dep'), true, 'eager dependency remains protected while parent is busy')
    checkpoint.equal(h.host.loaded.has('lazy-dep-a'), false)

    await writeFile(parentReleaseFile, 'go')
    await holdCall

    const secondA = await h.host.call('parent-hub', { action: 'call-a' }) as { from: string; threadId: number }
    checkpoint.notEqual(secondA.threadId, firstA.threadId)
    checkpoint.equal((await readStarts()).some(entry => entry.id === 'lazy-dep-b'), false, 'lazy-dep-b must never have spawned')
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('idle eviction and dormant re-activation do not flap componentSnapshot or trigger subscriber bounce-back', {
  category: 'unit',
  reason: 'Regression test for M5 cooldown bounce-back: idle eviction of a dormant-ready target must not publish active:false->true or drop runtimeRevision to wake subscribers back up, while explicit apply reload still notifies subscribers.',
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lazy-no-bounce-'))
  const logFile = join(root, 'events.jsonl')
  const records: TelemetryRecord[] = []
  const h = createHostHarness(root, records, 15_000)
  const readLog = async () => {
    try {
      return (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { event: string; target?: string; revision?: number })
    } catch { return [] }
  }
  try {
    const targetManifest: FeatureBundleManifest = {
      id: 'target-service',
      version: '1.0.0',
      hostApi: '5',
      startup: 'optional',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'target-service' },
      dispatchActions: ['sync.ping'],
      dependencies: [
        { componentId: 'market-dep', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' },
      ],
    }
    const targetBusiness = `import { appendFileSync } from 'node:fs';
      export const version = '1.0.0';
      export default ctx => {
        appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'start', target: 'target-service' }) + '\\n');
        ctx.provide('target-service', {
          version,
          health: () => true,
          call: async input => {
            appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'call', target: 'target-service', action: input?.action }) + '\\n');
            return { synced: true };
          },
        });
      }`
    await materializeInventory(h.artifactRoot, h.inventoryFile, [
      {
        manifest: {
          id: 'market-dep',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'target-service' },
        },
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs';
            export const version = '1.0.0';
            export default ctx => {
              appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'start', target: 'market-dep' }) + '\\n');
              ctx.provide('market-dep', { version, health: () => true, call: async () => ({ market: true }) });
            }`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: targetManifest,
        files: { 'business.mjs': targetBusiness, 'contract.mjs': 'export {}' },
      },
      {
        manifest: {
          id: 'watcher-owner',
          version: '1.0.0',
          hostApi: '5',
          startup: 'optional',
          hostDispatch: true,
          business: 'business.mjs',
          contract: 'contract.mjs',
          pluginScope: { layer: 'business', id: 'watcher-owner' },
        },
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs';
            export const version = '1.0.0';
            export default (ctx, config) => {
              let lastKey;
              const onSnapshot = () => {
                const snap = config.components.getSnapshot();
                const target = snap.components.find(c => c.id === 'target-service');
                const key = JSON.stringify([snap.ready, target]);
                if (key === lastKey) return;
                const initial = lastKey === undefined;
                lastKey = key;
                appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: initial ? 'watcher-init' : 'watcher-change', revision: snap.revision }) + '\\n');
                if (snap.ready && target?.active) {
                  void config.dispatch.call('target-service', { action: 'sync.ping' }).catch(() => {});
                }
              };
              const unsub = config.components.subscribe(onSnapshot);
              ctx.effect(() => () => unsub());
              onSnapshot();
              ctx.provide('watcher-owner', { version, health: () => true, call: async () => ({ ok: true }) });
            }`,
          'contract.mjs': 'export {}',
        },
      },
    ])

    await h.host.restore(undefined, true)
    await h.host.call('watcher-owner', {})
    await waitFor(readLog, entries => entries.some(e => e.event === 'call' && e.target === 'target-service'), 'initial sync must reach target-service', 3_000)
    checkpoint.equal(h.host.loaded.has('market-dep'), false, 'lazy market-dep must stay dormant')

    const callsBeforeEvict = (await readLog()).filter(e => e.event === 'call' && e.target === 'target-service').length
    const changesBeforeEvict = (await readLog()).filter(e => e.event === 'watcher-change').length
    h.host.loaded.get('target-service')!.lastUsedAt = 0
    const evicted = await h.host.evictIdleNow()
    checkpoint.deepEqual(evicted, ['target-service'])

    await new Promise(r => setTimeout(r, 200))
    checkpoint.equal(h.host.loaded.has('target-service'), false, 'evicted target-service must not bounce back')
    checkpoint.equal(h.host.loaded.has('market-dep'), false, 'lazy market-dep must remain dormant')
    const afterEvictLog = await readLog()
    checkpoint.equal(afterEvictLog.filter(e => e.event === 'watcher-change').length, changesBeforeEvict, 'idle eviction must not emit spurious component snapshot changes')
    checkpoint.equal(afterEvictLog.filter(e => e.event === 'call' && e.target === 'target-service').length, callsBeforeEvict, 'idle eviction must not re-trigger subscriber dispatch')

    const reloadDir = join(root, 'reload-target')
    await mkdir(reloadDir, { recursive: true })
    await writeFile(join(reloadDir, 'manifest.json'), JSON.stringify(targetManifest))
    await writeFile(join(reloadDir, 'business.mjs'), targetBusiness)
    await writeFile(join(reloadDir, 'contract.mjs'), 'export {}')
    await h.host.apply(targetManifest, reloadDir)
    await waitFor(
      readLog,
      entries => entries.filter(e => e.event === 'watcher-change').length > changesBeforeEvict,
      'explicit same-version apply reload must still notify component subscribers',
      3_000,
    )
  } finally {
    await h.close()
    await rm(root, { recursive: true, force: true })
  }
})
