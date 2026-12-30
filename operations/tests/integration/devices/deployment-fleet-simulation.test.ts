// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../applications/deployment/contracts/deployment-records.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../support/applications/deployment/control-flow.js'
import { createArtifactArchive } from '../../../../engineering/tests/support/release/artifact-archive.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { hostTransactionComponents } from '../../../applications/deployment/src/runtime/deployment-plan.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { HeartbeatResponse, NodeRegistration } from '../../../devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { DeploymentInstruction, HostPlanReceipt } from '../../../applications/deployment/contracts/deployment-plan.js'


flowTest('300 simulated devices prepare with bounded concurrency, manual switch releases ready peers, and offline replacements reject stale authority', { category: 'business', timeout: 120_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'control-300-device-simulation-'))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const releaseDir = join(root, 'releases')
  const release = async (componentId: string, version: string) => {
    const bytes = Buffer.from(`${componentId}@${version}`), directory = join(releaseDir, componentId, version)
    const manifest: ReleaseManifest = { componentId, version, sha256: sha256(bytes), hostApi: '5', dependencies: [], artifact: 'artifact.json', publisher: 'simulation' }
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'artifact.json'), bytes); await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    return manifest
  }
  const [a1, a2, a3, b1, b2] = await Promise.all([release('alpha', '1.0.0'), release('alpha', '1.1.0'), release('alpha', '1.2.0'), release('beta', '1.0.0'), release('beta', '1.1.0')])
  const installed = (release: ReleaseManifest): ComponentState => ({ id: release.componentId, type: 'feature', version: release.version, health: 'healthy',
    installation: { version: release.version, digest: sha256(Buffer.from(`simulated-native:${release.sha256}`)), artifactSha256: release.sha256, enabled: true } })
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir, baselineComponents: [], deploymentPrepareTimeoutMs: 0, ...archive.options })
  const http = controlFlow(flow, () => control)
  const post = (body: unknown, token: string) => ({ method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const plain = async <T>(path: string, body: unknown, token: string): Promise<T> => {
    const response = await fetch(control.url + path, post(body, token))
    if (!response.ok) throw new Error(`simulation setup ${path}: ${response.status} ${await response.text()}`)
    return response.json() as Promise<T>
  }
  let networkActive = 0, networkPeak = 0
  const bounded = async <T, R>(values: T[], work: (value: T, index: number) => Promise<R>): Promise<R[]> => {
    const results = new Array<R>(values.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(16, values.length) }, async () => {
      for (;;) {
        const index = next++
        if (index >= values.length) return
        networkActive++; networkPeak = Math.max(networkPeak, networkActive)
        try { results[index] = await work(values[index]!, index) } finally { networkActive-- }
      }
    }))
    return results
  }
  type SimulatedClient = { registration: NodeRegistration; components: ComponentState[]; prepared?: DeploymentInstruction; downloaded: string[]; activated: string[] }
  try {
    const session = await plain<Session>('/api/admin/bootstrap', { username: 'operator', password: 'simulation-password' }, '')
    const clients = await bounded(Array.from({ length: 300 }, (_, index) => index), async index => {
      const registration = await plain<NodeRegistration>('/api/nodes/register', { hostname: `simulated-${index}`, platform: 'linux' }, session.accessToken)
      const client: SimulatedClient = { registration, components: [installed(a1), installed(b1)], downloaded: [], activated: [] }
      await plain<HeartbeatResponse>('/api/node/heartbeat', { nodeId: registration.nodeId, hostname: `simulated-${index}`, platform: 'linux', components: client.components }, registration.credential)
      return client
    })
    const receipt = (client: SimulatedClient, instruction: DeploymentInstruction, phase: HostPlanReceipt['phase']): HostPlanReceipt => ({
      planId: instruction.planId, nodeId: client.registration.nodeId, preparationId: instruction.preparationId, phase, confirmed: true,
      installations: Object.fromEntries(hostTransactionComponents(instruction.host).map(item => [item.release.componentId, client.components.find(component => component.id === item.release.componentId)?.installation ?? null])),
    })
    const heartbeat = async (client: SimulatedClient, receipts: HostPlanReceipt[] = []) => http.request('/api/node/heartbeat', post({ nodeId: client.registration.nodeId, hostname: 'simulated', platform: 'linux', components: client.components, deploymentReceipts: receipts, heldDeployment: client.prepared ? { planId: client.prepared.planId, preparationId: client.prepared.preparationId } : null }, client.registration.credential),
      { status: 200, event: 'control.heartbeat.persisted', attributes: { 'target.nodeId': client.registration.nodeId } }, async (assert: Assertions, response) => {
        const body = await response.json() as HeartbeatResponse; assert.deepEqual(body.desired, []); return body
      })
    const inspect = async (check: (assert: Assertions, deployments: StoredDeploymentExecution[]) => void) => http.request('/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert: Assertions, response) => {
      const result = await response.json() as { executions: StoredDeploymentExecution[] }; check(assert, result.executions)
    })
    const create = async (target: ReleaseManifest, selected: SimulatedClient[]) => {
      const preview = await http.request('/api/deployments/preview', post({ targets: [{ componentId: target.componentId, version: target.version }], nodeIds: selected.map(client => client.registration.nodeId) }, session.accessToken),
        { status: 201, event: 'control.deployment.previewed' }, async (assert: Assertions, response) => { const value = await response.json() as StoredDeploymentPreview; assert.ok(value.plan || value.predecessorIds.length); return value })
      await http.request(`/api/deployments/${preview.id}/start`, post({ manual: true }, session.accessToken), { status: 200, event: 'control.deployment.started' }, async (assert: Assertions, response) => { assert.equal((await response.json() as StoredDeploymentPreview).id, preview.id) })
      return preview
    }
    const prepare = async (client: SimulatedClient, planId: string) => {
      let instruction: DeploymentInstruction | undefined
      for (let attempt = 0; attempt < 500 && !instruction; attempt++) {
        const response = await heartbeat(client)
        instruction = response.deploymentInstructions?.find(item => item.planId === planId && item.action === 'prepare')
        if (!instruction) await new Promise(resolve => setTimeout(resolve, 10))
      }
      if (!instruction) {
        const snapshot = await (await fetch(control.url + '/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } })).json()
        throw new Error(`simulation expected a frozen preparation instruction: ${JSON.stringify(snapshot)}`)
      }
      for (const item of instruction.host.components.filter(item => item.change)) {
        const response = await fetch(instruction.artifactUrls![item.release.sha256]!)
        if (!response.ok) throw new Error(`simulation artifact download failed: ${response.status}`)
        if (sha256(Buffer.from(await response.arrayBuffer())) !== item.release.sha256) throw new Error('simulation artifact integrity mismatch')
        client.downloaded.push(`${item.release.componentId}@${item.release.version}`)
      }
      client.prepared = instruction
      return instruction
    }
    const first = await create(a2, clients)
    const early = await bounded(clients.slice(0, 2), client => prepare(client, first.id))
    const earlyReady = await bounded(clients.slice(0, 2), (client, index) => heartbeat(client, [receipt(client, early[index]!, 'ready')]))
    await inspect((assert: Assertions, executions) => {
      const execution = executions.find(item => item.plan.id === first.id)!
      assert.equal(execution.hosts.length, 301); assert.equal(execution.hosts.filter(host => host.phase === 'ready').length, 2)
      assert.ok(earlyReady.every(body => !body.deploymentInstructions?.some(item => item.action === 'execute')), 'a zero preparation deadline never grants a manual switch')
    })
    await bounded(clients.slice(3, 299), client => prepare(client, first.id))
    await http.request(`/api/deployments/${first.id}/switch`, post({}, session.accessToken), { status: 200, event: 'control.deployment.switch-authorized' }, async (assert: Assertions, response) => {
      assert.equal((await response.json() as StoredDeploymentPreview).id, first.id)
    })
    const grants = await bounded(clients.slice(0, 2), client => heartbeat(client))
    const execute = grants.map(body => body.deploymentInstructions!.find(item => item.planId === first.id && item.action === 'execute')!)
    let inFlight = 0, maximumExecuting = 0, releaseSwitch!: () => void
    const switchBarrier = new Promise<void>(resolve => { releaseSwitch = resolve })
    const switching = clients.slice(0, 2).map(async (client, index) => {
      if (!execute[index]) throw new Error('ready peer was blocked by offline devices')
      inFlight++; maximumExecuting = Math.max(maximumExecuting, inFlight)
      await switchBarrier
      client.components = execute[index]!.host.components.map(item => installed(item.release)); client.activated.push(first.id)
      inFlight--; await heartbeat(client, [receipt(client, execute[index]!, 'completed')])
    })
    await inspect((assert: Assertions, executions) => {
      const execution = executions.find(item => item.plan.id === first.id)!
      assert.equal(maximumExecuting, 2); assert.equal(inFlight, 2)
      assert.equal(execution.hosts.filter(host => host.phase === 'switching').length, 2)
      assert.equal(execution.hosts.filter(host => host.phase === 'preparing').length, 298)
      assert.equal(clients[299]!.downloaded.length, 0)
      assert.ok(networkPeak > 1 && networkPeak <= 16)
    })
    releaseSwitch(); await Promise.all(switching)
    const delayed = await prepare(clients[2]!, first.id)
    const delayedGrant = await heartbeat(clients[2]!, [receipt(clients[2]!, delayed, 'ready')])
    const delayedExecute = delayedGrant.deploymentInstructions!.find(item => item.planId === first.id && item.action === 'execute')!
    await inspect((assert: Assertions, executions) => { assert.ok(delayedExecute); assert.equal(executions[0]!.hosts.filter(host => host.phase === 'completed').length, 3) })
    clients[2]!.components = delayedExecute.host.components.map(item => installed(item.release))
    await heartbeat(clients[2]!, [receipt(clients[2]!, delayedExecute, 'completed')])
    await http.request(`/api/deployments/${first.id}/withdraw`, post({}, session.accessToken), { status: 200, event: 'control.deployment.withdrawn' }, async (assert: Assertions, response) => {
      const withdrawn = await response.json() as StoredDeploymentExecution; assert.ok(withdrawn.withdrawnAt)
    })
    const offline = clients[299]!
    const second = await create(b2, [offline]), newest = await create(a3, [offline])
    const betaPreparation = await prepare(offline, second.id)
    const betaReady = await heartbeat(offline, [receipt(offline, betaPreparation, 'ready')])
    await http.request(`/api/deployments/${second.id}/switch`, post({}, session.accessToken), { status: 200, event: 'control.deployment.switch-authorized' }, async (assert: Assertions, response) => {
      assert.equal((await response.json() as StoredDeploymentPreview).id, second.id)
    })
    const betaExecute = (await heartbeat(offline, [receipt(offline, betaPreparation, 'ready')])).deploymentInstructions!.find(item => item.planId === second.id && item.action === 'execute')!
    if (betaReady.deploymentInstructions?.some(item => item.action === 'execute')) throw new Error('manual switch executed before authorization')
    offline.components = betaExecute.host.components.map(item => installed(item.release))
    await heartbeat(offline, [receipt(offline, betaExecute, 'completed')])
    offline.prepared = undefined
    await heartbeat(offline)
    let newestPlanId: string | undefined
    for (let attempt = 0; attempt < 500 && !newestPlanId; attempt++) {
      const snapshot = await (await fetch(control.url + '/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } })).json() as { previews: StoredDeploymentPreview[] }
      newestPlanId = snapshot.previews.find(item => item.id === newest.id)?.childPlanId
      if (!newestPlanId) await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (!newestPlanId) throw new Error('queued alpha deployment did not freeze a child plan')
    const offlineLatest = await prepare(offline, newestPlanId)
    await inspect((assert: Assertions, executions) => {
      assert.deepEqual(hostTransactionComponents(betaPreparation.host).map(item => [item.release.componentId, item.release.version]), [['beta', b2.version]])
      assert.deepEqual(hostTransactionComponents(offlineLatest.host).map(item => [item.release.componentId, item.release.version]), [['alpha', a3.version]])
      assert.deepEqual(offline.downloaded, [`beta@${b2.version}`, `alpha@${a3.version}`])
      assert.equal(executions.find(item => item.plan.id === second.id)!.hosts.find(host => host.nodeId === offline.registration.nodeId)!.phase, 'completed')
      assert.equal(executions.find(item => item.plan.id === newestPlanId)!.hosts.find(host => host.nodeId === offline.registration.nodeId)!.phase, 'preparing')
    })
    await http.request(`/api/deployments/${newest.id}/withdraw`, post({}, session.accessToken), { status: 200, event: 'control.deployment.withdrawn' }, async (assert: Assertions, response) => {
      const withdrawn = await response.json() as StoredDeploymentExecution; assert.ok(withdrawn.withdrawnAt)
    })
    const lateAfterWithdrawal = await heartbeat(offline, [receipt(offline, offlineLatest, 'ready')])
    await inspect((assert: Assertions, executions) => {
      assert.ok(lateAfterWithdrawal.deploymentInstructions?.some(item => item.planId === newestPlanId && item.action === 'cancel'))
      assert.ok(!lateAfterWithdrawal.deploymentInstructions?.some(item => item.action === 'execute'))
      assert.equal(executions.find(item => item.plan.id === newestPlanId)!.hosts.find(host => host.nodeId === offline.registration.nodeId)!.phase, 'revoked')
      assert.deepEqual(offline.activated, [])
      assert.equal(clients[0]!.components[0]!.version, a2.version); assert.equal(clients[1]!.components[0]!.version, a2.version)
    })
  } finally { await control.close(); await archive.close(); await rm(root, { recursive: true, force: true }) }
})
