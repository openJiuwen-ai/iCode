// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CustomExtensionManager } from '../../../client/plugins/src/custom-extension-management.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import type { BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'
import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext, bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { holdTimeout, waitFor } from '../../../../engineering/testing/async.js'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { CustomExtensionHost } from '../../../client/core/src/extensions/host.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { installLogger } from '../../../../observability/telemetry/src/logger.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

const contributions = ['page', 'settings'].map((slot, index) => ({ id: `slot-${index}`, slot, title: slot })) as BundleManifest['contributions']

caseTest('browser presentation hints preserve background-call lifetime and existing identity and host-operation fences', {
  category: 'unit', reason: 'A real Worker releases a dependency call only after its initiating request has returned; remote browser metadata must not revoke background work or weaken the original authority fences.', timeout: 20_000,
}, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-browser-hint-')), file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default (ctx,config)=>{
    let release,result;
    ctx.provide('browser-hint',{version,health:()=>true,call(action){
      if(action==='start'||action==='reject'){
        result=undefined;
        const gate=new Promise(resolve=>{release=resolve});
        void gate.then(()=>config.dependencies.call('target',{action:'continue'})).then(value=>{result={ok:true,value}},error=>{result={ok:false,error:error.message}});
        if(action==='reject') throw new Error('upload rejected');
        return 'accepted';
      }
      if(action==='release'){release();return 'released'}
      return result??null;
    }});
  }`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { componentId: 'browser-hint', version: '1.0.0', hostApi: '5', moduleUrl: pathToFileURL(file).href,
    observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs'), config: { dependencies: true } }, 1000, 1000)
  const received: unknown[] = []
  worker.setBackgroundCall(async (_target, _input, _headers, requestContext) => { received.push(requestContext ?? null); return 'continued' })
  const identity = { contractVersion: 1 as const, subject: 'original-user', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  type RequestContext = import('../../../shared/plugin-contracts/calls.js').ClientPluginRequestContext
  const variants: Array<{ requestContext?: RequestContext; blocked?: boolean; reject?: boolean }> = [
    {},
    { requestContext: { browserLocation: 'remote' } },
    { requestContext: { browserLocation: 'remote', expectedIdentity: identity } },
    { requestContext: { browserLocation: 'remote', hostOperation: 'content-credential' }, blocked: true },
    { requestContext: { hostOperation: 'content-credential', expectedIdentity: identity }, blocked: true },
    { requestContext: { hostOperation: 'market-credential', expectedIdentity: identity }, blocked: true },
    { requestContext: { hostOperation: 'remote-content-plan', expectedIdentity: identity }, blocked: true },
    { requestContext: { hostOperation: 'bundle-upload' }, blocked: true },
    { requestContext: { hostOperation: 'bundle-upload', expectedIdentity: identity }, reject: true, blocked: true },
    { requestContext: { hostOperation: 'bundle-upload', expectedIdentity: identity } },
  ]
  try {
    for (const { requestContext, blocked, reject } of variants) {
      received.length = 0
      if (reject) await checkpoint.rejects(worker.invoke('call', ['reject'], {}, {}, { requestContext }), /upload rejected/)
      else checkpoint.equal(await worker.invoke('call', ['start'], {}, {}, { requestContext }), 'accepted')
      checkpoint.deepEqual(received, [], 'the dependency call cannot start before its explicit release')
      await worker.invoke('call', ['release'])
      const deadline = Date.now() + 5_000
      let result: { ok: boolean; error?: string; value?: string } | null
      while (!(result = await worker.invoke('call', ['result']) as typeof result)) {
        if (Date.now() >= deadline) throw new Error('released background call did not settle')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      if (blocked) {
        checkpoint.equal(result.ok, false); checkpoint.match(result.error!, /host call context has ended/)
        checkpoint.deepEqual(received, [])
      } else {
        checkpoint.deepEqual(result, { ok: true, value: 'continued' })
        checkpoint.deepEqual(received, [requestContext?.expectedIdentity ? { expectedIdentity: identity } : null])
      }
    }
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Worker log packets replay through the public observation capability without event names', { category: 'trace-contract', reason: 'Checks the actual Worker log producer against its public packet type and the host log replay, including redaction and component attribution.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const expectedLog: import('../../../shared/plugin-contracts/isolation-observation.js').PluginObservationMessage = { type: 'log', level: 'info', message: 'token=[REDACTED]' }
  const packets: import('../../../shared/plugin-contracts/isolation-observation.js').PluginObservationMessage[] = []
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-log-contract-'))
  const context = new Context()
  const logs = installLogger(context, join(root, 'logs'), 'host')
  const adapter = createPluginIsolationObservation(context)
  const observation: import('../../../shared/plugin-contracts/isolation-observation.js').PluginIsolationObservation = {
    ...adapter,
    async replay(componentId, message, error) { packets.push(message); return adapter.replay(componentId, message, error) },
  }
  let worker: Awaited<ReturnType<typeof IsolatedPlugin.start>> | undefined
  try {
    const artifact = await clientArtifact(root, 'logged-plugin', '1.0.0', 'log')
    worker = await IsolatedPlugin.start(context, { observation, journalDirectory: join(root, 'startup'), componentId: 'logged-plugin', version: '1.0.0', moduleUrl: pathToFileURL(join(artifact.directory, 'business.js')).href }, 1000, 1000)
    checkpoint.equal(await worker.invoke('health'), true)
    const packet = packets.find(message => message.type === 'log')!
    checkpoint.ok(packet, 'the actual Worker must emit its log packet')
    checkpoint.deepEqual({ type: packet.type, level: packet.level, message: packet.message }, expectedLog)
    checkpoint.equal('name' in packet, false, 'log messages do not have event names')
    await logs.flush()
    const records = (await readFile(join(root, 'logs/host/current.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    checkpoint.ok(records.some(record => record.pluginId === 'logged-plugin' && record.level === expectedLog.level && record.message === expectedLog.message))
    checkpoint.ok(records.every(record => !record.message.includes('worker-secret')))
  } finally { await worker?.dispose(); await logs.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Worker startup uses the injected observation scope without cloning host capabilities', { category: 'trace-contract', reason: 'Executes the actual Worker boundary and verifies startup attribution is supplied by the host observation adapter.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-injected-observation-'))
  const context = new Context()
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'injected-plugin-startup', emit: record => { records.push(record) } })
  telemetry.provide(context)
  let starts = 0
  let ended = false
  const observation = {
    async startup<T>(identity: { componentId: string; version: string }, body: (operation: import('../../../shared/plugin-contracts/observation.js').OperationScope) => Promise<T>): Promise<T> {
      starts++
      try { return await telemetry.observe.run('worker.startup', { 'target.componentId': identity.componentId, 'target.version': identity.version }, body) }
      finally { ended = true }
    },
    withContext<T>(_headers: Record<string, string>, body: () => T): T { return body() },
    async replay() {},
  }
  let worker: Awaited<ReturnType<typeof IsolatedPlugin.start>> | undefined
  try {
    const artifact = await clientArtifact(root, 'candidate', '1.0.0', 'healthy')
    worker = await IsolatedPlugin.start(context, { observation, journalDirectory: join(root, 'startup'), componentId: 'candidate', version: '1.0.0', moduleUrl: pathToFileURL(join(artifact.directory, 'business.js')).href } as Parameters<typeof IsolatedPlugin.start>[1], 1000, 1000)
    checkpoint.equal(starts, 1)
    checkpoint.equal(ended, true)
    checkpoint.equal(await worker.invoke('health'), true)
    await telemetry.shutdown()
    checkpoint.ok(records.some(record => record.name === 'worker.startup.ready' && record.componentId === 'injected-plugin-startup' && record.attributes?.['target.componentId'] === 'candidate' && record.attributes?.['target.version'] === '1.0.0'))
  } finally { await worker?.dispose(); await context.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

for (const cleanup of ['complete', 'error', 'blocked'] as const) flowTest(`failed Worker startup releases initialized resources with ${cleanup} cleanup`, { category: 'business',  timeout: 8000 }, async flow => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const { createConnection } = await import('node:net')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-startup-cleanup-'))
  const context = new Context()
  let disabledDeliveries = 0
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'startup-cleanup', enabled: false, emit() { disabledDeliveries++ } })
  telemetry.provide(context)
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `import {createServer} from 'node:net';import {writeFile} from 'node:fs/promises';
    export const version='1.0.0';export default async ctx=>{
      const socket=createServer();await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
      await writeFile(${JSON.stringify(join(root, 'port'))},String(socket.address().port));
      const timer=setInterval(()=>{},1000);
      ctx.effect(()=>async()=>{clearInterval(timer);
        ${cleanup === 'blocked' ? 'await new Promise(()=>{});' : ''}
        await new Promise((resolve,reject)=>socket.close(error=>error?reject(error):resolve()));
        await writeFile(${JSON.stringify(join(root, 'cleaned'))},'released');
        ${cleanup === 'error' ? "throw new Error('candidate cleanup failed');" : ''}
      });ctx.provide('candidate',{version,health(){throw new Error('candidate health failed')},call:()=>true});
    }`)
  const reason = cleanup === 'blocked' ? 'timeout' : 'startup-error'
  const operation = bindObservedOperation(flow, () => records, { name: 'worker.startup', componentId: 'plugin-host', terminal: 'error', checkpoints: {
    rejected: { event: 'worker.startup.rejected', attributes: { reason, cleanup: cleanup === 'blocked' ? 'not-reported' : cleanup } },
    released: { event: 'worker.startup.terminated', attributes: { reason, cleanup: cleanup === 'blocked' ? 'not-reported' : cleanup } },
  } })
  try {
    await operation.checkpoint('rejected', async (assert: Assertions) => {
      await assert.rejects(operation.run(() => IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'candidate', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)), error => {
      assert.match((error as Error).message, cleanup === 'blocked' ? /initialization timed out/ : /candidate health failed/)
      if (cleanup === 'error') assert.match((error as Error).message, /startup cleanup failed: candidate cleanup failed/)
      return true
    })
    })
    await operation.checkpoint('released', async (assert: Assertions) => {
      if (cleanup === 'blocked') await assert.rejects(readFile(join(root, 'cleaned')), { code: 'ENOENT' })
      else assert.equal(await readFile(join(root, 'cleaned'), 'utf8'), 'released', 'startup rejection follows the registered cleanup')
      const port = Number(await readFile(join(root, 'port'), 'utf8'))
      await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.once('connect', () => { socket.destroy(); reject(new Error('failed Worker still owns its listening socket')) })
      socket.once('error', error => { if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve(); else reject(error) })
    })
      assert.equal(disabledDeliveries, 0, 'plugin collection stays disabled')
      const directory = join(root, 'logs/worker-operations')
      records.push(...(await Promise.all((await readdir(directory)).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
    })
  } finally { await context.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

async function eventually<T>(read: () => T, accept: (value: T) => boolean, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = read()
  while (!accept(last)) {
    if (Date.now() > deadline) return last
    await new Promise(resolve => setTimeout(resolve, 25))
    last = read()
  }
  return last
}

async function clientArtifact(root: string, id: string, version: string, phase: 'healthy' | 'init-loop' | 'call-loop' | 'log') {
  const directory = join(root, `${id}-${version}`)
  await mkdir(directory)
  const manifest: BundleManifest = { id, version, hostApi: '2', uiApi: '2', business: 'business.js', ui: 'ui.js', contract: 'contract.js', contributions }
  const initialize = phase === 'init-loop' ? 'while (true) {}' : `${phase === 'log' ? "ctx.logger('fixture').info('token=worker-secret');" : ''} ctx.provide(${JSON.stringify(id)}, { version, health: () => true, call: ${phase === 'call-loop' ? 'async () => { while (true) {} }' : 'async () => version'} })`
  await Promise.all([
    writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest)),
    writeFile(join(directory, 'business.js'), `export const version=${JSON.stringify(version)}; export default ctx => { ${initialize} }`),
    writeFile(join(directory, 'ui.js'), `export const version=${JSON.stringify(version)}; export const uiApi='2'`),
    writeFile(join(directory, 'contract.js'), 'export {}'),
  ])
  return { directory, manifest }
}

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
function serverArtifact(id: string, version: string, phase: 'healthy' | 'init-loop' | 'call-loop') {
  const initialize = phase === 'init-loop' ? 'while (true) {}' : `ctx.provide(${JSON.stringify(id)}, { version, health: () => true, call: ${phase === 'call-loop' ? 'async () => { while (true) {} }' : 'async () => version'} })`
  const bytes = Buffer.from(JSON.stringify({ componentId: id, featureId: id, version, hostApi: 'server-v2', entry: 'business.js', contract: 'contract.js', files: {
    'business.js': `export const version=${JSON.stringify(version)}; export default ctx => { ${initialize} }`, 'contract.js': 'export {}',
  } }))
  const digest = sha256(bytes)
  const release: ReleaseManifest = { componentId: id, version, type: 'feature', hostApi: 'server-v2', artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, id, version, digest), publisher: 'test' }
  return { bytes, release }
}

for (const phase of ['initialization', 'call'] as const) flowTest(`Core isolates synchronously blocked plugin ${phase} without blocking its committed version or siblings`, { category: 'business',  timeout: 5_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-plugin-isolation-'))
  const context = new Context()
  const traces: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'plugin-isolation-test', emit: record => { traces.push(record) } })
  const observe = (name: string, componentId: string, terminal: 'ok' | 'error', version: string, body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId, terminal, ...(name === 'plugin.disable' ? { event: 'plugin.disabled', attributes: { version, existed: true } } : { attributes: { version } }) }, body)
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation, 1000, undefined, undefined, 100)
  try {
    const stable = await clientArtifact(root, 'stable-plugin', '1.0.0', 'healthy')
    await observe('plugin.apply', 'stable-plugin', 'ok', '1.0.0', async (assert: Assertions) => {
      assert.equal((await host.apply(stable.manifest, stable.directory)).version, '1.0.0')
    })
    if (phase === 'initialization') {
      const blockedCandidate = await clientArtifact(root, 'stable-plugin', '2.0.0', 'init-loop')
      await observe('plugin.apply', 'stable-plugin', 'error', '2.0.0', async (assert: Assertions) => {
        await assert.rejects(host.apply(blockedCandidate.manifest, blockedCandidate.directory), /initialization timed out after 1000ms/)
      })
    }
    await observe('plugin.call', 'stable-plugin', 'ok', '1.0.0', async (assert: Assertions) => {
      assert.equal(await host.call('stable-plugin', {}), '1.0.0')
    })
    if (phase === 'call') {
      const blockedCall = await clientArtifact(root, 'blocked-plugin', '1.0.0', 'call-loop')
      await observe('plugin.apply', 'blocked-plugin', 'ok', '1.0.0', async (assert: Assertions) => {
        assert.equal((await host.apply(blockedCall.manifest, blockedCall.directory)).version, '1.0.0')
      })
      const management = new CustomExtensionHost(host, { components: () => host.components() }, runtime => new CustomExtensionManager(runtime, { reportInvalid: error => { throw error } }))
      await observe('plugin.call', 'blocked-plugin', 'error', '1.0.0', async (assert: Assertions) => {
        let ticked = false
        setTimeout(() => { ticked = true }, 10)
        await assert.rejects(host.call('blocked-plugin', {}), /call timed out after 100ms/)
        assert.equal(ticked, true, 'Core event loop must remain responsive')
        const blocked = await eventually(() => host.components().find(item => item.id === 'blocked-plugin'), item => item?.health === 'critical')
        assert.equal(blocked?.health, 'critical')
        assert.equal(management.get('blocked-plugin').health, 'critical')
        assert.match(management.get('blocked-plugin').lastError!, /liveness probes/)
        assert.equal(management.get('blocked-plugin').enabled, true)
      })
      await observe('plugin.call', 'stable-plugin', 'ok', '1.0.0', async (assert: Assertions) => {
        assert.equal(await host.call('stable-plugin', {}), '1.0.0')
        assert.equal(management.get('stable-plugin').health, 'healthy')
      })
      await observe('plugin.disable', 'blocked-plugin', 'ok', '1.0.0', async (assert: Assertions) => {
        await management.disable('blocked-plugin')
        assert.equal(management.get('blocked-plugin').enabled, false)
        assert.equal(management.get('blocked-plugin').health, 'offline')
      })
    }
  } finally {
    await host.close()
    await telemetry.shutdown()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Core replays isolated plugin logs with redaction', { category: 'business', timeout: 5_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-plugin-log-'))
  const { context, records: traces } = observedTestContext('plugin-isolation-log-test')
  const logs = installLogger(context, join(root, 'logs'), 'core-test', { secrets: ['worker-secret'] })
  const host = new BundleHost(context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation, 1000)
  try {
    const logged = await clientArtifact(root, 'logged-plugin', '1.0.0', 'log')
    await observedOperation(flow, () => traces, { name: 'plugin.apply', componentId: 'logged-plugin', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      await host.apply(logged.manifest, logged.directory)
      await logs.flush()
      const records = (await readFile(join(root, 'logs/core-test/current.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      assert.ok(records.some(record => record.pluginId === 'logged-plugin' && record.message.includes('[REDACTED]')))
      assert.ok(records.every(record => !record.message.includes('worker-secret')))
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Service terminates a synchronously blocked plugin without blocking its committed version or siblings', { category: 'business', timeout: 15_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-plugin-isolation-'))
  const { context, records: traces } = observedTestContext('service-isolation')
  const observe = (name: string, componentId: string, terminal: 'ok' | 'error', version: string, body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => traces, { name, componentId, terminal, ...(name === 'plugin.disable' ? { event: 'plugin.disabled', attributes: { version, existed: true } } : { attributes: { version } }) }, body)
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey, 1000, 100, 1000)
  try {
    const stable = serverArtifact('stable-service', '1.0.0', 'healthy')
    await observe('service.plugin.apply', 'stable-service', 'ok', '1.0.0', async (assert: Assertions) => {
      assert.equal((await host.apply(stable.release, stable.bytes)).version, '1.0.0')
    })
    const blockedCandidate = serverArtifact('stable-service', '2.0.0', 'init-loop')
    await observe('service.plugin.apply', 'stable-service', 'error', '2.0.0', async (assert: Assertions) => {
      await assert.rejects(host.apply(blockedCandidate.release, blockedCandidate.bytes), /initialization timed out after 1000ms/)
    })
    await observe('service.plugin.call', 'stable-service', 'ok', '1.0.0', async (assert: Assertions) => {
      assert.equal(await host.call('stable-service', {}), '1.0.0')
    })
    const blockedCall = serverArtifact('blocked-service', '1.0.0', 'call-loop')
    await observe('service.plugin.apply', 'blocked-service', 'ok', '1.0.0', async (assert: Assertions) => {
      assert.equal((await host.apply(blockedCall.release, blockedCall.bytes)).version, '1.0.0')
    })
    await observe('service.plugin.call', 'blocked-service', 'error', '1.0.0', async (assert: Assertions) => {
      let ticked = false
      setTimeout(() => { ticked = true }, 10)
      await assert.rejects(host.call('blocked-service', {}), /server-call timed out after 100ms/)
      assert.equal(ticked, true, 'Service event loop must remain responsive')
      const blocked = await eventually(() => host.components().find(item => item.id === 'blocked-service'), item => item?.health === 'critical')
      assert.equal(blocked?.health, 'critical')
      assert.equal(host.businessStatus().find(item => item.id === 'blocked-service')?.ready, false)
    })
    await observe('service.plugin.call', 'stable-service', 'ok', '1.0.0', async (assert: Assertions) => {
      assert.equal(await host.call('stable-service', {}), '1.0.0')
    })
    await observe('service.plugin.apply', 'blocked-service', 'ok', '1.0.0', async (assert: Assertions) => {
      await host.apply(blockedCall.release, blockedCall.bytes)
      assert.equal(host.components().find(item => item.id === 'blocked-service')?.health, 'healthy', 'explicit same-release apply restarts a failed worker')
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Worker observation bounds events and transport without replacing business results or errors', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-observation-'))
  const context = new Context()
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'worker-observation', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const moduleFile = join(root, 'fixture.mjs')
  await writeFile(moduleFile, `import { parentPort } from 'node:worker_threads';
    export const version = '1.0.0';
    export default ctx => ctx.provide('observed', { version, health: () => true, async call(mode) {
      let executions = 0, getters = 0;
      const values = { nonCloneable: () => true };
      Object.defineProperty(values, 'field', { enumerable: true, get() { getters++; throw new Error('getter must not run') } });
      const send = parentPort.postMessage.bind(parentPort);
      if (mode === 'transport') parentPort.postMessage = message => { if (message.type.startsWith('observe-')) throw new Error('observation transport failed'); return send(message) };
      const original = new Error('business error');
      try {
        const value = await ctx.observe.run('business.work', values, async operation => {
          executions++;
          if (mode === 'source-time') { operation.event('business.source-stage', { step: 1 }); await new Promise(resolve => setTimeout(resolve, 80)); return 42 }
          operation.result(values);
          for (let i = 0; i < 2000; i++) operation.event('business.stage', values);
          if (mode === 'failure') throw original;
          return 42;
        });
        for (let i = 0; i < 1000; i++) ctx.observe.event('background', values);
        return { value, executions, getters };
      } catch (error) { return { sameError: error === original, message: error.message, executions, getters } }
      finally { parentPort.postMessage = send }
    } })`)
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(moduleFile).href }, 1000, 3000)
  try {
    checkpoint.deepEqual(await worker.invoke('call', ['source-time']), { value: 42, executions: 1, getters: 0 })
    checkpoint.deepEqual(await worker.invoke('call', ['normal']), { value: 42, executions: 1, getters: 0 })
    checkpoint.ok(worker.observation.dropped >= 1980)
    checkpoint.ok(worker.observation.inFlight <= 4)
    checkpoint.deepEqual(await worker.invoke('call', ['failure']), { sameError: true, message: 'business error', executions: 1, getters: 0 })
    checkpoint.deepEqual(await worker.invoke('call', ['transport']), { value: 42, executions: 1, getters: 0 })
    checkpoint.ok(worker.observation.failed > 0)
    checkpoint.equal(worker.healthy(), true)
    checkpoint.equal(await worker.invoke('health'), true)
  } finally {
    await worker.dispose(); await telemetry.shutdown(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
  checkpoint.ok(records.some(record => record.name === 'plugin.observation.health' && Number(record.attributes?.dropped) >= 1980))
  checkpoint.ok(records.filter(record => record.name === 'business.stage').length <= 40)
  const source = records.find(record => record.name === 'business.source-stage')!
  const operation = records.find(record => record.kind === 'span' && record.name === 'business.work' && record.operationId === source.operationId)!
  checkpoint.equal(source.parentSpanId, operation.spanId)
  checkpoint.ok(Date.parse(operation.endedAt) - Date.parse(source.startedAt) >= 50, 'Worker checkpoint retains its source time instead of host replay time')
})

caseTest('Worker business calls remain available when parent observation throws or never settles', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-receiver-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx => ctx.provide('observed', { version, health:()=>true, call:synchronous=>ctx.observe[synchronous?'runSync':'run']('work', {}, operation => { operation.event('stage'); return 7 }) })`)
  try {
    for (const mode of ['throw', 'blocked'] as const) {
      const context = new Context()
      context.provide('observe', { event() { throw new Error('receiver unavailable') }, run() { if (mode === 'throw') throw new Error('receiver unavailable'); return new Promise(() => {}) } })
      const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
      try {
        for (let count = 0; count < 10; count++) checkpoint.equal(await worker.invoke('call', [count % 2 === 0]), 7)
        checkpoint.equal(worker.healthy(), true)
        if (mode === 'throw') checkpoint.ok(worker.observation.replayFailed > 0)
        else { checkpoint.equal(worker.observation.inFlight, 4); checkpoint.ok(worker.observation.dropped >= 6) }
      } finally { await worker.dispose(); await context.fiber.dispose() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Worker logs and escaped observation callbacks cannot exhaust IPC or retain completed event buffers', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-log-bound-'))
  const file = join(root, 'fixture.mjs')
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'worker-log', emit() {} })
  telemetry.provide(context)
  const logs = installLogger(context, join(root, 'logs'), 'worker-log')
  await writeFile(file, `import { parentPort } from 'node:worker_threads'; import { inspect } from 'node:util';
    export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,async call(mode){
      let getters=0, inspections=0;
      const value={token:'do-not-leak', safe:'ok', [inspect.custom](){inspections++;throw new Error('inspection forbidden')}};
      Object.defineProperty(value,'bad',{enumerable:true,get(){getters++;throw new Error('getter forbidden')}});
      if(mode==='late'){
        let finish;
        const late=new Promise(resolve=>finish=resolve);
        const result=await ctx.observe.run('work',{},async operation=>{operation.event('stage');setTimeout(()=>{for(let i=0;i<100;i++){operation.event('late',value);operation.result(value)}finish()},10);return 17});
        await late; return {result,getters,inspections};
      }
      const send=parentPort.postMessage.bind(parentPort);
      if(mode==='transport')parentPort.postMessage=message=>{if(message.type==='log')throw new Error('log IPC unavailable');return send(message)};
      try{for(let i=0;i<1000;i++)ctx.logger('fixture').info('token=do-not-leak %s %o','x'.repeat(10000),value);return {result:17,getters,inspections}}
      finally{parentPort.postMessage=send}
    }})`)
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 3000)
  try {
    checkpoint.deepEqual(await worker.invoke('call', ['late']), { result: 17, getters: 0, inspections: 0 })
    checkpoint.equal(worker.observation.queued, 0)
    checkpoint.ok(worker.observation.dropped >= 200)
    checkpoint.deepEqual(await worker.invoke('call', ['flood']), { result: 17, getters: 0, inspections: 0 })
    checkpoint.ok(worker.observation.inFlight <= 4)
    checkpoint.ok(worker.observation.dropped >= 1196)
    checkpoint.deepEqual(await worker.invoke('call', ['transport']), { result: 17, getters: 0, inspections: 0 })
    checkpoint.ok(worker.observation.failed > 0)
    checkpoint.equal(await worker.invoke('health'), true)
    await logs.flush()
    const lines = (await readFile(join(root, 'logs/worker-log/current.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const forwarded = lines.filter(record => record.pluginId === 'observed')
    checkpoint.ok(forwarded.length > 0 && forwarded.length <= 4)
    checkpoint.ok(forwarded.every(record => record.message.length <= 4096 && !record.message.includes('do-not-leak')))
  } finally { await worker.dispose(); await telemetry.shutdown(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Worker explicit collection off skips observation IPC and preserves operation scope', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-collection-off-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `import {parentPort} from 'node:worker_threads';
    let reports=0, calls=0; const send=parentPort.postMessage.bind(parentPort);
    parentPort.postMessage=message=>{if(message.type.startsWith('observe-'))reports++;return send(message)};
    export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call:()=>ctx.observe.run('work',{'operation.id':'fixed'},async operation=>{
      calls++; operation.event('stage'); operation.result({value:7}); ctx.observe.event('standalone');
      const nested=await ctx.observe.run('nested',{},scope=>scope.id);
      return {calls,reports,id:operation.id,nested,header:ctx.observe.headers()['x-icode-operation-id'],enabled:ctx.observe.enabled};
    })})`)
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'worker-off', enabled: false, emit() { checkpoint.fail('unexpected evidence') } })
  telemetry.provide(context)
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  try {
    for (let calls = 1; calls <= 2; calls++) checkpoint.deepEqual(await worker.invoke('call'), { calls, reports: 0, id: 'fixed', nested: 'fixed', header: 'fixed', enabled: false })
  } finally { await worker.dispose(); await telemetry.shutdown(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Worker synchronous observation preserves immediate results and throws before replaying real evidence', { category: 'trace-contract', reason: 'The isolated ObserveService must preserve synchronous semantics and deliver lifecycle evidence through its existing IPC path.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const { waitForTraceOperation } = await import('../../../../engineering/testing/trace.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-sync-observe-'))
  const context = new Context()
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'worker-sync', record: record => records.push(record) })
  telemetry.provide(context)
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call(){
    let calls=0; const original=new Error('sync business failure'); const expected={value:42};
    const value=ctx.observe.runSync('worker.sync.ok',{},op=>{calls++;op.event('worker.sync.saved');return expected});
    let sameError=false; try {ctx.observe.runSync('worker.sync.error',{},()=>{calls++;throw original})}catch(error){sameError=error===original}
    return {sameValue:value===expected,sameError,calls};
  }})`)
  let worker: Awaited<ReturnType<typeof IsolatedPlugin.start>> | undefined
  try {
    worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
    checkpoint.deepEqual(await worker.invoke('call'), { sameValue: true, sameError: true, calls: 2 })
    await waitForTraceOperation(() => records, { name: 'worker.sync.ok', status: 'ok' })
    await waitForTraceOperation(() => records, { name: 'worker.sync.error', status: 'error' })
  } finally { await worker?.dispose(); await telemetry.shutdown(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('A host callback that throws or returns an unclonable value fails that call without failing the plugin', { category: 'trace-contract', reason: 'The Worker message bridge must turn a host-side throw and a structured-clone rejection into that call\'s error instead of an uncaught host exception.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-host-failure-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,async call(input,callPlugin){
    try { return { value: await callPlugin('peer', input) } } catch (error) { return { failed: error.message } }
  }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  try {
    checkpoint.deepEqual(await worker.invoke('call', ['request'], { callPlugin: () => { throw new Error('host handler threw') } }), { failed: 'host handler threw' })
    const unclonable = await worker.invoke('call', ['request'], { callPlugin: async () => ({ handler: () => true }) }) as { failed: string }
    checkpoint.match(unclonable.failed, /could not be posted to its Worker/)
    checkpoint.equal(worker.healthy(), true)
    checkpoint.equal(await worker.invoke('health'), true)
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('A Worker request whose arguments cannot be cloned fails alone and leaves no killing timer', { category: 'trace-contract', reason: 'An argument structured clone rejects must reject that call without leaving a pending entry whose deadline later terminates a healthy Worker.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-request-post-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call:()=>7})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  try {
    const failure = await worker.invoke('call', [() => true], {}, {}, { timeoutMs: 40 }).then(() => undefined, (error: Error) => error)
    checkpoint.match(failure?.message ?? '', /could not be posted to its Worker/)
    await new Promise(resolve => setTimeout(resolve, 150))
    checkpoint.equal(worker.healthy(), true)
    checkpoint.equal(await worker.invoke('health'), true)
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('An invalid Worker message fails that plugin and terminates its Worker instead of escaping into the host process', { category: 'trace-contract', reason: 'The bridge boundary must attribute malformed plugin traffic to the plugin and stop the Worker with it; an escaped throw inside the message listener would end the Core process, and a failed Worker that keeps running would retain timers and background work until an explicit dispose.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-invalid-message-'))
  const file = join(root, 'fixture.mjs')
  const ticks = join(root, 'ticks')
  await writeFile(file, `import { parentPort } from 'node:worker_threads'; import { appendFileSync } from 'node:fs';
    setInterval(() => appendFileSync(${JSON.stringify(ticks)}, 'x'), 5);
    export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call(mode){
      if (mode === 'invalid') { parentPort.postMessage(null); return 'posted' }
      return 'ok'
    }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  const tickCount = () => readFile(ticks, 'utf8').then(text => text.length, () => 0)
  try {
    const deadline = Date.now() + 3_000
    while (await tickCount() === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.ok(await tickCount() > 0, 'the fixture timer runs before the failure')
    const failure = await worker.invoke('call', ['invalid']).then(() => undefined, (error: Error) => error)
    checkpoint.match(failure?.message ?? '', /invalid Worker message/)
    checkpoint.equal(worker.healthy(), false)
    checkpoint.match(worker.error() ?? '', /invalid Worker message/)
    const stopped = await worker.invoke('health').then(() => undefined, (error: Error) => error)
    checkpoint.equal(stopped?.message, worker.error(), 'a failed plugin rejects later calls with its own failure')
    const ticksAtFailure = await tickCount()
    checkpoint.ok(ticksAtFailure > 0)
    await new Promise(resolve => setTimeout(resolve, 100))
    checkpoint.equal(await tickCount(), ticksAtFailure, 'the failed Worker no longer executes its timers')
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Cancelling a Worker request aborts the host call it already dispatched', { category: 'trace-contract', reason: 'The request-level cancellation must reach in-flight callPlugin work on the host instead of only rejecting the Worker wait, so a cancelled request cannot leave host-side work running as if it completed.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-host-cancel-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,async call(mode,callPlugin){
    if (mode !== 'peer') return 'ok'
    try { return { value: await callPlugin('peer', {}) } } catch (error) { return { failed: error.message } }
  }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  try {
    let aborted = false
    let started!: () => void
    const hostCallStarted = new Promise<void>(resolve => { started = resolve })
    const controller = new AbortController()
    const cancelled = worker.invoke('call', ['peer'], {
      callPlugin: (_target, _input, _headers, signal) => new Promise((_resolve, reject) => {
        started()
        signal?.addEventListener('abort', () => {
          aborted = true
          reject(Object.assign(new Error('host call cancelled'), { name: 'AbortError' }))
        }, { once: true })
      }),
    }, {}, { signal: controller.signal })
    await hostCallStarted
    controller.abort()
    const failure = await cancelled.then(() => undefined, (error: Error) => error)
    checkpoint.match(failure?.message ?? '', /call cancelled/)
    checkpoint.equal(aborted, true, 'the host call observes the request cancellation')
    checkpoint.equal(worker.healthy(), true, 'the cancelled request does not fail the plugin')
    checkpoint.equal(await worker.invoke('health'), true)
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('A side-effectful cancellation rejects only after its Worker terminated', { category: 'trace-contract', reason: 'A terminateOnCancel host dispatch must not return while the Worker can still execute side effects; the caller observes the failure only after termination settled.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-terminate-cancel-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call(mode){
    if (mode !== 'block') return 'ok'
    const started = Date.now()
    while (Date.now() - started < 1000) { /* keep the Worker executing until terminated */ }
    return 'late'
  }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  try {
    const started = Date.now()
    const failure = await worker.invoke('call', ['block'], {}, {}, { timeoutMs: 50, terminateOnCancel: true })
      .then(() => undefined, (error: Error) => error)
    checkpoint.match(failure?.message ?? '', /timed out after 50ms/)
    checkpoint.ok(Date.now() - started < 2_000, 'termination is bounded instead of waiting for the Worker loop')
    checkpoint.match(worker.error() ?? '', /Worker terminated/, 'the caller is answered only after termination settled')
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('A Worker termination failure stays observable and rejects the side-effectful caller', { category: 'trace-contract', reason: 'TerminateOnCancel must report a real termination failure with both causes instead of returning the original timeout as if the Worker stopped.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const { Worker } = await import('node:worker_threads')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-terminate-failure-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call(mode){
    if (mode !== 'block') return 'ok'
    const started = Date.now()
    while (Date.now() - started < 1000) { /* keep the Worker executing until terminated */ }
    return 'late'
  }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  const nativeTerminate = Worker.prototype.terminate
  let target: Worker | undefined
  Worker.prototype.terminate = function (this: Worker) {
    target = this
    return Promise.reject(new Error('terminate syscall failed'))
  }
  try {
    const failure = await worker.invoke('call', ['block'], {}, {}, { timeoutMs: 50, terminateOnCancel: true })
      .then(() => undefined, (error: Error) => error)
    checkpoint.ok(target, 'the cancellation attempted to terminate the Worker')
    checkpoint.ok(failure instanceof AggregateError, 'the caller observes both the cancellation and termination failure')
    checkpoint.match(failure?.message ?? '', /timed out after 50ms; Worker terminated; Worker termination failed: terminate syscall failed/)
    checkpoint.match(worker.error() ?? '', /terminate syscall failed/, 'the plugin failure preserves the termination cause')
    checkpoint.equal(worker.healthy(), false)
    checkpoint.equal(worker.needsRecovery(), false, 'failed termination must not authorize recovery')
  } finally {
    Worker.prototype.terminate = nativeTerminate
    if (target) await nativeTerminate.call(target)
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a background settlement failure still stops the real Worker and reports both failures', { category: 'trace-contract', reason: 'A rejected execution cleanup must not skip Worker termination or turn a failed settlement into a successful cancellation.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { PluginExecution, withinPluginExecution } = await import('../../../shared/plugin-isolation/execution.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-settlement-failure-')), file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call(){const start=Date.now();while(Date.now()-start<1000){};return true}})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'startup'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1_000, 1_000)
  const native = (worker as unknown as { worker: import('node:worker_threads').Worker }).worker
  let exited = false
  native.once('exit', () => { exited = true })
  const execution = new PluginExecution(Date.now() + 5_000, { key: 'settlement-fault', assertCurrent: async () => {} }, new AbortController().signal)
  execution.onFinish({}, async () => { throw new Error('fixture database settlement failure') })
  try {
    checkpoint.equal(await withinPluginExecution(execution, () => worker.invoke('health')), true)
    const failure = await worker.invoke('call', [], {}, {}, { timeoutMs: 50, terminateOnCancel: true }).then(() => undefined, error => error as Error)
    checkpoint.ok(failure instanceof AggregateError)
    checkpoint.equal(exited, true, 'termination actually completed despite the settlement failure')
    checkpoint.equal(worker.needsRecovery(), false, 'failed settlement must not authorize recovery')
    checkpoint.match(failure?.message ?? '', /Worker stopped.*settlement/)
    await checkpoint.rejects(execution.finish(), /settlement failed/)
  } finally { await native.terminate(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('A liveness termination failure is recorded instead of escaping as an unhandled rejection', { category: 'trace-contract', reason: 'The background termination after two unanswered liveness probes is fire-and-forget; its rejection must remain observable and cannot become an unhandled host rejection.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const { Worker } = await import('node:worker_threads')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-grace-terminate-failure-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call(mode){
    if (mode === 'hang') { while(true) {} } return 'ok'
  }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  const nativeTerminate = Worker.prototype.terminate
  let target: Worker | undefined
  Worker.prototype.terminate = function (this: Worker) {
    target = this
    return Promise.reject(new Error('grace terminate syscall failed'))
  }
  try {
    const failure = await worker.invoke('call', ['hang'], {}, {}, { timeoutMs: 50 })
      .then(() => undefined, (error: Error) => error)
    checkpoint.match(failure?.message ?? '', /timed out after 50ms/)
    const observed = await eventually(() => worker.error(), Boolean, 3_000)
    checkpoint.match(observed ?? '', /grace terminate syscall failed/)
    checkpoint.match(observed ?? '', /Worker termination failed/)
  } finally {
    Worker.prototype.terminate = nativeTerminate
    if (target) await nativeTerminate.call(target)
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('A forced termination exposes its failure while the Worker termination is still settling', { category: 'trace-contract', reason: 'A plugin marked stopped by a forced termination must also expose why it is failing immediately, not only after worker.terminate resolves.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const { Worker } = await import('node:worker_threads')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-termination-window-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call(mode){
    if (mode === 'hang') { while(true) {} } return 'ok'
  }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  const nativeTerminate = Worker.prototype.terminate
  let release: (() => void) | undefined
  let target: Worker | undefined
  Worker.prototype.terminate = function (this: Worker) {
    target = this
    return new Promise<number>(resolve => { release = () => resolve(0) })
  }
  try {
    const failed = worker.invoke('call', ['hang'], {}, {}, { timeoutMs: 50 })
      .then(() => undefined, (error: Error) => error)
    const observed = await eventually(() => worker.error(), Boolean, 3_000)
    checkpoint.match(observed ?? '', /Worker did not respond to 2 liveness probes \(1000ms each\)/)
    checkpoint.equal(worker.healthy(), false, 'a forced termination is not healthy while it settles')
    release?.()
    const failure = await failed
    checkpoint.match(failure?.message ?? '', /timed out after 50ms/)
  } finally {
    Worker.prototype.terminate = nativeTerminate
    release?.()
    await new Promise(resolve => setImmediate(resolve))
    if (target) await nativeTerminate.call(target)
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const mode of ['buffered', 'observation'] as const) {
  caseTest(`Startup rejects and terminates its Worker when ${mode === 'buffered' ? 'a buffered message' : 'the ready observation'} throws`, {
    category: 'trace-contract',
    reason: 'Startup ownership must not commit before buffered replay and ready evidence succeed; a throw in either step must reject startup and terminate the Worker instead of leaving both pending.',
  }, async () => {
    const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
    const { pathToFileURL } = await import('node:url')
    const { Worker } = await import('node:worker_threads')
    const root = await mkdtemp(join(tmpdir(), `icode-worker-startup-${mode}-`))
    const file = join(root, 'fixture.mjs')
    await writeFile(file, mode === 'buffered'
      ? `import { parentPort } from 'node:worker_threads';
        export const version='1.0.0'; export default ctx=>{ parentPort.postMessage(42); ctx.provide('observed',{version,health:()=>true,call:()=>true}) }`
      : `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call:()=>true})`)
    const context = new Context()
    const adapter = createPluginIsolationObservation(context)
    const observation: import('../../../shared/plugin-contracts/isolation-observation.js').PluginIsolationObservation = mode === 'observation' ? {
      ...adapter,
      startup(identity, body) {
        return adapter.startup(identity, scope => body({
          id: scope.id,
          ...(scope.traceId === undefined ? {} : { traceId: scope.traceId }),
          event(name, attributes, sourceAt) {
            if (name === 'worker.startup.ready') throw new Error('ready observation failed')
            scope.event(name, attributes, sourceAt)
          },
          result(attributes) { scope.result(attributes) },
        }))
      },
    } : adapter
    const nativeTerminate = Worker.prototype.terminate
    let terminations = 0
    Worker.prototype.terminate = function (this: Worker) {
      terminations++
      return nativeTerminate.call(this)
    }
    try {
      const outcome = await Promise.race([
        IsolatedPlugin.start(context, { observation, journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
          .then(() => undefined, (error: Error) => error),
        new Promise<Error>(resolve => setTimeout(() => resolve(new Error('startup did not settle')), 3_000)),
      ])
      checkpoint.match(outcome?.message ?? '', mode === 'buffered' ? /invalid Worker message/ : /ready observation failed/)
      checkpoint.equal(terminations, 1, 'startup failure terminates the Worker')
    } finally {
      Worker.prototype.terminate = nativeTerminate
      await context.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}

caseTest('A timed-out call leaves a responsive Worker and its outstanding host call alive', { category: 'trace-contract', reason: 'A call deadline only ends the wait; an unresolved host call is not evidence that the Worker message loop is blocked.' }, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-cancel-'))
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; const late = Promise.withResolvers()
  export default ctx=>ctx.provide('observed',{version,health:()=>true,async call(mode,callPlugin){
    if (mode === 'late') return late.promise
    if (mode !== 'peer') return 'ok'
    await callPlugin('peer', {})
    try { await callPlugin('peer', {}); late.resolve('unexpected') } catch (error) { late.resolve(error.code) }
  }})`)
  const context = new Context()
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  try {
    let signal: AbortSignal | undefined
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const cancelled = worker.invoke('call', ['peer'], { callPlugin: (_target, _input, _headers, cancellation) => { signal = cancellation; return pending } }, {}, { timeoutMs: 100 })
    checkpoint.equal(await worker.invoke('call', ['sibling']), 'ok', 'a pending call does not hold the same plugin')
    const failure = await cancelled.then(() => undefined, (error: Error) => error)
    checkpoint.match(failure?.message ?? '', /call timed out after 100ms/)
    checkpoint.equal(signal?.aborted, false, 'ordinary timeout does not abort dispatched work')
    await new Promise(resolve => setTimeout(resolve, 2200))
    checkpoint.equal(worker.error(), undefined)
    checkpoint.equal(worker.healthy(), true)
    checkpoint.equal(await worker.invoke('health'), true)
    release()
    checkpoint.equal(await worker.invoke('call', ['late']), 'plugin-call-context-ended')
    checkpoint.equal(await worker.invoke('call', ['sibling']), 'ok')
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

for (const kind of ['client', 'server'] as const) caseTest(`${kind} ordinary timeouts preserve long-running tasks and rebuild only an unresponsive Worker`, {
  category: 'unit', reason: 'Controlled request deadlines on real client and server Workers separate expired caller waits from business duration and message-loop liveness; recovery never replays failed inputs.', timeout: 15000,
}, async t => {
  const expire = holdTimeout(t, 150)
  const root = await mkdtemp(join(tmpdir(), `icode-${kind}-recovery-`))
  const { context } = observedTestContext(`${kind}-recovery`)
  const id = 'recoverable'
  const source = `import { appendFileSync, existsSync } from 'node:fs';
    import { threadId } from 'node:worker_threads';
    export const version='1.0.0'; export default ctx => {
      const record = value => appendFileSync(${JSON.stringify(join(root, 'calls'))}, value+'\\n');
      let finish;
      record('start'); if(existsSync(${JSON.stringify(join(root, 'reject-start'))})) throw new Error('recovery initialization rejected');
      ctx.provide('${id}', {version,health:()=>true,async call(input) {
        return ctx.observe.run('fixture.call', {}, async () => {
        record(input.action);
        if(input.action==='fail') throw new Error('business refusal');
        if(input.action==='hang') { while(true) {} }
        if(input.action==='pending') return new Promise(()=>{});
        if(input.action==='slow') { await new Promise(resolve=>{finish=resolve}); record('completed'); return 'late result' }
        if(input.action==='finish') { finish(); return 'finish acknowledged' }
        return threadId;
        });
      }});
    }`
  const client = kind === 'client' ? new BundleHost(context, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 2000, undefined, undefined, 150) : undefined
  const server = kind === 'server' ? new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, keys.publicKey, 2000, 150, 2000) : undefined
  const host = (client ?? server)!
  const calls = async () => (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n')
  const expectTimeout = async (action: string, whilePending?: () => Promise<void>) => {
    const previous = (await calls()).filter(value => value === action).length
    const rejected = checkpoint.rejects(host.call(id, { action }), { name: 'TimeoutError' })
    await waitFor(async () => (await calls()).filter(value => value === action).length, count => count === previous + 1, `${kind} ${action} reached the Worker`, 3000)
    await whilePending?.()
    checkpoint.equal(expire.pending(), 1, 'only the intended request remains waiting for its deadline')
    await expire()
    await rejected
  }
  try {
    if (client) {
      const directory = join(root, 'source'); await mkdir(directory)
      const manifest = { id, version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs' }
      await Promise.all([writeFile(join(directory, 'business.mjs'), source), writeFile(join(directory, 'contract.mjs'), 'export {}'), writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))])
      await client.restore(); await client.apply(manifest, directory)
    } else {
      const bytes = Buffer.from(JSON.stringify({ componentId: id, featureId: id, version: '1.0.0', hostApi: 'server-v2', entry: 'business.mjs', contract: 'contract.mjs', files: { 'business.mjs': source, 'contract.mjs': 'export {}' } }))
      const digest = sha256(bytes)
      await server!.apply({ componentId: id, version: '1.0.0', type: 'feature', hostApi: 'server-v2', artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, id, '1.0.0', digest), publisher: 'test' }, bytes)
    }
    const first = await host.call(id, { action: 'ping' })
    const before = client ? JSON.stringify(client.installed()) : JSON.stringify(server!.components(false).map(item => item.installation))
    await expectTimeout('slow', async () => {
      checkpoint.equal(await host.call(id, { action: 'ping' }), first, 'another call remains usable while the slow call waits')
    })
    checkpoint.equal((await calls()).includes('completed'), false, 'the caller fails before the long task completes')
    await expectTimeout('pending')
    await new Promise(resolve => setTimeout(resolve, 2200))
    checkpoint.equal(host.components().find(item => item.id === id)?.health, 'healthy', 'both an ordinary long task and an unresolved Promise survive the liveness window')
    checkpoint.equal(await host.call(id, { action: 'ping' }), first, 'ordinary timeout retains the same Worker')
    await checkpoint.rejects(host.call(id, { action: 'fail' }), /business refusal/)
    checkpoint.equal(await host.call(id, { action: 'ping' }), first, 'business errors do not trigger recovery')
    checkpoint.equal(await host.call(id, { action: 'finish' }), 'finish acknowledged', 'a late result cannot answer a new request')
    checkpoint.equal((await calls()).filter(value => value === 'completed').length, 1)
    checkpoint.equal((await calls()).filter(value => value === 'slow').length, 1, 'the timed-out task was not replayed')
    await expectTimeout('hang')
    await eventually(() => host.components().find(item => item.id === id)?.health, value => value === 'critical')
    const recovered = await Promise.all(Array.from({ length: 5 }, () => host.call(id, { action: 'ping' })))
    checkpoint.notEqual(recovered[0], first)
    checkpoint.ok(recovered.every(value => value === recovered[0]), 'concurrent new requests share one rebuilt Worker')
    checkpoint.equal((await calls()).filter(value => value === 'start').length, 2)
    checkpoint.equal((await calls()).filter(value => value === 'hang').length, 1, 'the failed request is never replayed')
    checkpoint.equal(host.components().find(item => item.id === id)?.health, 'healthy')
    checkpoint.equal(client ? JSON.stringify(client.installed()) : JSON.stringify(server!.components(false).map(item => item.installation)), before, 'recovery does not change installation or rollback state')

    if (client) {
      for (const cancellation of ['deadline', 'abort'] as const) {
        const previous = await client.call(id, { action: 'ping' })
        const controller = new AbortController()
        const pending = client.call(id, { action: 'pending' }, undefined, {
          terminateOnCancel: true, timeoutMs: cancellation === 'deadline' ? 150 : 3000, signal: controller.signal,
        })
        const rejected = checkpoint.rejects(pending, { name: cancellation === 'deadline' ? 'TimeoutError' : 'AbortError' })
        if (cancellation === 'deadline') {
          await waitFor(async () => (await calls()).filter(value => value === 'pending').length, count => count === 2, 'controlled cancellation reached the Worker', 3000)
          checkpoint.equal(expire.pending(), 1)
          await expire()
        } else {
          await client.call(id, { action: 'ping' })
          checkpoint.equal((await calls()).filter(value => value === 'pending').length, 3, 'the request reached the Worker before cancellation')
          controller.abort()
        }
        await rejected
        checkpoint.equal(client.components().find(item => item.id === id)?.health, 'critical')
        const fresh = await Promise.all(Array.from({ length: 5 }, () => client.call(id, { action: 'ping' })))
        checkpoint.notEqual(fresh[0], previous, 'controlled cancellation replaces the stopped Worker')
        checkpoint.ok(fresh.every(value => value === fresh[0]), 'concurrent requests share the replacement')
        checkpoint.equal((await calls()).filter(value => value === 'start').length, cancellation === 'deadline' ? 3 : 4)
        checkpoint.equal((await calls()).filter(value => value === 'pending').length, cancellation === 'deadline' ? 2 : 3, 'cancelled requests are never replayed')
        checkpoint.equal(client.components().find(item => item.id === id)?.health, 'healthy')
        checkpoint.equal(JSON.stringify(client.installed()), before, 'controlled recovery preserves installation state')
      }
    }

    await writeFile(join(root, 'reject-start'), 'reject')
    await expectTimeout('hang')
    await eventually(() => host.components().find(item => item.id === id)?.health, value => value === 'critical')
    for (let attempt = 0; attempt < 2; attempt++) await checkpoint.rejects(host.call(id, { action: 'ping' }), /recovery initialization rejected/)
    checkpoint.equal((await calls()).filter(value => value === 'start').length, client ? 5 : 3, 'failed recovery is attempted once per terminated instance')
    checkpoint.equal((await calls()).filter(value => value === 'hang').length, 2)
    if (client) {
      await client.disable(id)
      await checkpoint.rejects(client.call(id, { action: 'ping' }), /not loaded/)
      checkpoint.equal((await calls()).filter(value => value === 'start').length, 5, 'disabled plugins are not revived')
    }
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('disposing during cancellation settles the pending caller without scheduling recovery', {
  category: 'unit', reason: 'A cancelled request still awaiting its handler must be rejected when shutdown terminates the Worker, rather than losing its cancellation timer and hanging forever.', timeout: 5000,
}, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-cancel-dispose-'))
  const context = new Context()
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call:()=>new Promise(()=>{})})`)
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: root, componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  try {
    const controller = new AbortController()
    const rejected = checkpoint.rejects(worker.invoke('call', [], {}, {}, { signal: controller.signal }), { name: 'AbortError' })
    controller.abort()
    await worker.dispose()
    await rejected
    checkpoint.equal(worker.needsRecovery(), false, 'shutdown does not authorize revival')
  } finally { await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

for (const kind of ['client', 'server'] as const) caseTest(`${kind} shutdown waits for recovery and refuses the waiting new request`, {
  category: 'unit', reason: 'Recovery uses the same lifecycle serialization as shutdown; a new request cannot escape into a closing host or leave a revived Worker behind.', timeout: 6000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-recovery-close-'))
  const { context } = observedTestContext('worker-recovery-close')
  let started!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  let starts = 0
  const observation = () => {
    const adapter = createPluginIsolationObservation(context)
    return { ...adapter, startup: (async (options, work) => {
      if (++starts === 2) { started(); await held }
      return adapter.startup(options, work)
    }) as typeof adapter.startup }
  }
  const client = kind === 'client' ? new BundleHost(context, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), observation, 2000, undefined, undefined, 50) : undefined
  const server = kind === 'server' ? new ServerBundleHost(context, createServerInstallationServices(root), observation, keys.publicKey, 2000, 50, 2000) : undefined
  const host = (client ?? server)!
  try {
    if (client) {
      await client.restore()
      const value = await clientArtifact(root, 'blocked', '1.0.0', 'call-loop')
      await client.apply(value.manifest, value.directory)
    } else {
      const value = serverArtifact('blocked', '1.0.0', 'call-loop')
      await server!.apply(value.release, value.bytes)
    }
    await checkpoint.rejects(host.call('blocked', {}), { name: 'TimeoutError' })
    await eventually(() => host.components().find(item => item.id === 'blocked')?.health, value => value === 'critical')
    const rejected = checkpoint.rejects(host.call('blocked', {}), /closing/)
    await entered
    const closing = host.close()
    release()
    await rejected; await closing
    checkpoint.equal(starts, 2)
    await checkpoint.rejects(host.call('blocked', {}), /closing/)
    checkpoint.equal(client ? client.loaded.size : server!.components().length, 0)
  } finally { release(); await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('one missed liveness probe does not terminate a Worker that answers the fresh probe', {
  category: 'unit', reason: 'A delayed first probe is not sufficient evidence of failure: the real Worker gets a fresh response window while the timed-out business call remains pending.', timeout: 6000,
}, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const { Worker } = await import('node:worker_threads')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-fresh-probe-'))
  const context = new Context()
  const file = join(root, 'fixture.mjs')
  await writeFile(file, `export const version='1.0.0'; export default ctx=>ctx.provide('observed',{version,health:()=>true,call:()=>new Promise(()=>{})})`)
  const worker = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: root, componentId: 'observed', version: '1.0.0', moduleUrl: pathToFileURL(file).href }, 1000, 1000)
  const nativePost = Worker.prototype.postMessage
  const probes: number[] = []
  Worker.prototype.postMessage = function (message, ...args) {
    if (message.type === 'ping') {
      probes.push(message.id)
      if (probes.length === 1) return
    }
    return nativePost.call(this, message, ...args)
  }
  try {
    await Promise.all(Array.from({ length: 5 }, () => checkpoint.rejects(worker.invoke('call', [], {}, {}, { timeoutMs: 50 }), { name: 'TimeoutError' })))
    await eventually(() => probes.length, count => count === 2)
    checkpoint.notEqual(probes[0], probes[1], 'confirmation uses a new probe identity')
    checkpoint.equal(await worker.invoke('health'), true)
    await new Promise(resolve => setTimeout(resolve, 1200))
    checkpoint.equal(probes.length, 2, 'concurrent timeouts share a single probe sequence')
    checkpoint.equal(worker.healthy(), true)
    checkpoint.equal(worker.needsRecovery(), false)
  } finally {
    Worker.prototype.postMessage = nativePost
    await worker.dispose(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('UI module validation rejects mismatches and never imports ui.js into the long-lived business Worker isolate', {
  category: 'unit',
  reason: 'Verifies that ui.version and ui.uiApi are still strictly checked while keeping frontend UI modules out of the long-lived business Worker isolate.',
  timeout: 10_000,
}, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-ui-isolation-'))
  const context = new Context()
  const uiThreadsLog = join(root, 'ui-threads.log')
  const businessFile = join(root, 'business.mjs')
  const uiFile = join(root, 'ui.mjs')
  await writeFile(businessFile, `
    import { threadId } from 'node:worker_threads'
    export const version = '1.0.0'
    export default ctx => ctx.provide('ui-isolated', {
      version,
      health: () => true,
      call: () => ({ threadId, uiLoadedInBusinessWorker: Boolean(globalThis.__uiModuleLoaded) }),
    })
  `)
  let uiCase = 0
  const startOptions = () => ({
    observation: createPluginIsolationObservation(context),
    journalDirectory: join(root, 'logs'),
    componentId: 'ui-isolated',
    version: '1.0.0',
    moduleUrl: pathToFileURL(businessFile).href,
    uiUrl: `${pathToFileURL(uiFile).href}?case=${++uiCase}`,
    uiApi: '2',
  })
  let worker: Awaited<ReturnType<typeof IsolatedPlugin.start>> | undefined
  try {
    await writeFile(uiFile, `export const version = '2.0.0'; export const uiApi = '2'`)
    await checkpoint.rejects(IsolatedPlugin.start(context, startOptions(), 5000, 5000), /UI module version must match/)

    await writeFile(uiFile, `export const version = '1.0.0'; export const uiApi = '999'`)
    await checkpoint.rejects(IsolatedPlugin.start(context, startOptions(), 5000, 5000), /UI module API must match/)

    await writeFile(uiFile, `throw new Error('ui evaluation failed'); export const version = '1.0.0'; export const uiApi = '2'`)
    await checkpoint.rejects(IsolatedPlugin.start(context, startOptions(), 5000, 5000), /ui evaluation failed/)

    await writeFile(uiFile, `
      import { appendFileSync } from 'node:fs'
      import { threadId } from 'node:worker_threads'
      globalThis.__uiModuleLoaded = true
      appendFileSync(${JSON.stringify(uiThreadsLog)}, String(threadId) + '\\n')
      export const version = '1.0.0'
      export const uiApi = '2'
    `)
    worker = await IsolatedPlugin.start(context, startOptions(), 5000, 5000)
    const state = await worker.invoke('call') as { threadId: number; uiLoadedInBusinessWorker: boolean }
    const uiThreads = (await readFile(uiThreadsLog, 'utf8')).trim().split('\n').map(Number)
    checkpoint.equal(state.uiLoadedInBusinessWorker, false, 'business Worker isolate must not import ui.js')
    checkpoint.equal(uiThreads.length, 1, 'ui.js is evaluated once in the short-lived validation Worker')
    checkpoint.notEqual(uiThreads[0], state.threadId, 'UI validation Worker and long-lived business Worker must be distinct isolates')
  } finally {
    await worker?.dispose()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

for (const failure of ['mismatch', 'timeout', 'exit'] as const) flowTest(`failed UI validation short-circuits business Worker startup on ${failure}`, { category: 'business', timeout: 8000 }, async flow => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const { createConnection } = await import('node:net')
  const root = await mkdtemp(join(tmpdir(), `icode-worker-ui-failure-${failure}-`))
  const context = new Context()
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: `ui-validation-${failure}`, enabled: false, emit() {} })
  telemetry.provide(context)
  const businessMarker = join(root, 'business-evaluated')
  const businessFile = join(root, 'business.mjs')
  const uiFile = join(root, 'ui.mjs')
  await writeFile(businessFile, `
    import { writeFileSync } from 'node:fs'
    writeFileSync(${JSON.stringify(businessMarker)}, 'evaluated')
    export const version = '1.0.0'
    export default ctx => ctx.provide('ui-failed', { version, health: () => true, call: () => true })
  `)
  const uiSource = failure === 'mismatch'
    ? `export const version = '2.0.0'; export const uiApi = '2'`
    : failure === 'timeout'
      ? `import { createServer } from 'node:net'; import { writeFile } from 'node:fs/promises';
         const socket = createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
         await writeFile(${JSON.stringify(join(root, 'ui-port'))}, String(socket.address().port));
         await new Promise(() => {});`
      : `process.exit(1)`
  await writeFile(uiFile, uiSource)
  const reason = failure === 'mismatch' ? 'startup-error' : failure === 'timeout' ? 'timeout' : 'worker-exit'
  const cleanup = failure === 'mismatch' ? 'complete' : 'not-reported'
  const loadJournal = async () => {
    const directory = join(root, 'logs/worker-operations')
    records.push(...(await Promise.all((await readdir(directory)).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
  }
  const operation = bindObservedOperation(flow, () => records, {
    name: 'worker.startup',
    componentId: 'plugin-host',
    terminal: 'error',
    checkpoints: failure === 'exit'
      ? { rejected: { event: 'worker.startup.rejected', attributes: { reason, cleanup } } }
      : {
          rejected: { event: 'worker.startup.rejected', attributes: { reason, cleanup } },
          terminated: { event: 'worker.startup.terminated', attributes: { reason, cleanup } },
        },
  })
  const expectedError = failure === 'mismatch'
    ? /UI module version must match/
    : failure === 'timeout'
      ? /UI validation timed out after 400ms/
      : /UI validation worker exited with code 1/
  try {
    await operation.checkpoint('rejected', async (assert: Assertions) => {
      await assert.rejects(operation.run(() => IsolatedPlugin.start(context, {
        observation: createPluginIsolationObservation(context),
        journalDirectory: join(root, 'logs/worker-operations'),
        componentId: 'ui-failed',
        version: '1.0.0',
        moduleUrl: pathToFileURL(businessFile).href,
        uiUrl: pathToFileURL(uiFile).href,
        uiApi: '2',
      }, failure === 'timeout' ? 400 : 3000, 1000)), expectedError)
      if (failure === 'exit') {
        await assert.rejects(readFile(businessMarker), { code: 'ENOENT' })
        await loadJournal()
      }
    })
    if (failure !== 'exit') {
      await operation.checkpoint('terminated', async (assert: Assertions) => {
        await assert.rejects(readFile(businessMarker), { code: 'ENOENT' })
        if (failure === 'timeout') {
          const port = Number(await readFile(join(root, 'ui-port'), 'utf8'))
          const code = await new Promise<string | undefined>((resolve, reject) => {
            const socket = createConnection({ host: '127.0.0.1', port })
            socket.once('connect', () => { socket.destroy(); reject(new Error('timed-out UI validation Worker still owns its listening socket')) })
            socket.once('error', error => resolve((error as NodeJS.ErrnoException).code))
          })
          assert.equal(code, 'ECONNREFUSED', 'timed-out UI validation Worker must release its listening socket')
        }
        await loadJournal()
      })
    }
  } finally {
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('UI validation failure closes objectStorage once without masking the original validation error', {
  category: 'unit',
  reason: 'Verifies that failing UI validation releases the host-owned objectStorage target exactly once and preserves the original validation error even when close() throws.',
  timeout: 8000,
}, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-ui-storage-close-'))
  const context = new Context()
  const businessFile = join(root, 'business.mjs')
  const uiFile = join(root, 'ui.mjs')
  await writeFile(businessFile, `export const version = '1.0.0'; export default ctx => ctx.provide('ui-storage', { version, health: () => true, call: () => true })`)
  await writeFile(uiFile, `export const version = '2.0.0'; export const uiApi = '2'`)
  let closeCalls = 0
  let throwingCloseCalls = 0
  const baseStorage = {
    limits: { permissions: [] as const, maxAccessTtlSeconds: 60 },
    handle: async () => ({ ok: false as const, error: { code: 'NOT_GRANTED' as const, message: 'unused' } }),
    drain: async () => {},
  }
  try {
    await checkpoint.rejects(IsolatedPlugin.start(context, {
      observation: createPluginIsolationObservation(context),
      journalDirectory: join(root, 'logs'),
      componentId: 'ui-storage',
      version: '1.0.0',
      moduleUrl: pathToFileURL(businessFile).href,
      uiUrl: `${pathToFileURL(uiFile).href}?case=1`,
      uiApi: '2',
      objectStorage: { ...baseStorage, close() { closeCalls++ } },
    }, 3000, 1000), /UI module version must match/)
    checkpoint.equal(closeCalls, 1, 'objectStorage.close() must be invoked once on UI validation failure')

    await checkpoint.rejects(IsolatedPlugin.start(context, {
      observation: createPluginIsolationObservation(context),
      journalDirectory: join(root, 'logs'),
      componentId: 'ui-storage',
      version: '1.0.0',
      moduleUrl: pathToFileURL(businessFile).href,
      uiUrl: `${pathToFileURL(uiFile).href}?case=2`,
      uiApi: '2',
      objectStorage: { ...baseStorage, close() { throwingCloseCalls++; throw new Error('storage close failed') } },
    }, 3000, 1000), /UI module version must match/)
    checkpoint.equal(throwingCloseCalls, 1, 'throwing objectStorage.close() must still run once without masking the UI validation error')
  } finally {
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('UI validation and business Worker startup emit a single ready event without false rejection records', { category: 'business', timeout: 10_000 }, async flow => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-ui-ready-contract-'))
  const context = new Context()
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'ui-startup-ready', enabled: false, emit() {} })
  telemetry.provide(context)
  const uiThreadsLog = join(root, 'ui-threads.log')
  const businessFile = join(root, 'business.mjs')
  const uiFile = join(root, 'ui.mjs')
  await writeFile(businessFile, `
    import { threadId } from 'node:worker_threads'
    export const version = '1.0.0'
    export default ctx => ctx.provide('ui-observed', {
      version,
      health: () => true,
      call: () => ({ threadId, uiLoadedInBusinessWorker: Boolean(globalThis.__uiReadyContractLoaded) }),
    })
  `)
  await writeFile(uiFile, `
    import { appendFileSync } from 'node:fs'
    import { threadId } from 'node:worker_threads'
    globalThis.__uiReadyContractLoaded = true
    appendFileSync(${JSON.stringify(uiThreadsLog)}, String(threadId) + '\\n')
    export const version = '1.0.0'
    export const uiApi = '2'
  `)
  const operation = bindObservedOperation(flow, () => records, {
    name: 'worker.startup',
    componentId: 'plugin-host',
    terminal: 'ok',
    checkpoints: {
      ready: { event: 'worker.startup.ready', attributes: { 'target.componentId': 'ui-observed', 'target.version': '1.0.0' } },
    },
  })
  let worker: Awaited<ReturnType<typeof IsolatedPlugin.start>> | undefined
  try {
    await operation.checkpoint('ready', async (assert: Assertions) => {
      worker = await operation.run(() => IsolatedPlugin.start(context, {
        observation: createPluginIsolationObservation(context),
        journalDirectory: join(root, 'logs/worker-operations'),
        componentId: 'ui-observed',
        version: '1.0.0',
        moduleUrl: pathToFileURL(businessFile).href,
        uiUrl: pathToFileURL(uiFile).href,
        uiApi: '2',
      }, 5000, 5000))
      const state = await worker.invoke('call') as { threadId: number; uiLoadedInBusinessWorker: boolean }
      const uiThreads = (await readFile(uiThreadsLog, 'utf8')).trim().split('\n').map(Number)
      assert.equal(state.uiLoadedInBusinessWorker, false, 'business Worker isolate must not import ui.js')
      assert.equal(uiThreads.length, 1, 'ui.js is evaluated once in the short-lived validation Worker')
      assert.notEqual(uiThreads[0], state.threadId, 'UI validation Worker and long-lived business Worker must be distinct isolates')
      const directory = join(root, 'logs/worker-operations')
      records.push(...(await Promise.all((await readdir(directory)).map(file => readFile(join(directory, file), 'utf8')))).flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))))
      const scoped = operation.records()
      assert.equal(scoped.filter(record => record.name === 'worker.startup.ready').length, 1, 'startup must emit exactly one worker.startup.ready event')
      assert.equal(scoped.filter(record => record.name === 'worker.startup.rejected').length, 0, 'normal UI validation termination must not emit worker.startup.rejected')
      assert.equal(scoped.filter(record => record.name === 'worker.startup.terminated').length, 0, 'normal UI validation termination must not emit worker.startup.terminated')
    })
  } finally {
    await worker?.dispose()
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Worker DisposableScope runs LIFO sequential cleanup, aggregates all errors without logger false-positives, bridges deprecated on("dispose"), and scrubs host env secrets', {
  category: 'harness',
  reason: 'Verifies Teams-native PluginContext cleanup ordering, error propagation, bounded legacy dispose bridge, and Worker environment credential isolation.',
  timeout: 15_000,
}, async () => {
  const { IsolatedPlugin } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
  const { pathToFileURL } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'icode-worker-native-scope-'))
  const context = new Context()
  const records: import('../../../../observability/telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'worker-native-scope', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const savedEnv = {
    ICODE_DATABASE_URL: process.env.ICODE_DATABASE_URL,
    ICODE_DATABASE_URL_FILE: process.env.ICODE_DATABASE_URL_FILE,
    ICODE_TEST_MYSQL_URL: process.env.ICODE_TEST_MYSQL_URL,
    ICODE_PG_URL: process.env.ICODE_PG_URL,
    ICODE_BUSINESS_TOKEN: process.env.ICODE_BUSINESS_TOKEN,
    ICODE_LOCAL_CREDENTIAL: process.env.ICODE_LOCAL_CREDENTIAL,
    ICODE_NODE_CREDENTIAL: process.env.ICODE_NODE_CREDENTIAL,
    ICODE_GITHUB_TOKEN_KEY: process.env.ICODE_GITHUB_TOKEN_KEY,
    ICODE_CODEHUB_TOKEN_KEY: process.env.ICODE_CODEHUB_TOKEN_KEY,
    ICODE_CODEHUB_ALLOWED_HOSTS: process.env.ICODE_CODEHUB_ALLOWED_HOSTS,
    ICODE_GITCODE_TOKEN_KEY: process.env.ICODE_GITCODE_TOKEN_KEY,
    ICODE_PLUGIN_TEST_SAFE: process.env.ICODE_PLUGIN_TEST_SAFE,
  }
  process.env.ICODE_DATABASE_URL = 'private-value'
  process.env.ICODE_DATABASE_URL_FILE = 'private-value'
  process.env.ICODE_TEST_MYSQL_URL = 'private-value'
  process.env.ICODE_PG_URL = 'postgres://secret-pg'
  process.env.ICODE_BUSINESS_TOKEN = 'secret-biz'
  process.env.ICODE_LOCAL_CREDENTIAL = 'secret-local'
  process.env.ICODE_NODE_CREDENTIAL = 'secret-node'
  process.env.ICODE_GITHUB_TOKEN_KEY = 'secret-gh'
  process.env.ICODE_CODEHUB_TOKEN_KEY = 'secret-codehub'
  process.env.ICODE_CODEHUB_ALLOWED_HOSTS = '*.secret-host.invalid'
  process.env.ICODE_GITCODE_TOKEN_KEY = 'secret-gitcode'
  process.env.ICODE_PLUGIN_TEST_SAFE = 'visible-safe-value'
  const lifoLog = join(root, 'lifo.log')
  const uiEnvLog = join(root, 'ui-env.json')
  try {
    const mod1 = join(root, 'lifo.mjs')
    const ui1 = join(root, 'ui1.mjs')
    await writeFile(ui1, `
      import { writeFileSync } from 'node:fs'
      writeFileSync(${JSON.stringify(uiEnvLog)}, JSON.stringify({
        ICODE_DATABASE_URL: process.env.ICODE_DATABASE_URL ?? null, ICODE_DATABASE_URL_FILE: process.env.ICODE_DATABASE_URL_FILE ?? null, ICODE_TEST_MYSQL_URL: process.env.ICODE_TEST_MYSQL_URL ?? null, pg: process.env.ICODE_PG_URL ?? null,
        biz: process.env.ICODE_BUSINESS_TOKEN ?? null,
        safe: process.env.ICODE_PLUGIN_TEST_SAFE ?? null,
      }))
      export const version = '1.0.0'
      export const uiApi = '2'
    `)
    await writeFile(mod1, `
      import { appendFile, writeFile } from 'node:fs/promises'
      export const version = '1.0.0'
      export default ctx => {
        ctx.effect(() => async () => {
          await appendFile(${JSON.stringify(lifoLog)}, 'first\\n')
        }, 'first')
        ctx.effect(() => async () => {
          await new Promise(resolve => setTimeout(resolve, 40))
          ctx.logger('lifo').error(new Error('non-fatal log during dispose'))
          await appendFile(${JSON.stringify(lifoLog)}, 'second\\n')
        }, 'second')
        ctx.on('dispose', async () => {
          await appendFile(${JSON.stringify(lifoLog)}, 'legacy-dispose\\n')
        })
        let rejectedOtherEvent = false
        try { ctx.on('other', () => {}) } catch { rejectedOtherEvent = true }
        ctx.provide('lifo-probe', {
          version,
          health: () => true,
          call: async () => ({
            rejectedOtherEvent,
            ICODE_DATABASE_URL: process.env.ICODE_DATABASE_URL ?? null, ICODE_DATABASE_URL_FILE: process.env.ICODE_DATABASE_URL_FILE ?? null, ICODE_TEST_MYSQL_URL: process.env.ICODE_TEST_MYSQL_URL ?? null, pg: process.env.ICODE_PG_URL ?? null,
            biz: process.env.ICODE_BUSINESS_TOKEN ?? null,
            local: process.env.ICODE_LOCAL_CREDENTIAL ?? null,
            node: process.env.ICODE_NODE_CREDENTIAL ?? null,
            gh: process.env.ICODE_GITHUB_TOKEN_KEY ?? null,
            codehubKey: process.env.ICODE_CODEHUB_TOKEN_KEY ?? null,
            codehubHosts: process.env.ICODE_CODEHUB_ALLOWED_HOSTS ?? null,
            gitcodeKey: process.env.ICODE_GITCODE_TOKEN_KEY ?? null,
            safe: process.env.ICODE_PLUGIN_TEST_SAFE ?? null,
          }),
        })
      }
    `)
    const w1 = await IsolatedPlugin.start(context, {
      observation: createPluginIsolationObservation(context),
      journalDirectory: join(root, 'logs1'),
      componentId: 'lifo-probe',
      version: '1.0.0',
      moduleUrl: pathToFileURL(mod1).href,
      uiUrl: pathToFileURL(ui1).href,
      uiApi: '2',
    }, 5000, 5000)
    const probed = await w1.invoke('call') as Record<string, unknown>
    checkpoint.deepEqual(probed, {
      rejectedOtherEvent: true,
      ICODE_DATABASE_URL: null, ICODE_DATABASE_URL_FILE: null, ICODE_TEST_MYSQL_URL: null, pg: null,
      biz: null,
      local: null,
      node: null,
      gh: null,
      codehubKey: null,
      codehubHosts: null,
      gitcodeKey: null,
      safe: 'visible-safe-value',
    })
    checkpoint.deepEqual(JSON.parse(await readFile(uiEnvLog, 'utf8')), { ICODE_DATABASE_URL: null, ICODE_DATABASE_URL_FILE: null, ICODE_TEST_MYSQL_URL: null, pg: null, biz: null, safe: null })
    await w1.dispose()
    checkpoint.equal(await readFile(lifoLog, 'utf8'), 'legacy-dispose\nsecond\nfirst\n')
    checkpoint.ok(records.some(r => r.name === 'plugin.deprecated.on-dispose' && r.attributes?.componentId === 'lifo-probe'))

    const mod2 = join(root, 'errors.mjs')
    await writeFile(mod2, `
      export const version = '1.0.0'
      export default ctx => {
        ctx.effect(() => () => { throw 'string-cleanup-boom' }, 'first-string-fail')
        ctx.effect(() => () => { throw new Error('second-cleanup-boom', { cause: new Error('inner-cause') }) }, 'second-error-fail')
        ctx.provide('err-probe', { version, health: () => true, call: async () => true })
      }
    `)
    const w2 = await IsolatedPlugin.start(context, {
      observation: createPluginIsolationObservation(context),
      journalDirectory: join(root, 'logs2'),
      componentId: 'err-probe',
      version: '1.0.0',
      moduleUrl: pathToFileURL(mod2).href,
    }, 5000, 5000)
    await checkpoint.rejects(
      () => w2.dispose(),
      (error: Error) => error.message.includes('second-cleanup-boom') && error.message.includes('string-cleanup-boom'),
    )

    const mod3 = join(root, 'hung-dispose.mjs')
    await writeFile(mod3, `
      export const version = '1.0.0'
      export default ctx => {
        ctx.effect(() => () => new Promise(() => {}), 'hung-cleanup')
        ctx.provide('hung-probe', { version, health: () => true, call: async () => true })
      }
    `)
    const w3 = await IsolatedPlugin.start(context, {
      observation: createPluginIsolationObservation(context),
      journalDirectory: join(root, 'logs3'),
      componentId: 'hung-probe',
      version: '1.0.0',
      moduleUrl: pathToFileURL(mod3).href,
    }, 250, 5000)
    await checkpoint.rejects(
      () => w3.dispose(),
      (error: Error) => error.message.includes('timed out after') && error.message.includes('stalled at effect "hung-cleanup"'),
    )

    process.env.icode_pg_url = 'postgres://lowercase-secret'
    const mod4 = join(root, 'late-async.mjs')
    await writeFile(mod4, `
      export const version = '1.0.0'
      export default ctx => {
        ctx.effect(async () => {
          await new Promise(resolve => setTimeout(resolve, 40))
          return () => { throw new Error('late-disposer-boom') }
        }, 'late-async-effect')
        ctx.provide('late-probe', {
          version,
          health: () => true,
          call: async () => ({ lowerPg: process.env.icode_pg_url ?? null }),
        })
      }
    `)
    const w4 = await IsolatedPlugin.start(context, {
      observation: createPluginIsolationObservation(context),
      journalDirectory: join(root, 'logs4'),
      componentId: 'late-probe',
      version: '1.0.0',
      moduleUrl: pathToFileURL(mod4).href,
    }, 5000, 5000)
    checkpoint.deepEqual(await w4.invoke('call'), { lowerPg: null })
    await checkpoint.rejects(
      () => w4.dispose(),
      (error: Error) => error.message.includes('late-disposer-boom'),
    )

    const { sanitizeWorkerEnv } = await import('../../../shared/plugin-isolation/isolated-plugin.js')
    const sampleEnv = {
      ICODE_PG_URL: 'postgres://secret',
      ICODE_TEST_ALL_PLUGINS_MYSQL_URL: 'mysql://secret',
      ICODE_DATA_PLATFORM_DATABASE_URL: 'mysql://analytics',
      ICODE_BUSINESS_TOKEN: 'mgmt-secret',
      ICODE_BUSINESS_CALL_TOKEN: 'call-secret',
      ICODE_CODEHUB_TOKEN_KEY: 'codehub-secret',
      ICODE_CODEHUB_ALLOWED_HOSTS: '*.codehub-secret.invalid',
      ICODE_GITCODE_TOKEN_KEY: 'gitcode-secret',
      PATH: '/usr/bin',
    }
    const dataAccessEnv = sanitizeWorkerEnv(sampleEnv, 'business', 'data-access-server')
    checkpoint.equal(dataAccessEnv.ICODE_BUSINESS_CALL_TOKEN, 'call-secret')
    checkpoint.equal(dataAccessEnv.ICODE_PG_URL, undefined)
    checkpoint.equal(dataAccessEnv.ICODE_TEST_ALL_PLUGINS_MYSQL_URL, undefined)
    checkpoint.equal(dataAccessEnv.ICODE_BUSINESS_TOKEN, undefined)
    checkpoint.equal(dataAccessEnv.ICODE_CODEHUB_TOKEN_KEY, undefined)
    checkpoint.equal(dataAccessEnv.ICODE_CODEHUB_ALLOWED_HOSTS, undefined)
    checkpoint.equal(dataAccessEnv.ICODE_GITCODE_TOKEN_KEY, undefined)
    const ordinaryEnv = sanitizeWorkerEnv(sampleEnv, 'business', 'lifo-probe')
    checkpoint.equal(ordinaryEnv.ICODE_BUSINESS_CALL_TOKEN, undefined)
    checkpoint.equal(ordinaryEnv.ICODE_CODEHUB_TOKEN_KEY, undefined)
    checkpoint.equal(ordinaryEnv.ICODE_GITCODE_TOKEN_KEY, undefined)
    checkpoint.equal(ordinaryEnv.ICODE_DATA_PLATFORM_DATABASE_URL, undefined)
    checkpoint.equal(dataAccessEnv.ICODE_DATA_PLATFORM_DATABASE_URL, undefined)
    const platform = sanitizeWorkerEnv(sampleEnv, 'business', 'data-platform-server')
    checkpoint.equal(platform.ICODE_DATA_PLATFORM_DATABASE_URL, undefined)
    checkpoint.equal(platform.ICODE_PG_URL, undefined)
  } finally {
    delete process.env.icode_pg_url
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await context.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
