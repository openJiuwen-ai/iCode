// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readControlSnapshot } from '../../../../../console/tests/support/control-snapshot.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../../support/applications/deployment/control-flow.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import { RemoteBusinessHost } from '../../../support/applications/deployment/remote-business-host.js'
import { release } from '../../../support/applications/deployment/control-component-release.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { publishHostCombination } from '../../../support/applications/deployment/host-release-combination.js'
import { writeCommittedCatalogFixture } from '../../../../../engineering/tests/support/release/committed-catalog.js'

import type { HostDeploymentState } from '../../../../applications/deployment/contracts/host-state.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'

type HostId = 'control-host' | 'business-host'
for (const selected of [['control-host'], ['business-host'], ['control-host', 'business-host']] as HostId[][]) {
  flowTest(`Host-only ${selected.join('+')} upgrades and recovers without deploying retained Service plugins`, { category: 'business', timeout: 120_000 }, async flow => {
    const root = await mkdtemp(join(tmpdir(), 'icode-host-only-'))
    const initial = await publishHostCombination(root, '2.0.0', { control: '2.0.0', business: '2.0.0' })
    const target = await publishHostCombination(root, '2.1.0-test.1', {
      control: selected.includes('control-host') ? '2.1.0-test.1' : '2.0.0',
      business: selected.includes('business-host') ? '2.1.0-test.1' : '2.0.0',
    }, initial.combination)
    const manual = await publishHostCombination(root, '2.2.0-test.1', {
      control: selected.includes('control-host') ? '2.2.0-test.1' : '2.0.0',
      business: selected.includes('business-host') ? '2.2.0-test.1' : '2.0.0',
    }, target.combination)
    const archive = await createArtifactArchive(join(root, 'sha256'), join(root, 'releases'))
    let installed = initial
    const serviceOptions = () => ({ dataDir: join(root, 'service'), token: 'management', callToken: 'business', pg: testPgOptions(),
      releaseIdentity: { version: installed.releases.business.version, sha256: installed.releases.business.sha256 } })
    let service = await createBusinessHost(serviceOptions())
    let remote = new RemoteBusinessHost(service.url, 'management')
    const original = await release(root, 'retained-server', '1.0.0')
    await remote.apply(original.manifest, original.bytes)
    await writeCommittedCatalogFixture(join(root, 'releases'), '1.0.0', ['retained-server'])
    const before = (await remote.components()).find(item => item.id === 'retained-server')!.installation
    const serviceDeployCalls: string[] = []
    const observeService = () => {
      for (const key of ['prepareDeployment', 'executeDeployment', 'deployment', 'admitDeployment', 'restoreDeployment'] as const) {
        const operation = remote[key].bind(remote)
        Object.assign(remote, { [key]: async (...args: unknown[]) => {
          serviceDeployCalls.push(key)
          return Reflect.apply(operation, remote, args)
        } })
      }
    }
    observeService()
    const keys = ['ICODE_COMPONENT_VERSION', 'ICODE_COMPONENT_SHA256'] as const
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
    const options = () => ({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'), hostToken: 'host-token',
      deploymentPrepareTimeoutMs: 0, businessRuntime: remote, ...archive.options })
    const setControlIdentity = () => Object.assign(process.env, { ICODE_COMPONENT_VERSION: installed.releases.control.version,
      ICODE_COMPONENT_SHA256: installed.releases.control.sha256 })
    setControlIdentity()
    let control = await createTeamsServer(options())
    const http = controlFlow(flow, () => control)
    const call = async <T>(path: string, token: string, body?: unknown): Promise<T> => {
      const response = await fetch(control.url + path, { method: body === undefined ? 'GET' : 'POST', headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-icode-host-updater-contract': '4',
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const value = await response.json()
      if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(value)}`)
      return value as T
    }
    const wait = async <T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> => {
      const deadline = Date.now() + 8_000
      let value: T
      do { value = await read(); if (accept(value)) return value; await new Promise(resolve => setTimeout(resolve, 25)) } while (Date.now() < deadline)
      throw new Error(`Host-only condition timed out: ${JSON.stringify(value!)}`)
    }
    const restart = async (next = installed) => {
      await control.close()
      if (next.releases.business.sha256 !== installed.releases.business.sha256) {
        await service.close(); installed = next; service = await createBusinessHost(serviceOptions())
      }
      remote = new RemoteBusinessHost(service.url, 'management'); observeService()
      installed = next; setControlIdentity(); control = await createTeamsServer(options())
    }
    try {
      const session = await call<Session>('/api/admin/bootstrap', '', { username: 'owner', password: 'owner-password' })
      const admin = session.accessToken
      const snapshot = () => call<{ executions: StoredDeploymentExecution[] }>('/api/deployments', admin)
      const getHost = () => call<HostDeploymentState | null>('/api/host/deployment', 'host-token')
      const inspect = async (id: string, phase: string, expectedError?: string) => {
        await wait(snapshot, value => value.executions.find(item => item.plan.id === id)?.hosts[0]?.phase === phase)
        await http.request(`/api/deployments/${id}/record`, { headers: { authorization: `Bearer ${admin}` } }, { status: 200 }, async (assert: Assertions, response) => {
          const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
          assert.equal(execution.hosts[0]!.phase, phase)
          if (phase === 'failed') assert.equal(execution.error, 'Host artifact preparation failed')
          else assert.equal(execution.error, expectedError)
          assert.deepEqual(serviceDeployCalls, [], 'retained Service plugins must not enter deployment, admission or restoration')
          assert.deepEqual((await remote.components()).find(item => item.id === 'retained-server')!.installation, before)
          const result = await fetch(service.url + '/components/retained-server/call', { method: 'POST', headers: {
            authorization: 'Bearer business', 'content-type': 'application/json',
          }, body: '{}' })
          assert.equal(result.status, 200); assert.equal(await result.json(), '1.0.0')
          if (phase === 'completed' || phase === 'rolled-back') {
            assert.equal(execution.hosts[0]!.receipt!.confirmed, true)
            assert.deepEqual(Object.keys(execution.hosts[0]!.receipt!.installations).sort(), [...selected].sort())
          }
          const current = await call<Array<{ id: string; version: string }>>('/api/server-components', admin)
          for (const name of ['control', 'business'] as const) assert.equal(current.find(item => item.id === `${name}-host`)!.version, installed.releases[name].version)
        })
      }
      const begin = async (next = target, policy: 'manual' | 'independent' = 'manual') => {
        const preview = await call<StoredDeploymentPreview>('/api/deployments/preview', admin, { scope: 'server', nodeIds: [],
          targets: selected.map(componentId => ({ componentId, version: next.releases[componentId === 'control-host' ? 'control' : 'business'].version })) })
        await call(`/api/deployments/${preview.id}/start`, admin, { policy })
        const host = (await wait(getHost, value => value?.coordinated?.planId === preview.id))!
        const receipt = (status: HostDeploymentState['status']) => call('/api/host/deployment', 'host-token', {
          id: host.id, planId: preview.id, preparationId: host.coordinated!.preparationId, status,
          components: host.components.map(item => ({ componentId: item.componentId,
            version: (['ready', 'completed'].includes(status) ? item.to : item.from).version,
            sha256: (['ready', 'completed'].includes(status) ? item.to : item.from).sha256 })),
        })
        return { preview, host, receipt, policy }
      }
      const ready = async (operation: Awaited<ReturnType<typeof begin>>) => {
        await operation.receipt('ready')
        await wait(snapshot, value => ['ready', 'switching'].includes(value.executions.find(item => item.plan.id === operation.preview.id)?.hosts[0]?.phase ?? ''))
      }
      const execute = async (operation: Awaited<ReturnType<typeof begin>>) => {
        if (operation.policy === 'manual') await call(`/api/deployments/${operation.preview.id}/switch`, admin, {})
        await wait(getHost, value => value?.coordinated?.action === 'execute')
      }
      const failed = await begin(); await failed.receipt('failed'); await inspect(failed.preview.id, 'failed')
      const cancelled = await begin(); await ready(cancelled)
      await call(`/api/deployments/${cancelled.preview.id}/withdraw`, admin, {})
      await wait(getHost, value => value?.coordinated?.action === 'cancel')
      await cancelled.receipt('cancelled'); await inspect(cancelled.preview.id, 'revoked')
      for (const next of [target, initial]) {
        const operation = await begin(next, next === target ? 'independent' : 'manual'); await ready(operation); await execute(operation)
        await operation.receipt('applying'); await operation.receipt('completed')
        await restart(next); await inspect(operation.preview.id, 'completed')
      }
      const rollback = await begin(); await ready(rollback); await execute(rollback)
      await rollback.receipt('applying'); await rollback.receipt('rolled-back')
      await restart(); await inspect(rollback.preview.id, 'rolled-back')
      const stale = await begin(); await ready(stale)
      await control.close()
      const file = join(root, 'control.json'), store = await readControlSnapshot(file)
      const execution = store.deployments.find((item: StoredDeploymentExecution) => item.plan.id === stale.preview.id) as StoredDeploymentExecution
      execution.hosts[0]!.phase = 'switching'
      execution.serviceExecutionAttempt = { preparationId: execution.hosts[0]!.preparationId, startedAt: new Date().toISOString() }
      execution.error = 'Service deployment not found'
      execution.errorHistory = [{ targetNodeId: 'server', message: execution.error, observedAt: new Date().toISOString() }]
      execution.withdrawnAt = new Date().toISOString()
      const hostRecord = store.hostDeployments.find((item: HostDeploymentState) => item.id === stale.host.id) as HostDeploymentState
      hostRecord.coordinated!.action = 'cancel'; hostRecord.status = 'cancelled'; hostRecord.completedAt = new Date().toISOString()
      await writeFile(file, JSON.stringify(store))
      await service.close(); installed = manual; service = await createBusinessHost(serviceOptions()); setControlIdentity()
      remote = new RemoteBusinessHost(service.url, 'management'); observeService()
      control = await createTeamsServer(options())
      await inspect(stale.preview.id, 'revoked', 'Service deployment not found')
      await restart(); await inspect(stale.preview.id, 'revoked', 'Service deployment not found')
      await http.request(`/api/deployments/${stale.preview.id}/record`, { headers: { authorization: `Bearer ${admin}` } }, { status: 200 }, async (assert: Assertions, response) => {
        const execution = (await response.json() as { execution: StoredDeploymentExecution }).execution
        assert.equal(execution.errorHistory?.[0]?.message, 'Service deployment not found')
      })
      const retry = await begin(initial, 'independent'); await ready(retry); await execute(retry)
      await retry.receipt('applying'); await retry.receipt('completed')
      await restart(initial); await inspect(retry.preview.id, 'completed')
    } finally {
      await control.close(); await service.close(); await archive.close()
      for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]
      await rm(root, { recursive: true, force: true })
    }
  })
}
