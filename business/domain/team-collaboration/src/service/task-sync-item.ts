// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, mutationLock, seedSequence, insertOnce, clockSql, tableName, rowLock } from './portable.js'
import { createHash, randomUUID } from 'node:crypto'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { isValidIsoCalendarDate } from '@icode-teams/plugin-sdk/host'
import { checkedObservation, observationDigestPayload, sourceIdentityKey, type SourceObservation } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { checkedTaskExternalSourceProjection, type SourceMappingHints, type TaskExternalSourceProjection, type TaskPriority, type TaskSourceFacet } from '../../contracts/task-kernel.js'
import { checkedTaskSyncCommand } from '../../contracts/task-sync.js'
import { bad, change, contributor, projectAccess, sequence } from './task-kernel-common.js'
import type { KernelInput } from './task-kernel-common.js'
import { prepareConfiguredTemplate, verifyConfigurationBasis } from './task-kernel-configuration.js'

const PRIORITY_RANK: Record<TaskPriority, number> = { p0: 0, p1: 1, p2: 2, p3: 3 }
const PROVIDER_NAMES: Record<string, string> = { github: 'GitHub', codehub: 'CodeHub', gitcode: 'GitCode' }
export function observationToExternalSource(observation: SourceObservation): { projection: TaskExternalSourceProjection; hints: SourceMappingHints } {
  const providerName = PROVIDER_NAMES[observation.sourceRef.provider] ?? observation.sourceRef.provider
  const facets: TaskSourceFacet[] = []
  const labels = observation.evidence.labels?.map(item => item.trim()).filter(Boolean) ?? []
  if (labels.length) {
    facets.push({ key: 'labels', label: `${providerName} 标签`, kind: 'tags', value: labels.slice(0, 20), showInList: true, filterable: true })
  }
  if (observation.evidence.milestone?.title) {
    facets.push({ key: 'milestone', label: 'Milestone', kind: 'enum', value: observation.evidence.milestone.title, showInList: true, filterable: true })
  }
  const assignees = observation.evidence.assignees?.map(item => item.trim()).filter(Boolean) ?? []
  if (assignees.length) {
    facets.push({ key: 'assignees', label: '外部指派', kind: 'tags', value: assignees.slice(0, 20), showInList: false, filterable: true })
  }
  if (observation.evidence.author) {
    facets.push({ key: 'author', label: '提出人', kind: 'text', value: observation.evidence.author, showInList: false, filterable: true })
  }
  const projection = checkedTaskExternalSourceProjection({
    providerId: observation.sourceRef.provider,
    providerName,
    kind: observation.sourceRef.kind,
    externalKey: `#${observation.sourceRef.number}`,
    identityKey: sourceIdentityKey(observation.sourceRef),
    url: observation.evidence.url,
    externalState: observation.evidence.state,
    externalStateTone: observation.evidence.state === 'closed' ? 'success' : 'info',
    facets,
    observedAt: observation.observedAt,
  })
  const hints: SourceMappingHints = {}
  const mappedLabels: string[] = []
  for (const label of labels) {
    const lower = label.toLowerCase()
    if (lower === 'p0' || lower === 'p1' || lower === 'p2' || lower === 'p3') {
      if (!hints.priority || PRIORITY_RANK[lower] < PRIORITY_RANK[hints.priority]) hints.priority = lower
      continue
    }
    if (label.length <= 40 && mappedLabels.length < 20 && !mappedLabels.includes(label)) {
      mappedLabels.push(label)
    }
  }
  if (mappedLabels.length) hints.labels = mappedLabels
  if (observation.evidence.milestone?.dueOn && isValidIsoCalendarDate(observation.evidence.milestone.dueOn)) {
    hints.deliveryDate = observation.evidence.milestone.dueOn
  }
  return { projection, hints }
}
export const githubObservationToExternalSource = observationToExternalSource

export const taskSyncItemMigration = { version: '0019_task_sync_items', statements: [
  `ALTER TABLE task_kernel_tasks ADD COLUMN source_history boolean NOT NULL DEFAULT false`,
  `ALTER TABLE task_kernel_tasks ADD COLUMN source_sync boolean NOT NULL DEFAULT false`,
  `CREATE TABLE task_kernel_sync_origins (project_id text NOT NULL, source_key text NOT NULL, task_id text NOT NULL UNIQUE REFERENCES task_kernel_tasks(id), latest_digest text NOT NULL, latest_external_version text NOT NULL, historical boolean NOT NULL, PRIMARY KEY(project_id,source_key))`,
  `CREATE TABLE task_kernel_sync_versions (project_id text NOT NULL, source_key text NOT NULL, digest text NOT NULL, observation jsonb NOT NULL, PRIMARY KEY(project_id,source_key,digest), FOREIGN KEY(project_id,source_key) REFERENCES task_kernel_sync_origins(project_id,source_key))`,
] } as const

