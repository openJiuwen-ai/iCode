// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentArchiveEntry } from '../../operations/applications/deployment/contracts/deployment-history.js'
import { bindDeploymentArchiveReader, deploymentTerminal, coldDeploymentRecords, deploymentArchiveMetadata } from '../../operations/applications/deployment/src/delivery/deployment-archive.js'
import { deploymentPlanId } from '../../operations/applications/deployment/src/runtime/deployment-plan.js'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { sha256 } from '../../engineering/release/src/releases.js'
import { bindDeploymentSnapshotReader, deploymentReleaseSnapshotId, type StoredDeploymentReleaseSnapshot, type StoredDeploymentReleaseSnapshotFile } from '../../operations/applications/deployment/src/delivery/deployment-history.js'
import type { Store } from './types.js'

import { deploymentFields } from '../../operations/applications/deployment/src/delivery/deployment-checkpoint.js'
export { deploymentFields, loadDeploymentState, type DeploymentReference } from '../../operations/applications/deployment/src/delivery/deployment-checkpoint.js'

export async function writeSnapshot(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await publishSnapshot(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2))
}

export async function publishSnapshot(file: string, bytes: string | Buffer, dependency?: { file: string; bytes: Buffer }): Promise<void> {
  const temporary = `${file}.tmp`
  const staged = writeFile(temporary, bytes, { mode: 0o600, flush: true })
  if (dependency) {
    const [data, index] = await Promise.allSettled([publishSnapshot(dependency.file, dependency.bytes), staged])
    if (data.status === 'rejected') {
      if (index.status === 'rejected') throw new AggregateError([data.reason, index.reason], 'failed to stage snapshot')
      try { await unlink(temporary) }
      catch (error) { throw new AggregateError([data.reason, error], 'failed to discard unpublished snapshot') }
      throw data.reason
    }
    if (index.status === 'rejected') throw index.reason
  } else await staged
  await rename(temporary, file)
}

export function splitDeploymentState(store: Store) {
  const hot = { ...store }
  const history: Partial<Store> = {}
  for (const key of deploymentFields) {
    if (store[key] !== undefined) Object.assign(history, { [key]: store[key] })
    delete hot[key]
  }
  delete hot.deploymentReleaseSnapshots
  return { hot, history }
}

const snapshotPath = (file: string, id: string) => {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid deployment snapshot identity')
  return join(`${file}.release-snapshots`, `${id}.json`)
}

async function checkedFileHash(file: string, expected: string): Promise<void> {
  const hash = createHash('sha256')
  try { for await (const bytes of createReadStream(file)) hash.update(bytes) }
  catch (error) { throw new Error('committed release snapshot is unavailable', { cause: error }) }
  if (hash.digest('hex') !== expected) throw new Error('release snapshot integrity check failed')
}

export function bindFileSnapshotReader(file: string, store: Store): void {
  bindArchiveReader(file, store)
  const verifiedCache = new Map<string, { ino: number; size: number; mtimeMs: number; snapshot: StoredDeploymentReleaseSnapshot }>()
  bindDeploymentSnapshotReader(store, async reference => {
    const path = snapshotPath(file, reference.id)
    const info = await stat(path)
    const cacheKey = `${reference.id}\0${reference.sha256}\0${reference.catalogRevision}`
    const cached = verifiedCache.get(cacheKey)
    if (cached && cached.ino === info.ino && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      verifiedCache.delete(cacheKey)
      verifiedCache.set(cacheKey, cached)
      return { ...structuredClone(cached.snapshot), createdAt: reference.createdAt }
    }
    const bytes = await readFile(path)
    if (sha256(bytes) !== reference.sha256) throw new Error('release snapshot integrity check failed')
    const snapshot = JSON.parse(bytes.toString('utf8')) as StoredDeploymentReleaseSnapshot
    if (snapshot.id !== reference.id || snapshot.catalogRevision !== reference.catalogRevision
      || !Array.isArray(snapshot.releases) || !Array.isArray(snapshot.baselineReleases)
      || deploymentReleaseSnapshotId(snapshot.catalogRevision, snapshot.releases, snapshot.baselineReleases) !== snapshot.id) throw new Error('invalid release snapshot content')
    verifiedCache.set(cacheKey, { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, snapshot: structuredClone(snapshot) })
    while (verifiedCache.size > 32) verifiedCache.delete(verifiedCache.keys().next().value!)
    return { ...snapshot, createdAt: reference.createdAt }
  })
}

