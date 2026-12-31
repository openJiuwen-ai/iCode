// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import { pluginStateErrorCode } from '../../../shared/plugin-contracts/plugins.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { startCore } from '../../../client/core/src/runtime.js'

interface CandidateOptions {
  startup?: 'optional'
  dependencies?: string[]
  fail?: boolean
  failCode?: string
  failCleanup?: boolean
}

interface Candidate {
  manifest: FeatureBundleManifest
  files: Record<string, string>
}

async function harness(name: string) {
  const root = await mkdtemp(join(tmpdir(), `icode-${name}-`))
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: name, emit: () => {} })
  telemetry.provide(context)
  const artifactRoot = join(root, 'native-artifacts'), inventoryFile = join(root, 'native-inventory.json')
  const hosts: BundleHost[] = []
  const open = async (activate = true) => {
    const host = new BundleHost(context, createClientInstallationServices(artifactRoot, inventoryFile), createPluginIsolationObservation, 5_000)
    hosts.push(host)
    await host.restore(undefined, activate)
    return host
  }
  const candidate = (id: string, options: CandidateOptions = {}): Candidate => {
    const manifest: FeatureBundleManifest = { id, version: '1.0.0', hostApi: '4', activation: 'eager', business: 'business.mjs', contract: 'contract.mjs',
      ...(options.startup === undefined ? {} : { startup: options.startup }),
      ...(options.dependencies === undefined ? {} : { dependencies: options.dependencies.map(componentId => ({ componentId, range: '>=1.0.0 <2.0.0-0' })) }) }
    const failure = `const error = new Error(${JSON.stringify(`${id} business initialization failed`)}); ${options.failCode === undefined ? '' : `error.code = ${JSON.stringify(options.failCode)};`} throw error`
    return { manifest, files: {
      'business.mjs': options.fail
        ? options.failCleanup
          ? `export const version = '1.0.0'; export default ctx => { ctx.effect(() => () => { throw new Error('startup cleanup failed') }); ctx.provide(${JSON.stringify(id)}, { version, health: () => { ${failure} }, call: async () => ({}) }) }`
          : `export const version = '1.0.0'; export default () => { ${failure} }`
        : `export const version = '1.0.0'; export default ctx => ctx.provide(${JSON.stringify(id)}, { version, health: () => true, call: async input => ({ id: ${JSON.stringify(id)}, input }) })`,
      'contract.mjs': 'export {}',
    } }
  }
  const materialize = async (...candidates: Candidate[]) => {
    const rows = []
    for (const { manifest, files } of candidates) {
      const encoded = Object.fromEntries(Object.keys(files).sort().map(name => [name, Buffer.from(files[name]).toString('base64')]))
      const digest = sha256(Buffer.from(JSON.stringify({ manifest, files: encoded })))
      const directory = join(artifactRoot, digest)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      for (const [name, contents] of Object.entries(files)) await writeFile(join(directory, name), contents)
      rows.push({ current: { manifest, digest }, enabled: true })
    }
    await writeFile(inventoryFile, JSON.stringify(rows))
  }
  return { root, inventoryFile, open, candidate, materialize, async close() {
    for (const host of hosts) await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  } }
}

const component = (host: BundleHost, id: string) => host.components().find(item => item.id === id)!
const inventoryManifest = async (file: string, id: string) => {
  const rows = JSON.parse(await readFile(file, 'utf8')) as Array<{ current?: { manifest: Record<string, unknown> } }>
  return rows.find(row => row.current?.manifest.id === id)!.current!.manifest
}