export async function recordSynchronizedIssue(database: PluginDatabase, projectId: string, raw: unknown, subject: string, peer: CallBusinessPlugin, job?: { jobId: string; leaseId: string; signal: AbortSignal }): Promise<{ taskId: string; effect: 'created' | 'updated' | 'unchanged' }> {
  let observation: SourceObservation
  try { observation = checkedObservation(raw) } catch { return bad(502, 'dependency-invalid', 'invalid source observation') }
  if (observation.sourceRef.kind !== 'issue' || observation.sharing.projectId !== projectId || observation.sharing.authorizedBy !== subject || observation.sharing.scope !== 'project-members' || !observation.evidence.title.trim() || !Number.isFinite(Date.parse(observation.externalVersion)) || createHash('sha256').update(observationDigestPayload(observation)).digest('hex') !== observation.digest) return bad(502, 'dependency-invalid', 'source observation does not match the sync authority')
  const access = await projectAccess(peer, subject, projectId)
  contributor(access)
  const key = sourceIdentityKey(observation.sourceRef)
  const exists = await runSql(database, `SELECT task_id FROM ${tableName(database,'task_kernel_sync_origins')} WHERE project_id=$1 AND source_key=$2`, [projectId, key])
  const prepared = exists.rowCount ? undefined : await prepareConfiguredTemplate(database, peer, access, projectId, `source-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`, subject, { ownerId: null } as KernelInput)
  return database.transaction(async tx => {
    if (job) {
      const current = (await runSql<{ state: string; subject: string; project_id: string }>(tx, `SELECT state,subject,project_id FROM ${tableName(tx,'task_sync_jobs')} WHERE job_id=$1${rowLock(tx,'UPDATE')}`, [job.jobId])).rows[0]
      if (!current || current.state !== 'running' || current.subject !== subject || current.project_id !== projectId) return bad(409, 'sync-stopped', 'synchronization is no longer active')
      const lease = await runSql(tx, `SELECT 1 FROM ${tableName(tx,'task_sync_item_leases')} WHERE project_id=$1 AND source_key=$2 AND job_id=$3 AND lease_id=$4 AND expires_at>${clockSql(tx)}${rowLock(tx,'UPDATE')}`, [projectId, key, job.jobId, job.leaseId])
      if (!lease.rowCount) return bad(409, 'sync-lease-expired', 'source synchronization lease expired')
      const item = (await runSql<{ task_id: string; effect: 'created' | 'updated' | 'unchanged' }>(tx, `SELECT task_id,effect FROM ${tableName(tx,'task_sync_job_items')} WHERE job_id=$1 AND source_key=$2`, [job.jobId, key])).rows[0]
      if (item) { await runSql(tx, `DELETE FROM ${tableName(tx,'task_sync_item_leases')} WHERE project_id=$1 AND source_key=$2 AND job_id=$3`, [projectId, key, job.jobId]); return { taskId: item.task_id, effect: item.effect } }
    }
    const finish = async (taskId: string, effect: 'created' | 'updated' | 'unchanged') => {
      if (job) await runSql(tx, `INSERT INTO ${tableName(tx,'task_sync_job_items')}(job_id,source_key,task_id,effect) VALUES($1,$2,$3,$4)`, [job.jobId, key, taskId, effect])
      if (job) await runSql(tx, `DELETE FROM ${tableName(tx,'task_sync_item_leases')} WHERE project_id=$1 AND source_key=$2 AND job_id=$3`, [projectId, key, job.jobId])
      return { taskId, effect }
    }
    await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-sync-origin', projectId, key])])
    const prior = (await runSql<{ task_id: string; latest_digest: string; latest_external_version: string; historical: boolean }>(tx, `SELECT task_id,latest_digest,latest_external_version,historical FROM ${tableName(tx,'task_kernel_sync_origins')} WHERE project_id=$1 AND source_key=$2${rowLock(tx,'UPDATE')}`, [projectId, key])).rows[0]
    if (prior) {
      if (Date.parse(observation.externalVersion) < Date.parse(prior.latest_external_version) || prior.latest_digest === observation.digest) return finish(prior.task_id, 'unchanged')
      const { projection } = observationToExternalSource(observation)
      await insertOnce(tx, `INSERT INTO ${tableName(tx,'task_kernel_sync_versions')}(project_id,source_key,digest,observation) VALUES($1,$2,$3,$4)${tx.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [projectId, key, observation.digest, JSON.stringify(observation)])
      await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_sync_origins')} SET latest_digest=$3,latest_external_version=$4,historical=historical AND $5 WHERE project_id=$1 AND source_key=$2`, [projectId, key, observation.digest, observation.externalVersion, observation.evidence.state === 'closed'])
      await runSql(tx, `UPDATE ${tableName(tx,'task_kernel_tasks')} SET title=$2,source_history=source_history AND $3,external_source=$4,revision=revision+1,updated_at=${clockSql(tx)} WHERE id=$1`, [prior.task_id, observation.evidence.title, observation.evidence.state === 'closed', JSON.stringify(projection)])
      const seq = await sequence(tx, prior.task_id)
      await change(tx, prior.task_id, seq, 'task.updated', { taskId: prior.task_id }, subject)
      return finish(prior.task_id, 'updated')
    }
    if (!prepared?.configuration) return bad(409, 'basis-changed', 'source task configuration was not prepared; retry synchronization')
    await verifyConfigurationBasis(tx, database, projectId, prepared)
    const { projection, hints } = observationToExternalSource(observation)
    const taskId = randomUUID()
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_tasks')}(id,project_id,display_key,title,owner_id,purpose,type_key,type_name,template_ref,revision,requirement_revision,flow_revision,cycle,status,started,priority,delivery_date,labels,external_source,created_by,source_history,source_sync) VALUES($1,$2,$1,$3,NULL,'ordinary',$8,$4,$5,1,1,1,1,'not-started',false,$9,$10,$11,$12,$6,$7,true)`, [taskId, projectId, observation.evidence.title, prepared.configuration.type.name, JSON.stringify(prepared.reference), subject, observation.evidence.state === 'closed', prepared.reference.id, hints.priority ?? null, hints.deliveryDate ?? null, hints.labels ?? [], JSON.stringify(projection)])
    await seedSequence(tx,taskId)
    for (const node of prepared.nodes) {
      const roundId = randomUUID()
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_nodes')}(task_id,node_id,title,owner_id,required,active,revision,round_id) VALUES($1,$2,$3,$4,$5,true,1,$6)`, [taskId, node.nodeId, node.title, node.ownerId, node.required, roundId])
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_rounds')}(task_id,node_id,round_id,round_no,cycle,state,reason) VALUES($1,$2,$3,1,1,'pending','source-sync')`, [taskId, node.nodeId, roundId])
    }
    const snapshots: Array<readonly [string, unknown]> = [
      ['requirement', { revision: 1, origin: 'source-sync', reason: 'source-sync' }],
      ['flow', { revision: 1, nodes: prepared.nodes, edges: prepared.edges, reason: 'source-sync', templateRef: prepared.reference }],
      ['policy', { revision: 1, id: 'default-single-node-v1', rules: { nodeOwnerOrBusinessOwnerDirect: true, memberContribute: true, assignment: 'member', memberFlow: 'add-only', businessOwnerTaskDecision: true, requiredResult: true, dependency: 'declared-join', conditional: 'owner-attested', rework: 'manual' }, configuration: prepared.configuration }],
      ['template', { templateRef: prepared.reference, source: prepared.source, manifest: prepared.manifest }],
    ]
    for (const [kind, body] of snapshots) await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_versions')}(task_id,kind,revision,body,actor_id) VALUES($1,$2,1,$3,$4)`, [taskId, kind, JSON.stringify(body), subject])
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_sync_origins')}(project_id,source_key,task_id,latest_digest,latest_external_version,historical) VALUES($1,$2,$3,$4,$5,$6)`, [projectId, key, taskId, observation.digest, observation.externalVersion, observation.evidence.state === 'closed'])
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_sync_versions')}(project_id,source_key,digest,observation) VALUES($1,$2,$3,$4)`, [projectId, key, observation.digest, JSON.stringify(observation)])
    const seq = await sequence(tx, taskId)
    await change(tx, taskId, seq, 'task.created', { taskId }, subject)
    return finish(taskId, 'created')
  }, job ? { signal: job.signal } : undefined)
}

