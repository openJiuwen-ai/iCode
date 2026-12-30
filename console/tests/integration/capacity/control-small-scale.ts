// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deploymentPlanId, hostPreparationId } from '../../../../operations/applications/deployment/src/runtime/deployment-plan.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTeamsServer } from '../../../src/server.js'
import { readControlSnapshot } from '../../support/control-snapshot.js'
import { storeDeploymentReleaseSnapshot } from '../../../../operations/applications/deployment/src/delivery/deployment-history.js'
import type { Store } from '../../../src/types.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export async function prepareControlSmallScale(root: string, devices: 1 | 5 | 10) {
  assert.ok(root && [1, 5, 10].includes(devices), 'invalid isolated capacity scenario')
  await mkdir(root, { recursive: true })
  const dataFile = join(root, 'server.json')
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, releaseDir: join(root, 'releases'), observationEnabled: false })
  const post = async (path: string, body: unknown, token?: string) => {
    const response = await fetch(`${app.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
    assert.equal(response.status, 201, `${path}: ${response.status}`)
    return response.json()
  }
  const session = await post('/api/admin/bootstrap', { username: 'capacity-owner', password: 'isolated-capacity-password' })
  const nodes = []
  for (let index = 0; index < devices; index++) nodes.push(await post('/api/nodes/register', { hostname: `isolated-${index}`, platform: 'linux' }, session.accessToken))
  await app.close()

  const store = await readControlSnapshot(dataFile) as Store
  store.deploymentPreviews = []
  store.deployments = []
  store.deploymentReleaseSnapshots = []
  store.deploymentAuditRecords = []
  const at = new Date().toISOString()
  const digest = (value: string) => createHash('sha256').update(value).digest('hex')
  for (let index = 0; index < 41; index++) {
    const revision = digest(`catalog-${index}`)
    const releases: ReleaseManifest[] = Array.from({ length: 1_400 }, (_, item) => ({
      componentId: `component-${Math.floor(item / 35)}`, version: `1.${item % 35}.0`, hostApi: '5', artifact: 'artifact.json',
      sha256: digest(`release-${index}-${item}`), publisher: `capacity-${index}`,
      dependencies: [{ componentId: 'client-core', range: '^1.0.0', host: 'core' }],
    }))
    const snapshot = storeDeploymentReleaseSnapshot(store, revision, releases, releases, at)
    const id = digest(`preview-${index}`)
    const preview = { id, createdBy: session.userId, createdAt: at, catalogRevision: revision, releaseSnapshotId: snapshot.id,
      selection: { nodeIds: [nodes[index % devices].nodeId], targets: [] }, hostTargets: [], desiredTargets: [], predecessorIds: [], predecessorHosts: [],
      ...(index < 30 ? { authorizedAt: at, childPlanId: id } : {}),
    }
    store.deploymentPreviews.push(preview)
    if (index < 30) {
      const body = { schemaVersion: 1 as const, createdAt: at, createdBy: session.userId, catalogRevision: revision, prepareDeadline: at,
        hosts: [{ nodeId: 'server', role: 'server' as const, requiresConfirmation: false, components: [] }] }
      const plan = { ...body, id: deploymentPlanId(body) }
      preview.childPlanId = plan.id
      store.deployments.push({ requestId: id, serverOperations: [], plan,
        hosts: [{ nodeId: 'server', preparationId: hostPreparationId(plan, 'server'), phase: 'completed', updatedAt: at }] })
    }
  }
  store.observationStoreVersion = 1
  await rm(`${dataFile}.telemetry-index.json`)
  await rm(`${dataFile}.telemetry-segments`, { recursive: true, force: true })
  await writeFile(dataFile, JSON.stringify(store))
  const observation = Array.from({ length: 10_000 }, (_, index) => ({ traceId: index.toString(16).padStart(32, '0'), spanId: index.toString(16).padStart(16, '0'),
    name: 'control.http.request', startedAt: at, endedAt: at, status: 'ok', nodeId: 'server', componentId: 'control-host', version: '1.0.0',
    attributes: { path: '/api/node/heartbeat', note: 'x'.repeat(250) } }))
  await writeFile(`${dataFile}.telemetry.json`, JSON.stringify(observation))
  await writeFile(join(root, 'credentials.json'), JSON.stringify({ session: session.accessToken, refreshToken: session.refreshToken,
    nodes: nodes.map(node => ({ id: node.nodeId, credential: node.credential })) }), { mode: 0o600 })
  return { devices, previews: store.deploymentPreviews.length, completed: store.deployments.length,
    catalogs: store.deploymentReleaseSnapshots.length, stateBytes: (await readFile(dataFile)).length, observationBytes: (await readFile(`${dataFile}.telemetry.json`)).length }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [root, countText] = process.argv.slice(2)
  const devices = Number(countText)
  assert.ok(root && [1, 5, 10].includes(devices), 'usage: tsx console/tests/integration/capacity/control-small-scale.ts PRIVATE_DIRECTORY 1|5|10')
  console.log(JSON.stringify(await prepareControlSmallScale(root, devices as 1 | 5 | 10)))
}