caseTest('optional startup failures stay critical without aborting independent plugins or their consumers', {
  category: 'unit',
  reason: 'Plugin startup isolation is a startup contract: one optional plugin failure must not abort the host, its independent peers, or the whole Core process.',
}, async () => {
  const h = await harness('plugin-startup-optional')
  try {
    await h.materialize(
      h.candidate('optional-consumer', { dependencies: ['optional-broken'] }),
      h.candidate('optional-broken', { startup: 'optional', fail: true }),
      h.candidate('independent'))
    const host = await h.open(false)
    await checkpoint.doesNotReject(host.activateRestored({ deferred: new Set(), rejected: new Map() }))
    checkpoint.deepEqual([...host.loaded.keys()], ['independent'])
    checkpoint.equal(component(host, 'independent').health, 'healthy')
    const broken = component(host, 'optional-broken')
    checkpoint.equal(broken.health, 'critical')
    checkpoint.match(broken.lastError!, /optional-broken business initialization failed/)
    const consumer = component(host, 'optional-consumer')
    checkpoint.equal(consumer.health, 'critical')
    checkpoint.match(consumer.lastError!, /optional-broken/)
    checkpoint.deepEqual(await host.call('independent', { value: 1 }), { id: 'independent', input: { value: 1 } })
    await checkpoint.rejects(host.call('optional-broken', {}), /not loaded/)
    await checkpoint.rejects(host.call('optional-consumer', {}), /not loaded/)
    checkpoint.equal(Object.hasOwn(await inventoryManifest(h.inventoryFile, 'independent'), 'startup'), false, 'manifests without a startup policy must not gain one')
    checkpoint.equal((await inventoryManifest(h.inventoryFile, 'optional-broken')).startup, 'optional')
  } finally { await h.close() }
})

caseTest('business startup failures remain visible without aborting restoration', {
  category: 'unit',
  reason: 'Every business startup failure is isolated from the framework; its installed identity and failure remain visible.',
}, async () => {
  const h = await harness('plugin-startup-required')
  try {
    await h.materialize(
      h.candidate('independent'),
      h.candidate('required-broken', { fail: true }))
    const host = await h.open(false)
    await host.activateRestored({ deferred: new Set(), rejected: new Map() })
    checkpoint.equal(host.components().find(item => item.id === 'required-broken')?.health, 'critical')
    checkpoint.deepEqual([...host.loaded.keys()], ['independent'])
    await checkpoint.rejects(host.call('required-broken', {}), /not loaded/)
  } finally { await h.close() }
})

caseTest('business data errors remain visible without aborting framework restoration', {
  category: 'unit',
  reason: 'Business data corruption is reported by the failed plugin and does not prevent the framework from accepting a repair.',
}, async () => {
  const h = await harness('plugin-startup-state')
  try {
    await h.materialize(
      h.candidate('independent'),
      h.candidate('state-broken', { startup: 'optional', fail: true, failCode: pluginStateErrorCode }))
    const host = await h.open(false)
    await host.activateRestored({ deferred: new Set(), rejected: new Map() })
    checkpoint.equal(host.components().find(item => item.id === 'state-broken')?.health, 'critical')
    await checkpoint.rejects(host.call('state-broken', {}), /not loaded/)
  } finally { await h.close() }
})

caseTest('business startup and cleanup failures remain isolated and visible', {
  category: 'unit',
  reason: 'A plugin startup rejection, including its cleanup error, remains visible while independent plugins keep running.',
}, async () => {
  const h = await harness('plugin-startup-state-cleanup')
  try {
    await h.materialize(
      h.candidate('independent'),
      h.candidate('state-cleanup-broken', { startup: 'optional', fail: true, failCode: pluginStateErrorCode, failCleanup: true }))
    const host = await h.open(false)
    await host.activateRestored({ deferred: new Set(), rejected: new Map() })
    checkpoint.equal(component(host, 'state-cleanup-broken').health, 'critical')
    checkpoint.deepEqual([...host.loaded.keys()], ['independent'])
    await checkpoint.rejects(host.call('state-cleanup-broken', {}), /not loaded/)
  } finally { await h.close() }
})

