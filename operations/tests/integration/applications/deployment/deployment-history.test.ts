// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

import {
  compactDeploymentHistory, DEPLOYMENT_EXECUTION_HISTORY_LIMIT, DEPLOYMENT_PREVIEW_HISTORY_LIMIT,
  deploymentReleaseSnapshot, migrateDeploymentHistory, storeDeploymentReleaseSnapshot,
  pruneDeploymentArtifacts,
  type DeploymentHistoryStore,
} from '../../../../applications/deployment/src/delivery/deployment-history.js'

const digest = (index: number) => index.toString(16).padStart(64, '0')
const at = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
const releases = Array.from({ length: 120 }, (_, index): ReleaseManifest => ({
  componentId: `component-${index}`, version: '1.0.0', hostApi: '5', artifact: 'artifact.json', sha256: digest(index + 1), publisher: 'test',
  dependencies: Array.from({ length: 4 }, (_, dependency) => ({ componentId: `dependency-${dependency}`, range: '^1.0.0', host: 'core' as const })),
}))

function preview(index: number, releaseSnapshotId = ''): StoredDeploymentPreview {
  const id = digest(index + 1)
  return { id, createdBy: 'admin', createdAt: at(index), catalogRevision: digest(999), releaseSnapshotId,
    selection: { nodeIds: ['node'], targets: [{ componentId: 'component-0', version: '1.0.0' }] }, hostTargets: [],
    desiredTargets: [{ nodeId: 'node', targets: [{ componentId: 'component-0', version: '1.0.0' }] }], predecessorIds: [], predecessorHosts: [],
    withdrawnAt: at(index + 1), childPlanId: id }
}

function execution(index: number, nodeId = 'node'): StoredDeploymentExecution {
  const id = digest(index + 1)
  return { requestId: id, serverOperations: [], plan: { schemaVersion: 1, id, createdAt: at(index), createdBy: 'admin', catalogRevision: digest(999), prepareDeadline: at(index + 60),
    hosts: [{ nodeId, role: 'client', requiresConfirmation: false, components: [{ release: releases[0]!, baseline: null, enabled: true, change: true }] }] },
    hosts: [{ nodeId, preparationId: digest(index + 10_000), phase: 'completed', updatedAt: at(index + 1) }] }
}

caseTest('deployment release catalogs migrate to one content-addressed snapshot and survive serialization', { category: 'unit', reason: 'Validates the durable deployment-history schema and exact release identity without starting a server.' }, async () => {
  const legacy = Array.from({ length: 100 }, (_, index) => ({ ...preview(index), releaseSnapshotId: undefined, releases, baselineReleases: releases }))
  const before = Buffer.byteLength(JSON.stringify({ deploymentPreviews: legacy }))
  const store = { deploymentPreviews: legacy, deployments: [] } as unknown as DeploymentHistoryStore
  checkpoint.equal(migrateDeploymentHistory(store), true)
  checkpoint.equal(store.deploymentReleaseSnapshots!.length, 1)
  checkpoint.ok(store.deploymentPreviews!.every(item => item.releaseSnapshotId === store.deploymentReleaseSnapshots![0]!.id))
  const after = Buffer.byteLength(JSON.stringify(store))
  checkpoint.ok(after < before * 0.05, `content addressing should remove repeated catalogs: ${before} -> ${after}`)
  const restored = JSON.parse(JSON.stringify(store)) as DeploymentHistoryStore
  checkpoint.equal(migrateDeploymentHistory(restored), false)
  checkpoint.deepEqual(deploymentReleaseSnapshot(restored, restored.deploymentPreviews![0]!).releases, releases)
  restored.deploymentReleaseSnapshots![0]!.releases[0]!.sha256 = digest(500)
  checkpoint.throws(() => migrateDeploymentHistory(restored), /integrity check failed/)
  if (process.env.ICODE_DEPLOYMENT_STORAGE_PROFILE) await writeFile(process.env.ICODE_DEPLOYMENT_STORAGE_PROFILE, JSON.stringify({ previews: legacy.length, releases: releases.length, beforeBytes: before, afterBytes: after, reductionPercent: (before - after) / before * 100 }, null, 2))
})

