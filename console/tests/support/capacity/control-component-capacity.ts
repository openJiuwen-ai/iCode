// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { atomicJson, distribution } from '../../../../engineering/testing/platform-performance/metrics.js'
import type { StoredDeploymentPreview } from '../../../../operations/applications/deployment/contracts/deployment-records.js'
import type { DeploymentList } from '../../../../operations/applications/deployment/contracts/deployment-history.js'
import type { Flow, Assertions } from '../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createTeamsServer } from '../../../src/server.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { RemoteBusinessHost } from '../../../../operations/tests/support/applications/deployment/remote-business-host.js'
import { release } from '../../../../operations/tests/support/applications/deployment/control-component-release.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { HeartbeatResponse, NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { HostPlanReceipt } from '../../../../operations/applications/deployment/contracts/deployment-plan.js'

import type { Store } from '../../../src/types.js'
import { createArtifactArchive } from '../../../../engineering/tests/support/release/artifact-archive.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'
import { readControlSnapshot } from '../control-snapshot.js'

type Snapshot = DeploymentList
export async function controlComponentCapacity(flow: Flow, observationMode: 'off' | 'on' | 'fault', benchmark = false) {
  const root = await mkdtemp(join(tmpdir(), 'icode-coordinated-capacity-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const dataFile = join(root, 'control.json')
  const serviceOptions = { dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: testPgOptions() }
  let service = await createBusinessHost(serviceOptions)
  const servicePort = Number(new URL(service.url).port)
  const options = { dataFile, releaseDir: join(root, 'releases'), businessToken: 'management', baselineComponents: [], deploymentPrepareTimeoutMs: 0, offlineAfterMs: 1, ...archive.options }
  let control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, businessRuntime: new RemoteBusinessHost(service.url, 'management', undefined, [], observationMode !== 'off') })
  const http = controlFlow(flow, () => control)
  let token = '', calls = 0, active = 0, peak = 0
  let releaseExecution!: () => void, enteredExecution!: () => void
  const gate = new Promise<void>(resolve => { releaseExecution = resolve })
  const entered = new Promise<void>(resolve => { enteredExecution = resolve })
  const postOptions = (body: unknown, credential = token) => ({ method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
  const post = async <T>(path: string, body: unknown, credential = token): Promise<T> => {
    const response = await fetch(control.url + path, postOptions(body, credential))
    const value = await response.json()
    if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(value)}`)
    return value as T
  }
  const readState = async () => await readControlSnapshot(dataFile) as Store
  const wait = async <T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> => {
    const deadline = Date.now() + 60_000
    for (;;) { const value = await read(); if (accept(value)) return value; if (Date.now() > deadline) throw new Error('coordinated capacity condition timed out'); await new Promise(resolve => setTimeout(resolve, 20)) }
  }
  let seeded!: Store
  const heartbeatMs: number[] = [], firstWindowMs: number[] = [], previewMs: number[] = []
  let performanceLoad: Promise<void> | undefined, loadMs = 0
  const loadFailures: unknown[] = []
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }); token = session.accessToken
    await post<NodeRegistration>('/api/nodes/register', { hostname: 'seed', platform: 'linux' })
    await control.close()
    await flow.precondition('the committed fixture contains 1000 registered clients and 100000 completed maintenance records', async (assert: Assertions) => {
      seeded = await readControlSnapshot(dataFile, assert) as Store
      const at = new Date().toISOString()
      seeded.nodes = Array.from({ length: 1000 }, (_, index) => ({ ...seeded.nodes[0]!, id: `target-${index}`, hostname: `target-${index}`, platform: benchmark ? (['linux', 'win32', 'darwin'] as const)[index % 3]! : seeded.nodes[0]!.platform, lastSeenAt: at, credentialHash: createHash('sha256').update(`credential-${index}`).digest('hex') }))
      seeded.operations = Array.from({ length: 100_000 }, (_, index) => ({ id: `history-${index}`, nodeId: `target-${index % 1000}`, kind: 'refresh-state', status: 'succeeded', createdAt: at, completedAt: at, createdBy: session.userId, result: { ok: true } }))
      await writeFile(dataFile, JSON.stringify(seeded))
      assert.equal(seeded.nodes.length, 1000); assert.equal(seeded.operations.length, 100_000)
    })
    for (let index = 0; index < 10; index++) for (const role of ['client', 'server'] as const) await release(root, `load-${index}-${role}`, '2.0.0', role)
    if (benchmark) for (let index = 0; index < 200; index++) await release(root, 'load-0-client', `1.0.${index}`, 'client')
    const remote = new RemoteBusinessHost(service.url, 'management', undefined, [], observationMode !== 'off')
    const execute = remote.executeDeployment.bind(remote)
    remote.executeDeployment = async id => {
      calls++; active++; peak = Math.max(peak, active)
      try { if (calls === 1) { enteredExecution(); await gate } return await execute(id) } finally { active-- }
    }
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, businessRuntime: remote })
    const controlPort = Number(new URL(control.url).port)
    if (observationMode === 'fault') await mkdir(`${dataFile}.telemetry-index.json.tmp`)
    await service.close(); service = await createBusinessHost({ ...serviceOptions, port: servicePort, ...(observationMode !== 'off' ? { controlUrl: control.url } : {}) })
    const requests = Array.from({ length: 10 }, (_, index) => ({ targets: ['client', 'server'].map(role => ({ componentId: `load-${index}-${role}`, version: '2.0.0' })), nodeIds: seeded.nodes.slice(index * 100, (index + 1) * 100).map(node => node.id) }))
    const previews: StoredDeploymentPreview[] = []
    const authorize = async (index: number) => {
      const start = performance.now()
      const preview = await post<StoredDeploymentPreview>('/api/deployments/preview', requests[index]); previews[index] = preview
      await post(`/api/deployments/${preview.id}/start`, {})
      previewMs.push(performance.now() - start)
    }
    if (benchmark) performanceLoad = (async () => {
      const start = performance.now(), pending = new Set<Promise<void>>()
      for (let index = 0; index < 1000; index++) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, start + index * 30 - performance.now())))
        if (pending.size >= 64) { loadFailures.push(new Error('offered heartbeat load exceeded generator bound')); continue }
        const before = performance.now()
        const request = post('/api/node/heartbeat', { nodeId: `target-${index}`, hostname: `target-${index}`, platform: seeded.nodes[index]!.platform, components: [] }, `credential-${index}`)
          .then(() => { const elapsed = performance.now() - before; heartbeatMs.push(elapsed); if (before - start < 5000) firstWindowMs.push(elapsed) }, error => { loadFailures.push(error) })
          .finally(() => { pending.delete(request) })
        pending.add(request)
      }
      await Promise.all(pending); loadMs = performance.now() - start
    })()
    if (benchmark) await new Promise(resolve => setTimeout(resolve, 5000))
    await authorize(0)
    await Promise.race([entered, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('first Service request did not reach the execution barrier')), 10_000); timer.unref() })])
    if (benchmark) {
      const admitted = await Promise.allSettled(Array.from({ length: 9 }, (_, index) => authorize(index + 1)))
      const failed = admitted.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'concurrent deployment admission failed')
    } else for (let index = 1; index < 10; index++) await authorize(index)
    if (benchmark) {
      const cancellable = await post<StoredDeploymentPreview>('/api/deployments/preview', {
        targets: [{ componentId: 'load-0-client', version: '1.0.199' }], nodeIds: ['target-999'],
      })
      await http.request(`/api/deployments/${cancellable.id}/withdraw`, postOptions({}), { status: 200, event: 'control.deployment.withdrawn' }, async (assert: Assertions, response) => {
        const withdrawn = await response.json() as StoredDeploymentPreview
        assert.equal(withdrawn.id, cancellable.id); assert.ok(withdrawn.withdrawnAt)
        const committed = await readState()
        assert.equal(committed.deployments!.some(execution => execution.requestId === cancellable.id), false, 'withdrawn preview must never execute')
      })
    }
    await http.request('/api/deployments', { headers: { authorization: `Bearer ${token}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert: Assertions, response) => {
      const snapshot = await response.json() as Snapshot
      assert.equal(snapshot.previews.length, benchmark ? 11 : 10); assert.equal(snapshot.executions.length, 10)
      assert.equal(snapshot.executions.find(execution => execution.requestId === previews[0]!.id)!.hosts.find(host => host.nodeId === 'server')!.phase, 'switching')
      assert.equal(snapshot.previews.filter(preview => preview.authorizedAt && !preview.childPlanId && !preview.supersededBy).length, 0)
      const committed = await readState()
      for (let index = 0; index < 10; index++) {
        const accepted = committed.deploymentPreviews!.find(preview => preview.id === previews[index]!.id)!
        const execution = committed.deployments!.find(item => item.requestId === accepted.id)!
        assert.equal(accepted.desiredTargets.find(host => host.nodeId === 'server')!.targets.length, 1)
        assert.deepEqual([...new Set(accepted.desiredTargets.filter(host => host.nodeId !== 'server').map(host => `${Math.floor(seeded.nodes.findIndex(node => node.id === host.nodeId) / 100)}:${host.targets.map(target => target.componentId).join(',')}`))], [`${index}:load-${index}-client`])
        assert.equal(accepted.desiredTargets.filter(host => host.nodeId !== 'server').length, 100)
        assert.deepEqual(execution.plan.hosts.find(host => host.nodeId === 'server')!.components.filter(item => item.change)
          .map(item => item.release.componentId), [`load-${index}-server`])
      }
      assert.equal(calls, 1); assert.equal(peak, 1)
    })
    if (performanceLoad) {
      await performanceLoad
      await flow.precondition('the mixed deployment window sustains every scheduled heartbeat within its fixed budget', async (assert: Assertions) => {
        assert.deepEqual(loadFailures, []); assert.equal(heartbeatMs.length, 1000)
        assert.ok(firstWindowMs.length > 0)
        assert.ok(distribution(firstWindowMs).p95 <= 75, 'P01 pre-publication five-second P95 exceeds 75ms')
        assert.ok(distribution(firstWindowMs).p99 <= 150, 'P01 pre-publication five-second P99 exceeds 150ms')
        const fullWindow = distribution(heartbeatMs)
        assert.ok(fullWindow.p95 <= 500, `P01 mixed-load full-window P95 exceeds 500ms (${fullWindow.p95}ms)`)
        assert.ok(fullWindow.p99 <= 1000, `P01 mixed-load full-window P99 exceeds 1000ms (${fullWindow.p99}ms)`)
      })
    }
    releaseExecution()
    const finals = await wait(async () => (await readState()).deployments!, executions => previews.every(preview => executions.some(execution => execution.requestId === preview.id
      && execution.hosts.find(host => host.nodeId === 'server')?.phase === 'completed')))
    if (finals.length !== 10) throw new Error('independent executions are missing')
    const heartbeat = (index: number, components: ComponentState[] = [], deploymentReceipts: HostPlanReceipt[] = []) => post<HeartbeatResponse>('/api/node/heartbeat', { nodeId: `target-${index}`, hostname: `target-${index}`, platform: seeded.nodes[index]!.platform, components, deploymentReceipts }, `credential-${index}`)
    for (let offset = 0; offset < 1000; offset += 100) await Promise.all(Array.from({ length: 100 }, async (_, position) => {
      const index = offset + position
      const execution = finals.find(item => item.requestId === previews[Math.floor(index / 100)]!.id)!
      const preparing = (await heartbeat(index)).deploymentInstructions?.find(instruction => instruction.planId === execution.plan.id && instruction.action === 'prepare')
      if (!preparing) throw new Error(`client ${index} did not receive its frozen preparation`)
      const ready: HostPlanReceipt = { planId: preparing.planId, preparationId: preparing.preparationId, nodeId: `target-${index}`, phase: 'ready', confirmed: true,
        installations: Object.fromEntries(preparing.host.components.map(item => [item.release.componentId, item.baseline])) }
      const executing = (await heartbeat(index, [], [ready])).deploymentInstructions?.find(instruction => instruction.planId === execution.plan.id && instruction.action === 'execute')
      if (!executing) throw new Error(`client ${index} did not receive authorized execution after Service readiness`)
      const components: ComponentState[] = executing.host.components.map(item => ({ id: item.release.componentId, type: 'feature', version: item.release.version, health: 'healthy',
        installation: { version: item.release.version, digest: item.release.sha256, artifactSha256: item.release.sha256, enabled: item.enabled } }))
      await heartbeat(index, components, [{ ...ready, phase: 'completed', installations: Object.fromEntries(components.map(component => [component.id, component.installation!])) }])
    }))
    await control.flushTrace()
    await wait(async () => fetch(control.url + '/health').then(response => response.json()) as Promise<{ observation: { queued: number; inFlight: number } }>,
      health => health.observation.queued === 0 && health.observation.inFlight === 0)
    await http.request('/api/deployments', { headers: { authorization: `Bearer ${token}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert: Assertions, response) => {
      const snapshot = await response.json() as Snapshot
      assert.equal(snapshot.executions.length, 10)
      assert.equal(snapshot.executions.flatMap(execution => execution.hosts.filter(host => host.nodeId !== 'server' && host.phase === 'completed')).length, 1000)
      assert.ok(snapshot.executions.every(execution => execution.hosts.find(host => host.nodeId === 'server')!.phase === 'completed'))
      const committed = await readControlSnapshot(dataFile, assert) as Store
      assert.ok(committed.deployments!.every(execution => execution.plan.hosts.find(host => host.role === 'server')!.components.filter(item => item.change).length === 1))
      assert.deepEqual(committed.operations, seeded.operations); assert.equal(committed.nodes.length, 1000)
      for (let index = 0; index < 1000; index++) assert.deepEqual(committed.nodes[index]!.components.map(component => [component.id, component.version, component.health]), [[`load-${Math.floor(index / 100)}-client`, '2.0.0', 'healthy']])
      const starts = (await readFile(join(root, 'starts'), 'utf8')).trim().split('\n')
      assert.equal(starts.length, 10); assert.equal(new Set(starts).size, 10); assert.equal(calls, 10); assert.equal(peak, 1)
      const health = await fetch(control.url + '/health').then(response => response.json()) as { observationStorage: { stored: number; saveFailures: number; evidenceGap: boolean } }
      if (observationMode === 'on') assert.ok(health.observationStorage.stored > 0)
      if (observationMode === 'fault') { assert.ok(health.observationStorage.saveFailures > 0); assert.equal(health.observationStorage.evidenceGap, true) }
    })
    await control.close()
    const recoveryStart = performance.now()
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, ...options, port: controlPort, businessRuntime: new RemoteBusinessHost(service.url, 'management', undefined, [], observationMode !== 'off') })
    const recoveryMs = performance.now() - recoveryStart
    for (const preview of previews) await post(`/api/deployments/${preview.id}/start`, {})
    await http.request('/api/deployments', { headers: { authorization: `Bearer ${token}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert: Assertions, response) => {
      const snapshot = await response.json() as Snapshot
      assert.equal(snapshot.executions.length, 10); assert.ok(recoveryMs <= 10_000, 'mixed-load state must recover within the agreed budget')
      assert.equal((await readFile(join(root, 'starts'), 'utf8')).trim().split('\n').length, 10, 'restart and repeated authorizations cannot initialize candidates again')
      assert.deepEqual((await readControlSnapshot(dataFile, assert)).operations, seeded.operations)
    })
    return benchmark ? { heartbeatMs: distribution(heartbeatMs), firstWindowMs: distribution(firstWindowMs), previewAndStartMs: distribution(previewMs), throughput: heartbeatMs.length / (loadMs / 1000), loadMs, recoveryMs, devices: 1000, history: 100_000, deploymentPlans: 10, historicalVersions: 200 } : undefined
  } finally {
    releaseExecution()
    await performanceLoad
    if (performanceLoad) {
      await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, `P01-mixed-load-${observationMode}.json`), {
        offered: 1000, completed: heartbeatMs.length, failures: loadFailures.map(error => String(error)),
        heartbeatMs: heartbeatMs.length ? distribution(heartbeatMs) : null,
        firstWindowMs: firstWindowMs.length ? distribution(firstWindowMs) : null,
        previewAndStartMs: previewMs.length ? distribution(previewMs) : null, loadMs, throughput: loadMs > 0 ? heartbeatMs.length / (loadMs / 1000) : null,
      })
    }
    await service.close()
    await control.close()
    await archive.close()
    await rm(root, { recursive: true, force: true })
  }
}