export async function verifyReleaseSnapshotFiles(file: string, store: Store): Promise<void> {
  for (const reference of store.deploymentReleaseSnapshotFiles ?? []) await checkedFileHash(snapshotPath(file, reference.id), reference.sha256)
  bindFileSnapshotReader(file, store)
}

export async function prepareReleaseSnapshotFiles(file: string, store: Store): Promise<StoredDeploymentReleaseSnapshotFile[]> {
  const references = [...store.deploymentReleaseSnapshotFiles ?? []]
  for (const snapshot of store.deploymentReleaseSnapshots ?? []) {
    if (deploymentReleaseSnapshotId(snapshot.catalogRevision, snapshot.releases, snapshot.baselineReleases) !== snapshot.id) throw new Error('release snapshot integrity check failed')
    const bytes = Buffer.from(JSON.stringify({ id: snapshot.id, catalogRevision: snapshot.catalogRevision, releases: snapshot.releases, baselineReleases: snapshot.baselineReleases }))
    const reference = { id: snapshot.id, catalogRevision: snapshot.catalogRevision, createdAt: snapshot.createdAt, sha256: sha256(bytes) }
    const existing = references.find(item => item.id === snapshot.id)
    if (existing) { if (existing.sha256 !== reference.sha256) throw new Error('release snapshot identity was changed'); continue }
    const path = snapshotPath(file, snapshot.id)
    let prior: Buffer | undefined
    try { prior = await readFile(path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (prior) {
      if (sha256(prior) !== reference.sha256) throw new Error('release snapshot file differs from prepared content')
    } else await writeSnapshot(path, bytes)
    references.push(reference)
  }
  return references
}

const archivePath = (file: string, domain: 'records' | 'plans', digest: string) => {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid deployment archive digest')
  return join(`${file}.deployment-${domain}`, `${digest}.json`)
}
async function immutableFile(path: string, bytes: Buffer): Promise<void> {
  try { await stat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await writeSnapshot(path, bytes); return }
  await checkedFileHash(path, sha256(bytes))
}
export async function readClientRolloutArchive(file: string, id: string): Promise<import('../../operations/applications/deployment/src/client-rollout-batch.js').ClientRolloutArchive | undefined> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid client rollout archive identity')
  let bytes: Buffer
  try { bytes = await readFile(join(`${file}.client-rollouts`, `${id}.json`)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const saved = JSON.parse(bytes.toString('utf8'))
  if (!saved || saved.id !== id || saved.value?.schemaVersion !== 1 || saved.value?.rollout?.id !== id || saved.sha256 !== sha256(Buffer.from(JSON.stringify(saved.value)))) throw new Error('client rollout archive integrity check failed')
  return saved.value
}
export async function writeClientRolloutArchive(file: string, value: import('../../operations/applications/deployment/src/client-rollout-batch.js').ClientRolloutArchive): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(value.rollout.id)) throw new Error('invalid client rollout archive identity')
  const bytes = Buffer.from(JSON.stringify({ id: value.rollout.id, sha256: sha256(Buffer.from(JSON.stringify(value))), value }))
  await immutableFile(join(`${file}.client-rollouts`, `${value.rollout.id}.json`), bytes)
}
export async function readClientUpdateArchive(file: string, id: string): Promise<import('../../operations/applications/deployment/src/delivery/client-update-delivery.js').StoredClientUpdate | undefined> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid client update archive identity')
  let bytes: Buffer
  try { bytes = await readFile(join(`${file}.client-updates`, `${id}.json`)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const saved = JSON.parse(bytes.toString('utf8'))
  if (!saved || saved.id !== id || saved.value?.id !== id || saved.sha256 !== sha256(Buffer.from(JSON.stringify(saved.value)))) throw new Error('client update archive integrity check failed')
  return saved.value
}
export async function readClientUpdateTargetArchive(file: string, targetId: string) {
  if (!/^[a-f0-9]{64}$/.test(targetId)) throw new Error('invalid client update target identity')
  let bytes: Buffer
  try { bytes = await readFile(join(`${file}.client-update-targets`, `${targetId}.json`)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const saved = JSON.parse(bytes.toString('utf8'))
  if (!saved || saved.targetId !== targetId || typeof saved.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(saved.requestId)
    || Object.keys(saved).sort().join() !== 'requestId,targetId') throw new Error('invalid client update target archive reference')
  const row = await readClientUpdateArchive(file, saved.requestId)
  if (!row || !row.devices.some(device => device.targetId === targetId)) throw new Error('client update target archive reference differs')
  return row
}
export async function writeClientUpdateArchive(file: string, row: import('../../operations/applications/deployment/src/delivery/client-update-delivery.js').StoredClientUpdate): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(row.id)) throw new Error('invalid client update archive identity')
  await writeSnapshot(join(`${file}.client-updates`, `${row.id}.json`), { id: row.id, sha256: sha256(Buffer.from(JSON.stringify(row))), value: row })
  for (const device of row.devices) if (device.targetId) {
    if (!/^[a-f0-9]{64}$/.test(device.targetId)) throw new Error('invalid client update target identity')
    await writeSnapshot(join(`${file}.client-update-targets`, `${device.targetId}.json`), { targetId: device.targetId, requestId: row.id })
  }
}
function bindArchiveReader(file: string, store: Store): void {
  bindDeploymentArchiveReader(store, async entry => {
    const bytes = await readFile(archivePath(file, 'records', entry.sha256))
    if (sha256(bytes) !== entry.sha256) throw new Error('deployment record integrity check failed')
    const record = JSON.parse(bytes.toString('utf8'))
    if (record.kind !== entry.kind || record.id !== entry.id || record.planSha256 !== entry.planSha256 || !record.value || typeof record.value !== 'object') throw new Error('invalid deployment archive record')
    if (entry.planSha256) {
      const planBytes = await readFile(archivePath(file, 'plans', entry.planSha256))
      if (sha256(planBytes) !== entry.planSha256) throw new Error('deployment plan integrity check failed')
      record.value.plan = JSON.parse(planBytes.toString('utf8'))
      const { id, ...body } = record.value.plan
      if (deploymentPlanId(body) !== id) throw new Error('deployment archive plan identity mismatch')
    }
    const id = entry.kind === 'preview' ? record.value.id : record.value.plan?.id
    if (id !== entry.id) throw new Error('deployment archive identity mismatch')
    if (entry.kind === 'preview' && entry.releaseSnapshotRetiredAt) record.value.releaseSnapshotRetiredAt = entry.releaseSnapshotRetiredAt
    return record.value
  })
}
export async function verifyDeploymentArchives(file: string, store: Store): Promise<void> {
  const seen = new Set<string>(), plans = new Set<string>()
  for (const entry of store.deploymentArchives ?? []) {
    const key = `${entry.kind}:${entry.id}`
    if (!['preview', 'execution'].includes(entry.kind) || !/^[a-f0-9]{64}$/.test(entry.id) || seen.has(key)
      || !/^[a-f0-9]{64}$/.test(entry.sha256) || entry.planSha256 !== undefined && !/^[a-f0-9]{64}$/.test(entry.planSha256)
      || !Number.isFinite(Date.parse(entry.createdAt)) || typeof entry.createdBy !== 'string' || !entry.audit || entry.audit.kind !== entry.kind || entry.audit.id !== entry.id || !entry.status || entry.kind === 'execution' && (!entry.summary || entry.summary.id !== entry.id || !entry.status.execution || entry.status.execution.plan.id !== entry.id
        || !Array.isArray(entry.status.execution.hosts) || entry.status.execution.hosts.some(host => !deploymentTerminal(host.phase))
        || !Array.isArray(entry.ownership) || !/^[a-f0-9]{64}$/.test(entry.status.execution.requestId))
      || entry.kind === 'preview' && (entry.status.preview?.id !== entry.id || !Array.isArray(entry.predecessorIds) || typeof entry.executable !== 'boolean')) throw new Error('invalid deployment archive index')
    seen.add(key)
    await checkedFileHash(archivePath(file, 'records', entry.sha256), entry.sha256)
    if (entry.planSha256 && !plans.has(entry.planSha256)) { await checkedFileHash(archivePath(file, 'plans', entry.planSha256), entry.planSha256); plans.add(entry.planSha256) }
  }
  bindArchiveReader(file, store)
}
export async function prepareDeploymentArchives(file: string, store: Store): Promise<{ archives: DeploymentArchiveEntry[]; previews: NonNullable<Store['deploymentPreviews']>; executions: NonNullable<Store['deployments']> }> {
  const entries = new Map((store.deploymentArchives ?? []).map(item => [`${item.kind}:${item.id}`, item]))
  const { previews: coldPreviews, executions: coldExecutions } = coldDeploymentRecords(store)
  for (const preview of store.deploymentPreviews ?? []) if (!coldPreviews.includes(preview)) entries.delete(`preview:${preview.id}`)
  for (const execution of store.deployments ?? []) if (!coldExecutions.includes(execution)) entries.delete(`execution:${execution.plan.id}`)
  for (const [kind, records] of [['preview', coldPreviews], ['execution', coldExecutions]] as const) for (const value of records) {
    const plan = value.plan
    let planSha256: string | undefined
    if (plan) { const bytes = Buffer.from(JSON.stringify(plan)); planSha256 = sha256(bytes); await immutableFile(archivePath(file, 'plans', planSha256), bytes) }
    const id = kind === 'preview' ? (value as NonNullable<Store['deploymentPreviews']>[number]).id : plan!.id
    const { plan: _, ...body } = value
    const bytes = Buffer.from(JSON.stringify({ kind, id, planSha256, value: body }))
    const digest = sha256(bytes)
    await immutableFile(archivePath(file, 'records', digest), bytes)
    const entry = deploymentArchiveMetadata(store, kind, value, { sha256: digest, planSha256 })
    entries.set(`${kind}:${id}`, entry)
  }
  return { archives: [...entries.values()], previews: (store.deploymentPreviews ?? []).filter(item => !coldPreviews.includes(item)), executions: (store.deployments ?? []).filter(item => !coldExecutions.includes(item)) }
}
export async function pruneDeploymentArchiveFiles(file: string): Promise<number> {
  const records = new Set<string>(), plans = new Set<string>()
  for (const slot of [0, 1]) {
    let bytes: string
    try { bytes = await readFile(`${file}.deployments.${slot}.json`, 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    const history = JSON.parse(bytes)
    if (!history || !Array.isArray(history.deploymentPreviews) || !Array.isArray(history.deployments) || history.deploymentArchives !== undefined && !Array.isArray(history.deploymentArchives)) throw new Error('invalid deployment checkpoint during archive cleanup')
    for (const entry of history.deploymentArchives ?? []) {
      if (!/^[a-f0-9]{64}$/.test(entry.sha256) || entry.planSha256 !== undefined && !/^[a-f0-9]{64}$/.test(entry.planSha256)) throw new Error('invalid deployment archive cleanup reference')
      records.add(`${entry.sha256}.json`)
      if (entry.planSha256) plans.add(`${entry.planSha256}.json`)
    }
  }
  let removed = 0
  for (const [domain, retained] of [['records', records], ['plans', plans]] as const) {
    const directory = `${file}.deployment-${domain}`
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    for (const entry of entries) if (entry.isFile() && /^[a-f0-9]{64}\.json(?:\.tmp)?$/.test(entry.name) && !retained.has(entry.name)) {
      await unlink(join(directory, entry.name)); removed++
    }
  }
  return removed
}