caseTest('deployment artifact cleanup removes only unreferenced owned cache files', { category: 'unit', reason: 'Validates cleanup ownership and reference boundaries without touching a real deployment directory.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'deployment-artifact-cleanup-'))
  try {
    const retained = digest(1), stale = digest(2)
    await writeFile(join(root, retained), 'retained'); await writeFile(join(root, stale), 'stale'); await writeFile(join(root, 'operator-note'), 'foreign')
    await mkdir(join(root, digest(3)))
    checkpoint.equal(await pruneDeploymentArtifacts(root, new Set([retained])), 1)
    checkpoint.equal(await readFile(join(root, retained), 'utf8'), 'retained')
    checkpoint.equal(await readFile(join(root, 'operator-note'), 'utf8'), 'foreign')
    checkpoint.equal((await readFile(join(root, stale), 'utf8').catch(error => (error as NodeJS.ErrnoException).code)), 'ENOENT')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('settled previews retire distinct frozen catalogs while active plans retain exact recovery data', { category: 'unit', reason: 'Historical catalog revisions must stop growing Control memory without discarding executable or recoverable plans.' }, () => {
  const store: DeploymentHistoryStore = { deploymentPreviews: [], deployments: [] }
  const first = storeDeploymentReleaseSnapshot(store, digest(901), releases, releases, at(0))
  const secondReleases = releases.map(release => ({ ...release, publisher: 'second' }))
  const second = storeDeploymentReleaseSnapshot(store, digest(902), secondReleases, secondReleases, at(1))
  const third = storeDeploymentReleaseSnapshot(store, digest(903), releases, releases, at(2))
  const completed = preview(0, first.id)
  completed.catalogRevision = digest(901)
  delete completed.withdrawnAt
  const active = preview(1, second.id)
  active.catalogRevision = digest(902)
  delete active.withdrawnAt
  const withdrawn = preview(2, third.id)
  withdrawn.catalogRevision = digest(903)
  delete withdrawn.childPlanId
  store.deploymentPreviews = [completed, active, withdrawn]
  store.deployments = [execution(0), execution(1)]
  store.deployments[1]!.hosts[0]!.phase = 'switching'
  const before = Buffer.byteLength(JSON.stringify(store))
  const result = compactDeploymentHistory(store)
  checkpoint.equal(result.retired, 2)
  checkpoint.equal(result.snapshots, 2)
  checkpoint.deepEqual(store.deploymentReleaseSnapshots!.map(item => item.id), [second.id])
  checkpoint.ok(Buffer.byteLength(JSON.stringify(store)) < before / 2)
  checkpoint.ok(completed.plan === undefined && store.deployments[0]!.plan.hosts.length === 1, 'the frozen execution plan remains durable')
  checkpoint.equal(deploymentReleaseSnapshot(store, active).id, second.id)
  const restored = JSON.parse(JSON.stringify(store)) as DeploymentHistoryStore
  checkpoint.equal(migrateDeploymentHistory(restored), false)
  restored.deploymentReleaseSnapshots = []
  checkpoint.throws(() => migrateDeploymentHistory(restored), /missing or mismatched/)
  restored.deploymentPreviews![1]!.releaseSnapshotRetiredAt = at(3)
  checkpoint.throws(() => migrateDeploymentHistory(restored), /invalid retired/)
})

caseTest('deployment history compaction retains active references and rollback bases while bounding audit state', { category: 'unit', reason: 'Exercises reference-aware retention independently from deployment execution timing.' }, () => {
  const store: DeploymentHistoryStore = { deploymentPreviews: [], deployments: [], hostDeployments: [] }
  const snapshot = storeDeploymentReleaseSnapshot(store, digest(999), releases, releases, at(0))
  store.deploymentPreviews = Array.from({ length: 320 }, (_, index) => preview(index, snapshot.id))
  store.deployments = Array.from({ length: 320 }, (_, index) => execution(index))
  const protectedExecution = execution(0, 'protected-node')
  protectedExecution.hosts[0]!.phase = 'switching'
  store.deployments[0] = protectedExecution
  const queued = store.deploymentPreviews[0]!
  delete queued.withdrawnAt; delete queued.childPlanId
  queued.authorizedAt = at(1); queued.predecessorIds = [protectedExecution.plan.id]
  queued.predecessorHosts = [{ planId: protectedExecution.plan.id, nodeId: 'protected-node' }]

  const result = compactDeploymentHistory(store)
  checkpoint.ok(result.previews > 0); checkpoint.ok(result.executions > 0)
  checkpoint.ok(store.deploymentPreviews!.length <= DEPLOYMENT_PREVIEW_HISTORY_LIMIT + 1)
  checkpoint.ok(store.deployments!.length <= DEPLOYMENT_EXECUTION_HISTORY_LIMIT + 1)
  checkpoint.ok(store.deploymentPreviews!.some(item => item.id === queued.id))
  checkpoint.ok(store.deployments!.some(item => item.plan.id === protectedExecution.plan.id))
  checkpoint.ok(store.deployments!.some(item => item.plan.id === digest(320)), 'latest terminal deployment remains as the rollback basis')
  checkpoint.ok(store.deploymentAuditRecords!.some(item => item.kind === 'execution'))
  checkpoint.equal(store.deploymentReleaseSnapshots!.length, 1)
})

caseTest('deployment request identities survive history compaction until their creation window closes', { category: 'unit', reason: 'Exercises bounded history retention so an uncertain request cannot be created twice after compaction.' }, () => {
  const retained = preview(0), expired = preview(1)
  retained.selection.requestKey = digest(8000); retained.selection.requestExpiresAt = new Date(Date.now() + 60_000).toISOString()
  expired.selection.requestKey = digest(8001); expired.selection.requestExpiresAt = new Date(Date.now() - 60_000).toISOString()
  const store: DeploymentHistoryStore = { deploymentPreviews: [retained, expired, ...Array.from({ length: DEPLOYMENT_PREVIEW_HISTORY_LIMIT + 2 }, (_, index) => preview(index + 2))], deployments: [] }
  for (const value of store.deploymentPreviews!) delete value.childPlanId
  compactDeploymentHistory(store)
  checkpoint.ok(store.deploymentPreviews!.some(item => item.id === retained.id))
  checkpoint.ok(!store.deploymentPreviews!.some(item => item.id === expired.id))
})