export async function readSynchronizedIssue(database: PluginDatabase, raw: unknown, subject: string, peer: CallBusinessPlugin): Promise<unknown> {
  try { checkedTaskSyncCommand(raw) } catch { return bad(400, 'invalid-input', 'invalid synchronized source request') }
  const c = raw as { contractVersion?: unknown; action?: unknown; scope?: { projectId?: unknown; taskId?: unknown }; input?: { includeBody?: unknown } }
  if (!c || c.contractVersion !== 1 || c.action !== 'task.sync-source.get' || !c.scope || typeof c.scope.projectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c.scope.projectId) || typeof c.scope.taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c.scope.taskId) || !c.input || typeof c.input.includeBody !== 'boolean' || Object.keys(c).sort().join(',') !== 'action,contractVersion,input,scope' || Object.keys(c.scope).sort().join(',') !== 'projectId,taskId' || Object.keys(c.input).join(',') !== 'includeBody') return bad(400, 'invalid-input', 'invalid synchronized source request')
  const projectId = c.scope.projectId, taskId = c.scope.taskId
  contributor(await projectAccess(peer, subject, projectId))
  const body = c.input.includeBody ? 'v.observation'
    : database.dialect === 'postgres' ? "v.observation #- '{evidence,text}'" : "json_remove(v.observation,'$.evidence.text')"
  const result = await runSql<{ observation: SourceObservation }>(database, `SELECT ${body} AS observation FROM ${tableName(database,'task_kernel_sync_origins')} o JOIN ${tableName(database,'task_kernel_sync_versions')} v ON v.project_id=o.project_id AND v.source_key=o.source_key AND v.digest=o.latest_digest WHERE o.project_id=$1 AND o.task_id=$2`, [projectId, taskId])
  contributor(await projectAccess(peer, subject, projectId))
  return { contractVersion: 1, source: result.rows[0]?.observation ?? null }
}