caseTest('deferred optional startup failures stay isolated from deferred consumers and independent plugins', {
  category: 'unit',
  reason: 'Plugin startup isolation is a startup contract: deferred activation must absorb an optional failure instead of tearing down Core after its listeners opened.',
}, async () => {
  const h = await harness('plugin-startup-deferred')
  try {
    await h.materialize(
      h.candidate('independent'),
      h.candidate('optional-broken', { startup: 'optional', fail: true }),
      h.candidate('optional-consumer', { dependencies: ['optional-broken'] }))
    const host = await h.open(false)
    await checkpoint.doesNotReject(host.activateRestored({ deferred: new Set(['optional-broken', 'optional-consumer']), rejected: new Map() }))
    checkpoint.deepEqual([...host.loaded.keys()], ['independent'])
    await checkpoint.doesNotReject(host.activateDeferred({ deferred: new Set(), rejected: new Map() }))
    checkpoint.equal(component(host, 'independent').health, 'healthy')
    checkpoint.equal(component(host, 'optional-broken').health, 'critical')
    checkpoint.match(component(host, 'optional-broken').lastError!, /optional-broken business initialization failed/)
    checkpoint.equal(component(host, 'optional-consumer').health, 'critical')
    checkpoint.match(component(host, 'optional-consumer').lastError!, /optional-broken/)
    checkpoint.deepEqual([...host.loaded.keys()], ['independent'])
  } finally { await h.close() }
})

caseTest('manifests reject startup policies other than required or optional', {
  category: 'unit',
  reason: 'Plugin startup isolation is a startup contract: the startup field is validated at every manifest boundary instead of being silently misinterpreted.',
}, async () => {
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'plugin-startup-invalid', emit: () => {} })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation)
  try {
    await host.restore()
    const manifest = { id: 'invalid-startup', version: '1.0.0', hostApi: '2', business: 'business.mjs', contract: 'contract.mjs', startup: 'sometimes' } as unknown as FeatureBundleManifest
    await checkpoint.rejects(host.apply(manifest, '/unused-artifact'), /invalid plugin startup policy/)
    checkpoint.equal(host.loaded.size, 0)
  } finally { await host.close(); await telemetry.shutdown() }
})

caseTest('frozen combination restoration isolates optional failures like startup restoration', {
  category: 'unit',
  reason: 'The deployment restore path must apply the same optional-plugin contract as startup; otherwise one optional failure still aborts a frozen combination restore.',
}, async () => {
  const h = await harness('plugin-startup-frozen')
  try {
    await h.materialize(
      h.candidate('independent'),
      h.candidate('optional-broken', { startup: 'optional', fail: true }),
      h.candidate('optional-consumer', { dependencies: ['optional-broken'] }),
    )
    const host = await h.open(false)
    const baseline = host.installed()
    const ids = baseline.map(entry => entry.current.manifest.id)
    await checkpoint.doesNotReject(host.restoreFrozenCombination(baseline, ids, true, 'version'))
    checkpoint.equal(component(host, 'independent').health, 'healthy')
    checkpoint.equal(component(host, 'optional-broken').health, 'critical')
    checkpoint.match(component(host, 'optional-broken').lastError!, /optional-broken business initialization failed/)
    checkpoint.equal(component(host, 'optional-consumer').health, 'critical')
    checkpoint.match(component(host, 'optional-consumer').lastError!, /optional-broken/)
    checkpoint.deepEqual([...host.loaded.keys()], ['independent'])
  } finally { await h.close() }
})

caseTest('source layout restoration applies the optional startup policy instead of aborting on the first failure', {
  category: 'trace-contract',
  reason: 'Core without an install root activates during restore; the same startup policy must apply there, otherwise one optional plugin still stops the Core from listening in source and development layouts.',
  timeout: 30_000,
}, async () => {
  const h = await harness('plugin-startup-source')
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  const credential = 'plugin-startup-source'
  const request = async (path: string, method: 'GET' | 'POST' = 'GET') => {
    const response = await fetch(`http://127.0.0.1:${core!.port}${path}`, {
      method, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}),
    })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  try {
    await h.materialize(h.candidate('broken', { startup: 'optional', fail: true }), h.candidate('independent'))
    core = await startCore({ port: 0, credential, dataDir: h.root })
    const health = await request('/health')
    checkpoint.equal(health.body.status, 'healthy')
    checkpoint.equal(health.body.businessReady, true, 'business readiness completes even when an optional plugin failed')
    const components = (await request('/api/components')).body.components as Array<{ id: string; health: string; lastError?: string }>
    checkpoint.equal(components.find(item => item.id === 'broken')?.health, 'critical')
    checkpoint.match(components.find(item => item.id === 'broken')?.lastError ?? '', /broken business initialization failed/)
    checkpoint.equal(components.find(item => item.id === 'independent')?.health, 'healthy')
    checkpoint.deepEqual((await request('/api/bundles/independent/call', 'POST')).body, { result: { id: 'independent', input: {} } })
    const broken = await request('/api/bundles/broken/call', 'POST')
    checkpoint.equal(broken.status, 400)
    checkpoint.match(String(broken.body.error), /bundle broken is not loaded/)
  } finally { await core?.close(); await h.close() }
})

