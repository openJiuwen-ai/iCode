// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../applications/deployment/service/src/installation-services.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerBundleHost } from '../../../../../framework/service/business-host/src/host/host.js'
import { createDeploymentPlan, hostPreparationId } from '../../../../applications/deployment/src/runtime/deployment-plan.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { observedOperation, observedTestContext } from '../../../../../engineering/testing/observed-operation-flow.js'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

for (const completeBaseline of [true, false]) flowTest(`Service failure ${completeBaseline ? 'settles with a complete retained dependency closure' : 'retains the original transaction when an unrelated baseline dependency is missing'}`, { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'service-baseline-closure-'))
  const { context, records } = observedTestContext('service-baseline-closure-test')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const artifact = (componentId: string, dependencies: ReleaseManifest['dependencies'] = [], fails = false) => {
    const version = '1.0.0'
    const code = fails ? `export const version='1.0.0';export default async()=>{throw new Error('injected isolated Service failure')}`
      : `export const version='1.0.0';export default ctx=>ctx.provide(${JSON.stringify(componentId)},{version,health(){},async call(){return version}})`
    const bytes = Buffer.from(JSON.stringify({ componentId, version, hostApi: 'server-v1', featureId: componentId, dependencies,
      pluginScope: { layer: 'business', id: componentId }, entry: 'business.mjs', contract: 'contract.json', files: { 'business.mjs': code, 'contract.json': '{}' } }))
    const release: ReleaseManifest = { componentId, version, hostApi: 'server-v1', dependencies, artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test' }
    return { bytes, release }
  }
  const provider = artifact('retained-provider'), consumer = artifact('retained-consumer', [{ componentId: 'retained-provider', range: '>=1.0.0 <2.0.0-0' }])
  const failed = artifact('first-install', [], true), releases = [provider.release, consumer.release, failed.release]
  try {
    await host.restore()
    if (completeBaseline) await host.apply(provider.release, provider.bytes)
    await host.apply(consumer.release, consumer.bytes)
    const before = host.components().find(item => item.id === consumer.release.componentId)!.installation
    const plan = createDeploymentPlan({ releases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({
      release: releases.find(release => release.componentId === component.id)!, installation: component.installation!,
    })) }], targets: [failed.release], nodeIds: [], catalogRevision: 'a'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 1000 })
    const request = { planId: plan.id, preparationId: hostPreparationId(plan, 'server'), host: plan.hosts[0]!, holdUntilReleased: false,
      artifacts: { [failed.release.sha256]: failed.bytes.toString('base64') } }
    await host.prepareDeployment(request)
    const record = await observedOperation(flow, () => records, { name: 'service.deployment.execute', componentId: 'teams-business-host',
      terminal: completeBaseline ? 'ok' : 'error', ...(completeBaseline ? { event: 'service.deployment.settled', attributes: { phase: 'rolled-back' } } : {}) }, async (check: Assertions) => {
      if (completeBaseline) check.equal((await host.executeDeployment(request.preparationId)).phase, 'rolled-back')
      else await check.rejects(host.executeDeployment(request.preparationId), /retained-consumer cannot recover a compatible Service dependency: retained-provider/)
      const record = await host.deployment(request.preparationId)
      check.equal(record.request.planId, plan.id)
      check.equal(record.request.preparationId, request.preparationId)
      check.equal(record.phase, completeBaseline ? 'rolled-back' : 'switching')
      check.equal(record.operations.length, 1)
      check.equal(record.operations[0]!.componentId, failed.release.componentId)
      check.equal(record.operations[0]!.status, 'failed')
      check.match(record.operations[0]!.error ?? '', /injected isolated Service failure/)
      check.deepEqual(host.components().find(item => item.id === consumer.release.componentId)!.installation, before)
      check.equal(await host.call(consumer.release.componentId, {}), '1.0.0')
      return record
    })
    await host.close(); host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await observedOperation(flow, () => records, { name: 'service.plugins.restore', componentId: 'teams-business-host',
      terminal: completeBaseline ? 'ok' : 'error' }, async (check: Assertions) => {
      if (completeBaseline) await host.restore()
      else await check.rejects(host.restore(), /retained-consumer cannot recover a compatible Service dependency: retained-provider/)
      const retained = await host.deployment(request.preparationId)
      check.deepEqual(retained.request, record.request, 'restart keeps the original frozen recovery identity')
      check.deepEqual(retained.operations, record.operations, 'restart must not fabricate a successful recovery receipt')
      check.equal(retained.phase, record.phase)
      if (!completeBaseline) await check.rejects(host.admitDeployment(request.preparationId), /only a settled Service combination/)
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service provider and consumer failures restore only affected components while independent success remains', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'service-scoped-restore-'))
  const { context, records } = observedTestContext('service-scoped-restore-test')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const artifact = (componentId: string, version: string, dependencies: ReleaseManifest['dependencies'] = [], fails = false) => {
    const code = fails ? `export const version=${JSON.stringify(version)};export default async()=>{throw new Error('injected A failure')}`
      : `export const version=${JSON.stringify(version)};export default ctx=>ctx.provide(${JSON.stringify(componentId)},{version,health(){},async call(){return version}})`
    const bytes = Buffer.from(JSON.stringify({ componentId, version, hostApi: 'server-v1', featureId: componentId, dependencies,
      pluginScope: { layer: 'business', id: componentId }, entry: 'business.mjs', contract: 'contract.json', files: { 'business.mjs': code, 'contract.json': '{}' } }))
    const release: ReleaseManifest = { componentId, version, hostApi: 'server-v1', dependencies, artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test' }
    return { bytes, release }
  }
  const a1 = artifact('service-a', '1.0.0'), a2 = artifact('service-a', '2.0.0', [], true)
  const b1 = artifact('service-b', '1.0.0'), b2 = artifact('service-b', '2.0.0')
  const c1 = artifact('service-consumer', '1.0.0', [{ componentId: 'service-a', range: '>=1.0.0 <3.0.0-0' }])
  const c2 = artifact('service-consumer', '2.0.0', [{ componentId: 'service-a', range: '>=2.0.0 <3.0.0-0' }])
  try {
    await host.restore(); await host.apply(a1.release, a1.bytes); await host.apply(b1.release, b1.bytes); await host.apply(c1.release, c1.bytes)
    const releases = [a1.release, a2.release, b1.release, b2.release, c1.release, c2.release]
    const plan = createDeploymentPlan({ releases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({
      release: releases.find(release => release.componentId === component.id && release.version === component.version)!, installation: component.installation!,
    })) }], targets: [a2.release, b2.release, c2.release], nodeIds: [], catalogRevision: 'a'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 1000 })
    const request = { planId: plan.id, preparationId: hostPreparationId(plan, 'server'), host: plan.hosts[0]!, holdUntilReleased: false,
      artifacts: { [a2.release.sha256]: a2.bytes.toString('base64'), [b2.release.sha256]: b2.bytes.toString('base64'), [c2.release.sha256]: c2.bytes.toString('base64') } }
    await observedOperation(flow, () => records, { name: 'service.deployment.prepare', componentId: 'teams-business-host', terminal: 'ok',
      event: 'service.deployment.prepared' }, async (check: Assertions) => {
      check.deepEqual(request.host.transactionComponentIds, ['service-a', 'service-b', 'service-consumer'])
      check.equal((await host.prepareDeployment(request)).phase, 'ready')
    })
    await observedOperation(flow, () => records, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok',
      event: 'service.deployment.settled', attributes: { phase: 'rolled-back' } }, async (check: Assertions) => {
      const result = await host.executeDeployment(request.preparationId)
      check.equal(result.phase, 'rolled-back')
      check.equal(result.installations['service-a']?.version, '1.0.0')
      check.equal(result.installations['service-b']?.version, '2.0.0')
      check.equal(result.installations['service-consumer']?.version, '1.0.0')
      check.equal(result.operations.find(item => item.componentId === 'service-a' && item.action === 'upgrade')?.status, 'failed')
      check.equal(result.operations.find(item => item.componentId === 'service-b' && item.action === 'upgrade')?.status, 'completed')
      check.match(result.operations.find(item => item.componentId === 'service-consumer' && item.action === 'upgrade')?.error ?? '', /dependency failed/)
      check.equal(host.components().find(item => item.id === 'service-a')?.version, '1.0.0')
      check.equal(host.components().find(item => item.id === 'service-b')?.version, '2.0.0')
      check.equal(host.components().find(item => item.id === 'service-consumer')?.version, '1.0.0')
    })
    const a3 = artifact('service-a', '2.1.0')
    const c3 = artifact('service-consumer', '3.0.0', [{ componentId: 'service-a', range: '>=2.0.0 <3.0.0-0' }], true)
    const nextReleases = [...releases, a3.release, c3.release]
    const nextPlan = createDeploymentPlan({ releases: nextReleases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({
      release: nextReleases.find(release => release.componentId === component.id && release.version === component.version)!, installation: component.installation!,
    })) }], targets: [a3.release, c3.release], nodeIds: [], catalogRevision: 'b'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 1000 })
    const nextRequest = { planId: nextPlan.id, preparationId: hostPreparationId(nextPlan, 'server'), host: nextPlan.hosts[0]!, holdUntilReleased: false,
      artifacts: { [a3.release.sha256]: a3.bytes.toString('base64'), [c3.release.sha256]: c3.bytes.toString('base64') } }
    await host.prepareDeployment(nextRequest)
    await observedOperation(flow, () => records, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok',
      event: 'service.deployment.settled', attributes: { phase: 'rolled-back' } }, async (check: Assertions) => {
      const result = await host.executeDeployment(nextRequest.preparationId)
      check.equal(result.phase, 'rolled-back')
      check.equal(result.installations['service-a']?.version, '2.1.0', 'the compatible completed provider remains installed')
      check.equal(result.installations['service-consumer']?.version, '1.0.0', 'only the failed consumer restores its baseline')
      check.equal(host.components().find(item => item.id === 'service-b')?.version, '2.0.0', 'the earlier independent success remains installed')
      check.equal(result.operations.find(item => item.componentId === 'service-a' && item.action === 'upgrade')?.status, 'completed')
      check.equal(result.operations.find(item => item.componentId === 'service-consumer' && item.action === 'upgrade')?.status, 'failed')
    })
  } finally { await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Service preparation survives restart while an unrelated component stays callable and its new fault remains isolated', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'service-coordinated-switch-'))
  const { context, records } = observedTestContext('service-combination-test')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const starts = join(root, 'starts'), hold = join(root, 'hold'), entered = join(root, 'entered'), independentFault = join(root, 'independent-fault')
  const artifact = (componentId: string, version: string, dependencies: ReleaseManifest['dependencies'] = [], wait = false, healthFault?: string) => {
    const code = `export const version = ${JSON.stringify(version)}; export default async ctx => {
      const fs = process.getBuiltinModule('fs'); fs.appendFileSync(${JSON.stringify(starts)}, ${JSON.stringify(`${componentId}@${version}\n`)});
      ${wait ? `fs.writeFileSync(${JSON.stringify(entered)}, 'entered'); while (fs.existsSync(${JSON.stringify(hold)})) await new Promise(resolve => setTimeout(resolve, 5));` : ''}
      ctx.provide(${JSON.stringify(componentId)}, { version, health() {}, async call() { ${healthFault ? `if (fs.existsSync(${JSON.stringify(healthFault)})) throw new Error('injected unrelated call failure');` : ''} return version } });
    }`
    const bytes = Buffer.from(JSON.stringify({ componentId, version, hostApi: 'server-v1', featureId: 'group', dependencies, pluginScope: { layer: 'business', id: 'group' },
      entry: 'business.mjs', contract: 'contract.json', files: { 'business.mjs': code, 'contract.json': '{}' } }))
    const release: ReleaseManifest = { componentId, version, hostApi: 'server-v1', dependencies, artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test' }
    return { bytes, release }
  }
  const provider1 = artifact('provider', '1.0.0'), providerMinor = artifact('provider', '1.1.0'), provider2 = artifact('provider', '2.0.0', [], true)
  const consumer1 = artifact('consumer', '1.0.0', [{ componentId: 'provider', range: '>=1.0.0 <3.0.0-0' }])
  const consumer2 = artifact('consumer', '2.0.0', [{ componentId: 'provider', range: '>=2.0.0 <3.0.0-0' }])
  const independent = artifact('independent', '1.0.0', [], false, independentFault)
  try {
    await host.restore(); await host.apply(provider1.release, provider1.bytes); await host.apply(consumer1.release, consumer1.bytes); await host.apply(independent.release, independent.bytes)
    const releases = [provider1.release, providerMinor.release, provider2.release, consumer1.release, consumer2.release, independent.release]
    const consumerBefore = host.components().find(item => item.id === 'consumer')!
    await writeFile(independentFault, 'fault before compatible provider-only preview')
    await flow.precondition('the unrelated Service fault exists before the provider-only preview', async (assert: Assertions) => {
      await assert.rejects(host.call('independent', {}), /injected unrelated call failure/)
    })
    const minorPlan = createDeploymentPlan({ releases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({
      release: releases.find(release => release.componentId === component.id && release.version === component.version)!, installation: component.installation!,
    })) }], targets: [providerMinor.release], nodeIds: [], catalogRevision: '9'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 1000 })
    const minorRequest = { planId: minorPlan.id, preparationId: hostPreparationId(minorPlan, 'server'), host: minorPlan.hosts[0]!, holdUntilReleased: false,
      artifacts: { [providerMinor.release.sha256]: providerMinor.bytes.toString('base64') } }
    await host.prepareDeployment(minorRequest)
    await observedOperation(flow, () => records, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok',
      event: 'service.deployment.settled', attributes: { phase: 'completed' } }, async (assert: Assertions) => {
      const result = await host.executeDeployment(minorRequest.preparationId)
      assert.equal(result.phase, 'completed')
      assert.equal(result.installations.provider!.version, '1.1.0')
      assert.deepEqual(host.components().find(item => item.id === 'consumer')!.installation, consumerBefore.installation)
      assert.equal(await host.call('consumer', {}), '1.0.0')
      await assert.rejects(host.call('independent', {}), /injected unrelated call failure/)
    })
    await rm(independentFault)
    const plan = createDeploymentPlan({ releases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({ release: releases.find(release => release.componentId === component.id && release.version === component.version)!, installation: component.installation! })) }], targets: [provider2.release, consumer2.release], nodeIds: [], catalogRevision: 'a'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 1000 })
    const request = { planId: plan.id, preparationId: hostPreparationId(plan, 'server'), host: plan.hosts[0]!, holdUntilReleased: false, artifacts: { [provider2.release.sha256]: provider2.bytes.toString('base64'), [consumer2.release.sha256]: consumer2.bytes.toString('base64') } }
    await observedOperation(flow, () => records, { name: 'service.deployment.prepare', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.prepared' }, async (assert: Assertions) => {
      assert.equal((await host.prepareDeployment(request)).phase, 'ready')
      assert.equal(host.components().find(item => item.id === 'provider')?.version, '1.1.0')
      assert.equal(host.components().find(item => item.id === 'consumer')?.version, '1.0.0')
      assert.equal(host.components().find(item => item.id === 'independent')?.version, '1.0.0')
    })
    await host.close(); host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation); await host.restore()
    await writeFile(hold, 'hold')
    const switching = observedOperation(flow, () => records, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.settled', attributes: { phase: 'completed' } }, async (assert: Assertions) => {
      const record = await host.executeDeployment(request.preparationId)
      assert.equal(record.phase, 'completed'); assert.equal(record.installations.provider!.version, '2.0.0'); assert.equal(record.installations.consumer!.version, '2.0.0')
    })
    const deadline = Date.now() + 3000
    for (;;) {
      try { await readFile(entered); break } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (Date.now() > deadline) throw new Error('candidate did not reach switch barrier')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const consumerCall: Promise<{ value?: unknown; error?: Error }> = host.call('consumer', {}).then(value => ({ value }), error => ({ error: error as Error }))
    const independentValue = await host.call('independent', {})
    await writeFile(independentFault, 'fail while the unrelated provider switch is active')
    const independentFaultCall: Promise<{ value?: unknown; error?: Error }> = host.call('independent', {}).then(value => ({ value }), error => ({ error: error as Error }))
    await rm(hold); await switching
    await flow.precondition('calls were captured while the Service deployment remained inside the provider switch', async (assert: Assertions) => {
      assert.match((await consumerCall).error?.message ?? '', /Service deployment is switching/)
      assert.equal(independentValue, '1.0.0')
      assert.match((await independentFaultCall).error?.message ?? '', /injected unrelated call failure/)
      assert.equal(host.components().find(item => item.id === 'independent')?.version, '1.0.0')
      assert.equal(host.components().find(item => item.id === 'provider')?.version, '2.0.0')
      assert.equal(host.components().find(item => item.id === 'consumer')?.version, '2.0.0')
    })
    await rm(independentFault)
    await host.close(); host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation); await host.restore()
    const before = await readFile(starts, 'utf8')
    await observedOperation(flow, () => records, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.executeDeployment(request.preparationId)).phase, 'completed')
      assert.equal(await readFile(starts, 'utf8'), before, 'a lost completion response must not initialize the candidate again')
      assert.ok(host.components().every(item => item.health === 'healthy'))
    })
    const provider3 = artifact('provider', '3.0.0'), consumer3 = artifact('consumer', '3.0.0', [{ componentId: 'provider', range: '>=3.0.0 <4.0.0-0' }])
    const nextReleases = [...releases, provider3.release, consumer3.release]
    const nextPlan = createDeploymentPlan({ releases: nextReleases, baselines: [{ nodeId: 'server', role: 'server', components: host.components().map(component => ({ release: nextReleases.find(release => release.componentId === component.id && release.version === component.version)!, installation: component.installation! })) }], targets: [provider3.release, consumer3.release], nodeIds: [], catalogRevision: 'b'.repeat(64), createdAt: new Date().toISOString(), createdBy: 'owner', prepareTimeoutMs: 1000 })
    const heldRequest = { planId: nextPlan.id, preparationId: hostPreparationId(nextPlan, 'server'), host: nextPlan.hosts[0]!, holdUntilReleased: true,
      artifacts: { [provider3.release.sha256]: provider3.bytes.toString('base64'), [consumer3.release.sha256]: consumer3.bytes.toString('base64') } }
    await host.prepareDeployment(heldRequest)
    await observedOperation(flow, () => records, { name: 'service.deployment.execute', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.settled', attributes: { phase: 'completed' } }, async (assert: Assertions) => {
      const record = await host.executeDeployment(heldRequest.preparationId); assert.equal(record.phase, 'completed'); assert.equal(record.admitted, false)
    })
    await host.close(); host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation); await host.restore()
    await observedOperation(flow, () => records, { name: 'service.plugin.call', componentId: 'consumer', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.call('consumer', {}), /Service deployment is switching/)
    })
    await observedOperation(flow, () => records, { name: 'service.deployment.restore', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.settled', attributes: { phase: 'rolled-back' } }, async (assert: Assertions) => {
      const record = await host.restoreDeployment(heldRequest.preparationId)
      assert.equal(record.phase, 'rolled-back'); assert.equal(record.admitted, false); assert.equal(record.installations.consumer!.version, '2.0.0')
      const restored = record.operations.find(operation => operation.action === 'restore')!
      assert.equal(restored.installation!.operationId, restored.id)
    })
    await observedOperation(flow, () => records, { name: 'service.plugin.call', componentId: 'consumer', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(host.call('consumer', {}), /Service deployment is switching/)
    })
    await observedOperation(flow, () => records, { name: 'service.deployment.admit', componentId: 'teams-business-host', terminal: 'ok', event: 'service.deployment.admitted' }, async (assert: Assertions) => {
      const record = await host.admitDeployment(heldRequest.preparationId); assert.equal(record.admitted, true); assert.ok(host.components().every(item => item.health === 'healthy'))
    })
  } finally { await rm(hold, { force: true }); await host.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

flowTest('SIGKILL during a Service consumer switch preserves its compatible completed provider', { category: 'business', skip: process.platform === 'win32', timeout: 30_000 }, async flow => {
  const { spawn } = await import('node:child_process')
  const root = await mkdtemp(join(tmpdir(), 'service-killed-combination-'))
  const { context, records } = observedTestContext('service-killed-combination-test')
  const script = join(root, 'service-executor.mjs'), entered = join(root, 'consumer-entered'), starts = join(root, 'starts'), prepared = join(root, 'request.json')
  const installationsUrl = new URL('../../../../applications/deployment/service/src/installation-services.ts', import.meta.url).href
  const hostUrl = new URL('../../../../../framework/service/business-host/src/host/host.ts', import.meta.url).href
  const planUrl = new URL('../../../../applications/deployment/src/runtime/deployment-plan.ts', import.meta.url).href
  const telemetryUrl = new URL('../../../../../observability/telemetry/src/telemetry.ts', import.meta.url).href
  const observationUrl = new URL('../../../../../observability/telemetry/src/adapters/plugin-isolation.ts', import.meta.url).href
  const cordisUrl = import.meta.resolve('@deepseek-ai/cordis')
  const build = (componentId: string, version: string, dependencies: ReleaseManifest['dependencies'], block = false) => {
    const code = `export const version=${JSON.stringify(version)}; export default async ctx=>{ const fs=process.getBuiltinModule('fs'); fs.appendFileSync(${JSON.stringify(starts)},${JSON.stringify(`${componentId}@${version}\n`)}); ${block ? `fs.writeFileSync(${JSON.stringify(entered)},'initialization entered'); await new Promise(()=>{});` : ''} ctx.provide(${JSON.stringify(componentId)},{version,health(){},async call(){return version}}); }`
    const bytes = Buffer.from(JSON.stringify({ componentId, version, hostApi: 'server-v1', featureId: 'recovery', dependencies, pluginScope: { layer: 'business', id: 'recovery' }, entry: 'business.mjs', contract: 'contract.json', files: { 'business.mjs': code, 'contract.json': '{}' } }))
    const release: ReleaseManifest = { componentId, version, hostApi: 'server-v1', dependencies, artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test' }
    return { release, artifact: bytes.toString('base64') }
  }
  const fixtures = [build('provider', '1.0.0', []), build('consumer', '1.0.0', [{ componentId: 'provider', range: '>=1.0.0 <3.0.0-0' }]),
    build('provider', '2.0.0', []), build('consumer', '2.0.0', [{ componentId: 'provider', range: '>=2.0.0 <3.0.0-0' }], true)]
  await writeFile(script, `import {Context} from ${JSON.stringify(cordisUrl)}; import {ServerBundleHost} from ${JSON.stringify(hostUrl)}; import {createServerInstallationServices} from ${JSON.stringify(installationsUrl)};
import {createDeploymentPlan,hostPreparationId} from ${JSON.stringify(planUrl)}; import {setupTelemetry} from ${JSON.stringify(telemetryUrl)}; import {createPluginIsolationObservation} from ${JSON.stringify(observationUrl)}; import {writeFile} from 'node:fs/promises';
const context=new Context(); setupTelemetry({serviceName:'killed-service'}).provide(context); const host=new ServerBundleHost(context,createServerInstallationServices(${JSON.stringify(root)}),createPluginIsolationObservation); await host.restore();
const fixtures=${JSON.stringify(fixtures)}; for(const item of fixtures.slice(0,2)) await host.apply(item.release,Buffer.from(item.artifact,'base64'));
const releases=fixtures.map(item=>item.release); const plan=createDeploymentPlan({releases,baselines:[{nodeId:'server',role:'server',components:host.components().map(component=>({release:releases.find(release=>release.componentId===component.id&&release.version===component.version),installation:component.installation}))}],targets:[releases[2],releases[3]],nodeIds:[],catalogRevision:'a'.repeat(64),createdAt:new Date().toISOString(),createdBy:'owner',prepareTimeoutMs:1000});
const request={planId:plan.id,preparationId:hostPreparationId(plan,'server'),host:plan.hosts[0],holdUntilReleased:false,artifacts:Object.fromEntries(fixtures.slice(2).map(item=>[item.release.sha256,item.artifact]))};
await host.prepareDeployment(request); await writeFile(${JSON.stringify(prepared)},JSON.stringify(request)); setInterval(()=>{},1000); await host.executeDeployment(request.preparationId);`)
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), script], { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const exited = new Promise<void>((resolve, reject) => { child.once('exit', () => resolve()); child.once('error', reject) })
  let recovered: ServerBundleHost | undefined
  try {
    const deadline = Date.now() + 10_000
    for (;;) {
      try { await readFile(entered); break } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Service did not enter the second candidate: ${stderr}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const request = JSON.parse(await readFile(prepared, 'utf8')) as { preparationId: string; planId: string }
    const recordFile = join(root, 'server-components', 'deployments', `${request.preparationId}.json`)
    const before = JSON.parse(await readFile(recordFile, 'utf8')) as { phase: string; operations: Array<{ componentId: string; status: string }> }
    await flow.precondition('the actual process committed provider 2, persisted the batch as switching and entered consumer 2 before the kill', async (assert: Assertions) => {
      assert.equal(before.phase, 'switching'); assert.equal(before.operations.find(item => item.componentId === 'provider')!.status, 'completed')
      const pending = JSON.parse(await readFile(join(root, 'server-components', 'operations', `${sha256(Buffer.from(`${request.planId}/consumer`))}.json`), 'utf8')) as { status: string }
      assert.equal(pending.status, 'pending-confirmation'); assert.equal(child.kill('SIGKILL'), true); await exited; assert.equal(child.signalCode, 'SIGKILL')
    })
    recovered = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await observedOperation(flow, () => records, { name: 'service.plugins.restore', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      await recovered!.restore()
      const result = await recovered!.deployment(request.preparationId)
      assert.equal(result.phase, 'rolled-back'); assert.equal(result.admitted, true)
      assert.equal(result.installations.provider!.version, '2.0.0'); assert.equal(result.installations.consumer!.version, '1.0.0')
      assert.match(result.operations.find(item => item.componentId === 'consumer' && item.action === 'upgrade')!.error!, /restarted before this operation committed/)
      assert.ok(recovered!.components().every(item => item.health === 'healthy'))
      assert.equal((await readFile(starts, 'utf8')).split('\n').filter(line => line === 'consumer@2.0.0').length, 1, 'recovery must not initialize an interrupted candidate again')
    })
    await observedOperation(flow, () => records, { name: 'service.plugin.call', componentId: 'consumer', terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal(await recovered!.call('consumer', {}), '1.0.0')
    })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited; await recovered?.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})
