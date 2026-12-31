// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readDeploymentRecord } from '../../../operations/applications/deployment/src/delivery/deployment-archive.js'
import { type Assertions } from '../../../engineering/testing/flow-test.js'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { loadHeartbeatSnapshot } from '../../src/heartbeat-snapshot.js'
import { applyClientUpdateProgress } from '../../src/state.js'
import { loadDeploymentState, verifyDeploymentArchives } from '../../src/persistence.js'

export async function readControlSnapshot(file: string, assert?: Assertions) {
  const store = JSON.parse(await readFile(file, 'utf8'))
  await loadDeploymentState(file, store)
  await verifyDeploymentArchives(file, store)
  for (const entry of store.deploymentArchives ?? []) {
    if (entry.kind === 'preview' && !store.deploymentPreviews.some((item: { id: string }) => item.id === entry.id)) store.deploymentPreviews.push(await readDeploymentRecord(store, 'preview', entry.id))
    if (entry.kind === 'execution' && !store.deployments.some((item: { plan: { id: string } }) => item.plan.id === entry.id)) store.deployments.push(await readDeploymentRecord(store, 'execution', entry.id))
  }
  if (store.operationSnapshot) {
    const history = await readFile(`${file}.operations.${store.operationSnapshot.slot}.json`, 'utf8')
    const digest = createHash('sha256').update(history).digest('hex')
    if (assert) { const checks: Assertions = assert; checks.equal(digest, store.operationSnapshot.sha256) }
    else if (digest !== store.operationSnapshot.sha256) throw new Error('operation snapshot integrity check failed')
    store.operations = JSON.parse(history)
    delete store.operationSnapshot
  }
  await loadHeartbeatSnapshot(file, store.nodes)
  try { applyClientUpdateProgress(store, JSON.parse(await readFile(`${file}.client-updates.json`, 'utf8'))) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return store
}