caseTest('source layout restoration activates providers before consumers and blocks a failed dependency chain', {
  category: 'unit',
  reason: 'Restore-time activation in source layouts must not follow inventory order: a consumer that precedes its provider would otherwise initialize and report healthy until its first call after that provider failed.',
}, async () => {
  const h = await harness('plugin-startup-source-order')
  try {
    await h.materialize(
      h.candidate('optional-consumer', { dependencies: ['optional-broken'] }),
      h.candidate('optional-broken', { startup: 'optional', fail: true }),
      h.candidate('independent'))
    const host = await h.open(true)
    checkpoint.deepEqual([...host.loaded.keys()], ['independent'])
    checkpoint.equal(component(host, 'independent').health, 'healthy')
    checkpoint.equal(component(host, 'optional-broken').health, 'critical')
    checkpoint.match(component(host, 'optional-broken').lastError!, /optional-broken business initialization failed/)
    const consumer = component(host, 'optional-consumer')
    checkpoint.equal(consumer.health, 'critical')
    checkpoint.match(consumer.lastError!, /startup blocked: dependency optional-broken is unavailable/)
    await checkpoint.rejects(host.call('optional-consumer', {}), /not loaded/)
  } finally { await h.close() }
})

caseTest('shipped client bundles declare their startup policy instead of relying on the required default', {
  category: 'unit',
  reason: 'A business plugin must not gate Core startup by omission: every shipped client manifest declares the policy explicitly, so adding a plugin forces that decision into review.',
}, async () => {
  const manifests: string[] = []
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.name === 'manifest.json') manifests.push(path)
    }
  }
  await walk(join(process.cwd(), 'business'))
  checkpoint.ok(manifests.length > 0, 'the business manifests are discoverable from the repository root')
  const undeclared: string[] = []
  let clients = 0
  for (const file of manifests) {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { client?: { startup?: string } }
    if (!parsed.client) continue
    clients++
    if (parsed.client.startup !== 'optional') undeclared.push(file)
  }
  checkpoint.ok(clients > 0, 'the shipped client bundles are covered by this contract')
  checkpoint.deepEqual(undeclared, [], 'every shipped client bundle declares startup: optional')
})

caseTest('Core startup returns code=core-starting 503 and withholds SSE ready until businessReady becomes true', {
  category: 'trace-contract',
  reason: 'Verifies that while Core is activating restored plugins in an installed layout, business endpoints return structured 503 core-starting (not an update-paused message) and /api/bundles/events emits unavailable first and ready only after businessReady is true.',
  timeout: 30_000,
}, async () => {
  const h = await harness('core-starting-gate')
  const gateFile = join(h.root, 'release-activation')
  const credential = 'core-starting-gate-secret'
  const prevInstallRoot = process.env.ICODE_INSTALL_ROOT
  const prevDataDir = process.env.ICODE_DATA_DIR
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  try {
    const { clientPlatformIds } = await import('../../../../engineering/release/contracts/client-platform.js')
    await writeFile(join(h.root, 'platform-components.json'), JSON.stringify({
      schema: 1,
      components: clientPlatformIds.map(componentId => ({ componentId, version: '1.0.0', sha256: 'a'.repeat(64) })),
    }))
    const manifest: FeatureBundleManifest = {
      id: 'slow-plugin', version: '1.0.0', hostApi: '4', activation: 'eager', startup: 'optional',
      business: 'business.mjs', contract: 'contract.mjs',
    }
    await h.materialize({
      manifest,
      files: {
        'contract.mjs': 'export const version = 1\n',
        'business.mjs': `
          import { existsSync } from 'node:fs'
          export const version = '1.0.0'
          export default async function(ctx) {
            while (!existsSync(${JSON.stringify(gateFile)})) await new Promise(r => setTimeout(r, 25))
            let calls = 0
            ctx.provide('slow-plugin', { version, health: () => true, call: async () => ({ ok: true, calls: ++calls }) })
          }
        `,
      },
    })
    const { createServer } = await import('node:http')
    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as { port: number }).port
    await new Promise<void>(resolve => probe.close(() => resolve()))

    process.env.ICODE_INSTALL_ROOT = h.root
    process.env.ICODE_DATA_DIR = h.root
    const starting = startCore({ port, credential, dataDir: h.root, pluginLifecycleTimeoutMs: 15_000 })

    const deadline = Date.now() + 10_000
    let health: { businessReady?: boolean } | undefined
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        if (res.ok) { health = await res.json() as { businessReady?: boolean }; break }
      } catch { }
      await new Promise(r => setTimeout(r, 25))
    }
    checkpoint.equal(health?.businessReady, false, 'Core health reports businessReady: false while activating restored plugins')

    const busy = await fetch(`http://127.0.0.1:${port}/api/bundles/contributions`, {
      headers: { authorization: `Bearer ${credential}` },
    })
    checkpoint.equal(busy.status, 503)
    const busyBody = await busy.json() as { code?: string; error?: string }
    checkpoint.equal(busyBody.code, 'core-starting')
    checkpoint.equal(busyBody.error, 'Core is starting and initializing plugins')

    const sse = await fetch(`http://127.0.0.1:${port}/api/bundles/events`, {
      headers: { authorization: `Bearer ${credential}` },
    })
    checkpoint.equal(sse.status, 200)
    const reader = sse.body!.getReader()
    const decoder = new TextDecoder()
    try {
      const firstChunk = decoder.decode((await reader.read()).value, { stream: true })
      checkpoint.match(firstChunk, /event: unavailable/, 'SSE must not emit premature ready while businessReady is false')
      checkpoint.doesNotMatch(firstChunk, /event: ready/)

      await writeFile(gateFile, 'go')
      core = await starting

      let accumulated = ''
      const sseDeadline = Date.now() + 5_000
      while (!accumulated.includes('event: ready') && Date.now() < sseDeadline) {
        const next = await reader.read()
        if (next.done) break
        accumulated += decoder.decode(next.value, { stream: true })
      }
      checkpoint.match(accumulated, /event: ready/, 'SSE must emit ready as soon as businessReady becomes true')
    } finally { await reader.cancel() }

    const ready = await fetch(`http://127.0.0.1:${port}/api/bundles/contributions`, {
      headers: { authorization: `Bearer ${credential}` },
    })
    checkpoint.equal(ready.status, 200)
    const invoke = (secret = credential) => fetch(`http://127.0.0.1:${port}/api/bundles/slow-plugin/call`, {
      method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: '{}',
    })
    const marker = join(h.root, 'base-install.pending')
    await writeFile(marker, '')
    const uncommitted = await invoke()
    checkpoint.equal(uncommitted.status, 503)
    checkpoint.deepEqual(await uncommitted.json(), { code: 'core-starting', error: 'Client installation has not committed' })
    checkpoint.equal((await invoke('wrong-credential')).status, 401)
    await rm(marker)
    await mkdir(marker)
    const damaged = await invoke()
    checkpoint.equal(damaged.status, 400, 'a corrupt marker must not become a retryable startup response')
    checkpoint.match(await damaged.text(), /invalid client installation transaction marker/)
    await rm(marker, { recursive: true })
    const committed = await invoke()
    checkpoint.equal(committed.status, 200)
    checkpoint.deepEqual(await committed.json(), { result: { ok: true, calls: 1 } }, 'only the committed call reaches the plugin')
  } finally {
    await writeFile(gateFile, 'go').catch(() => {})
    await core?.close()
    if (prevInstallRoot === undefined) delete process.env.ICODE_INSTALL_ROOT; else process.env.ICODE_INSTALL_ROOT = prevInstallRoot
    if (prevDataDir === undefined) delete process.env.ICODE_DATA_DIR; else process.env.ICODE_DATA_DIR = prevDataDir
    await h.close()
  }
})

caseTest('BundleHost decouples startupTimeoutMs from drainTimeoutMs and runs bounded retries only for transient startup timeouts', {
  category: 'unit',
  reason: 'Verifies that client startup timeout is independent of drainTimeoutMs, transient UI validation timeouts recover via bounded retry and unblock eager dependents + state change notifications, while non-timeout startup failures and exhausted timeouts stay explicit critical.',
  timeout: 20_000,
}, async () => {
  const h = await harness('plugin-startup-timeout-retry')
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'plugin-startup-timeout-retry', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const hosts: BundleHost[] = []
  try {
    const slowBootManifest: FeatureBundleManifest = {
      id: 'slow-boot-ok', version: '1.0.0', hostApi: '4', activation: 'eager', startup: 'optional',
      business: 'business.mjs', contract: 'contract.mjs',
    }
    await h.materialize({
      manifest: slowBootManifest,
      files: {
        'business.mjs': `export const version = '1.0.0'; export default async ctx => { await new Promise(r => setTimeout(r, 180)); ctx.provide('slow-boot-ok', { version, health: () => true, call: async () => ({ ok: true }) }) }`,
        'contract.mjs': 'export {}',
      },
    })
    const decoupledHost = new BundleHost(
      context,
      createClientInstallationServices(join(h.root, 'native-artifacts'), h.inventoryFile),
      createPluginIsolationObservation,
      80, undefined, undefined, 30_000, undefined, undefined, undefined, 15 * 60_000, undefined,
      2_000, [50, 100],
    )
    hosts.push(decoupledHost)
    await decoupledHost.restore(undefined, true)
    checkpoint.equal(component(decoupledHost, 'slow-boot-ok').health, 'healthy', 'startup exceeding drainTimeoutMs still succeeds within startupTimeoutMs')
    await decoupledHost.close()

    const uiGate = join(h.root, 'ui-gate')
    const nonRetryableCounter = join(h.root, 'non-retryable-attempts')
    const alwaysTimeoutCounter = join(h.root, 'always-timeout-attempts')
    const providerManifest: FeatureBundleManifest = {
      id: 'transient-ui-provider', version: '1.0.0', hostApi: '4', uiApi: '8', activation: 'eager', startup: 'optional',
      business: 'business.mjs', ui: 'ui.mjs', contract: 'contract.mjs',
      pluginScope: { layer: 'platform', id: 'transient-ui-provider' },
      uiExtensions: { provides: [], consumes: [] },
    }
    const dependentManifest: FeatureBundleManifest = {
      id: 'eager-dependent', version: '1.0.0', hostApi: '4', activation: 'eager', startup: 'optional',
      business: 'business.mjs', contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'eager-dependent' },
      dependencies: [{ componentId: 'transient-ui-provider', range: '>=1.0.0 <2.0.0-0' }],
    }
    const nonRetryableManifest: FeatureBundleManifest = {
      id: 'non-retryable-broken', version: '1.0.0', hostApi: '4', activation: 'eager', startup: 'optional',
      business: 'business.mjs', contract: 'contract.mjs',
    }
    const alwaysTimeoutManifest: FeatureBundleManifest = {
      id: 'always-timeout', version: '1.0.0', hostApi: '4', activation: 'eager', startup: 'optional',
      business: 'business.mjs', contract: 'contract.mjs',
    }
    await h.materialize(
      {
        manifest: dependentManifest,
        files: {
          'business.mjs': `export const version = '1.0.0'; export default ctx => ctx.provide('eager-dependent', { version, health: () => true, call: async (_input, callPlugin) => ({ fromProvider: await callPlugin('transient-ui-provider', { ping: true }) }) })`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: providerManifest,
        files: {
          'ui.mjs': `import { existsSync } from 'node:fs'; if (!existsSync(${JSON.stringify(uiGate)})) { await new Promise(r => setTimeout(r, 60_000)) } export const version = '1.0.0'; export const uiApi = '8'; export const mount = () => () => {}`,
          'business.mjs': `export const version = '1.0.0'; export default ctx => ctx.provide('transient-ui-provider', { version, health: () => true, call: async input => ({ pong: true, input }) })`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: nonRetryableManifest,
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(nonRetryableCounter)}, '1\\n'); export const version = '1.0.0'; export default () => { throw new Error('deterministic business bug') }`,
          'contract.mjs': 'export {}',
        },
      },
      {
        manifest: alwaysTimeoutManifest,
        files: {
          'business.mjs': `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(alwaysTimeoutCounter)}, '1\\n'); export const version = '1.0.0'; export default async () => { await new Promise(r => setTimeout(r, 60_000)) }`,
          'contract.mjs': 'export {}',
        },
      },
    )

    let stateNotifications = 0
    const retryHost = new BundleHost(
      context,
      createClientInstallationServices(join(h.root, 'native-artifacts'), h.inventoryFile),
      createPluginIsolationObservation,
      5_000, undefined, undefined, 30_000, undefined,
      () => ['client-core', 'client-ui', 'client-installer'].map(componentId => ({ componentId, version: '1.0.0', hostApi: 'component-v1', supportedUiApis: ['8'] })),
      undefined, 15 * 60_000, undefined,
      250, [60, 120],
    )
    hosts.push(retryHost)
    retryHost.setOnStateChanged(() => { stateNotifications++ })
    await retryHost.restore(undefined, false)
    await retryHost.activateRestored({ deferred: new Set(), rejected: new Map() })

    checkpoint.equal(component(retryHost, 'transient-ui-provider').health, 'critical')
    checkpoint.match(component(retryHost, 'transient-ui-provider').lastError!, /UI validation timed out after 250ms/)
    checkpoint.equal(component(retryHost, 'eager-dependent').health, 'critical')
    checkpoint.match(component(retryHost, 'eager-dependent').lastError!, /startup blocked/)
    checkpoint.equal(component(retryHost, 'non-retryable-broken').health, 'critical')
    checkpoint.equal(component(retryHost, 'always-timeout').health, 'critical')
    checkpoint.match(component(retryHost, 'always-timeout').lastError!, /initialization timed out after 250ms/)

    await writeFile(uiGate, 'ready')

    await waitFor(
      () => ({
        providerHealthy: component(retryHost, 'transient-ui-provider').health === 'healthy',
        depHealthy: component(retryHost, 'eager-dependent').health === 'healthy',
        exhausted: records.some(r => r.name === 'plugin.startup.retry.exhausted' && r.componentId === 'always-timeout'),
      }),
      state => state.providerHealthy && state.depHealthy && state.exhausted,
      'startup timeout retries settle and exhaust bounded budget',
      8_000,
    )

    checkpoint.equal(component(retryHost, 'transient-ui-provider').health, 'healthy', 'transient UI validation timeout recovers automatically')
    checkpoint.equal(component(retryHost, 'eager-dependent').health, 'healthy', 'dependent blocked only by the timed-out provider recovers automatically')
    checkpoint.ok(stateNotifications >= 1, 'state change notification fires when startup retry recovers')
    checkpoint.deepEqual(await retryHost.call('eager-dependent', {}), { fromProvider: { pong: true, input: { ping: true } } })

    const nonRetryableAttempts = (await readFile(nonRetryableCounter, 'utf8')).trim().split('\n').filter(Boolean).length
    const alwaysTimeoutAttempts = (await readFile(alwaysTimeoutCounter, 'utf8')).trim().split('\n').filter(Boolean).length
    checkpoint.equal(nonRetryableAttempts, 1, 'non-timeout startup failure must never be retried')
    checkpoint.equal(alwaysTimeoutAttempts, 3, 'persistent startup timeout stops after 1 initial + 2 bounded retries')
    checkpoint.equal(component(retryHost, 'non-retryable-broken').health, 'critical')
    checkpoint.equal(component(retryHost, 'always-timeout').health, 'critical')
  } finally {
    for (const host of hosts) await host.close()
    await telemetry.shutdown()
    await h.close()
  }
})
