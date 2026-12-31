// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, clockSql, insertOnce, tableName } from './portable.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { randomUUID } from 'node:crypto'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedConnections, checkedSourceRef, isValidConnectorId, sourceIdentityKey, type AccessibleRepository, type EnterpriseConnection, type Page, type SourceSummary, type SourceRef } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { checkedTaskSyncCommand } from '../../contracts/task-sync.js'
import type { ProjectRead, ProjectRepository } from '@icode-teams/plugin-sdk/foundation/workspace'
import { bad, contributor, projectAccess } from './task-kernel-common.js'
import { recordSynchronizedIssue } from './task-sync-item.js'

export const taskSyncMigration = { version: '0020_task_sync_jobs', statements: [
  `CREATE TABLE task_sync_jobs (job_id text PRIMARY KEY, project_id text NOT NULL, subject text NOT NULL, connection_id text NOT NULL, connection_revision integer NOT NULL, repository_id text NOT NULL, repository_binding jsonb NOT NULL, instance text NOT NULL, page integer NOT NULL DEFAULT 1, item_index integer NOT NULL DEFAULT 0, items jsonb, next_page integer, state text NOT NULL CHECK(state IN ('running','complete','cancelled')), created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE task_sync_job_items (job_id text NOT NULL REFERENCES task_sync_jobs(job_id), source_key text NOT NULL, task_id text NOT NULL REFERENCES task_kernel_tasks(id), effect text NOT NULL CHECK(effect IN ('created','updated','unchanged')), PRIMARY KEY(job_id,source_key))`,
  `CREATE TABLE task_sync_item_leases (project_id text NOT NULL, source_key text NOT NULL, job_id text NOT NULL REFERENCES task_sync_jobs(job_id), lease_id text NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY(project_id,source_key))`,
] } as const
interface Job { job_id: string; project_id: string; subject: string; connection_id: string; connection_revision: number; repository_id: string; repository_binding: ProjectRepository; instance: string; page: number; item_index: number; items: SourceRef[] | null; next_page: number | null; state: 'running' | 'complete' | 'cancelled' }
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
const object = (value: unknown): Record<string, unknown> => !value || typeof value !== 'object' || Array.isArray(value) ? bad(400, 'invalid-input', 'invalid synchronization command') : value as Record<string, unknown>
const exact = (value: Record<string, unknown>, keys: string[]) => { if (Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) bad(400, 'invalid-input', 'invalid synchronization command') }
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}` : JSON.stringify(value)
async function projectRepository(peer: CallBusinessPlugin, subject: string, projectId: string, repositoryId?: string): Promise<ProjectRepository> {
  const value = await peer('project-management-server', { action: 'project.get', projectId }) as ProjectRead
  if (value?.contractVersion !== 1 || value.subject !== subject || value.project?.projectId !== projectId || value.permissions?.read !== true || !Array.isArray(value.project.repositories)) return bad(502, 'dependency-invalid', 'invalid project repository response')
  const repositories = value.project.repositories
  return (repositoryId ? repositories.find(r => r.repositoryId === repositoryId) : repositories.length === 1 ? repositories[0] : undefined) ?? bad(409, 'project-repository-changed', '请选择当前项目的一个仓库')
}

export class TaskSyncService {
  constructor(
    private readonly database: PluginDatabase,
    private readonly hasPeerPlugin?: (componentId: string) => boolean,
  ) {}
  async call(raw: unknown, subject: string, peer: CallBusinessPlugin): Promise<unknown> {
    try { checkedTaskSyncCommand(raw) } catch { return bad(400, 'invalid-input', 'invalid synchronization command') }
    const c = object(raw); exact(c, ['contractVersion', 'action', 'scope', 'input'])
    const scope = object(c.scope), input = object(c.input); exact(scope, ['projectId'])
    if (c.contractVersion !== 1 || !id(scope.projectId) || !['task.sync.connections', 'task.sync.start', 'task.sync.latest', 'task.sync.status', 'task.sync.cancel', 'task.sync.retry'].includes(String(c.action))) return bad(400, 'invalid-input', 'invalid synchronization command')
    const projectId = scope.projectId
    const { teamId } = await projectAccess(peer, subject, projectId)
    contributor(await projectAccess(peer, subject, projectId))
    if (c.action === 'task.sync.latest') {
      exact(input, [])
      const row = (await runSql<{ job_id: string }>(this.database, `SELECT job_id FROM ${tableName(this.database,'task_sync_jobs')} WHERE project_id=$1 AND subject=$2 ORDER BY created_at DESC,job_id DESC LIMIT 1`, [projectId, subject])).rows[0]
      contributor(await projectAccess(peer, subject, projectId))
      return { contractVersion: 1, jobId: row?.job_id ?? null }
    }
    if (c.action === 'task.sync.connections') {
      exact(input, [])
      if (this.hasPeerPlugin && !this.hasPeerPlugin('enterprise-connections-server')) return bad(503, 'dependency-unavailable', 'enterprise-connections-server is not available')
      const result = checkedConnections(await peer('enterprise-connections-server', { contractVersion: 2, teamId, projectId, action: 'connection.list' }), teamId)
      const connections = result.connections as EnterpriseConnection[]
      if (connections.some(value => !id(value.connectionId) || !isValidConnectorId(value.provider) || typeof value.instance !== 'string' || typeof value.login !== 'string' || !Number.isSafeInteger(value.revision) || value.revision < 1)) return bad(502, 'dependency-invalid', 'invalid connection response')
      contributor(await projectAccess(peer, subject, projectId))
      return { contractVersion: 1, configured: result.systems.length > 0, connections: connections.map(({ connectionId, name, login, instance, revision }) => ({ connectionId, name, login, instance, revision })) }
    }
    if (c.action === 'task.sync.start') {
      exact(input, ['jobId', 'connectionId', 'connectionRevision', ...(input.projectRepositoryId !== undefined ? ['projectRepositoryId'] : [])])
      if (!id(input.jobId) || !id(input.connectionId) || !Number.isSafeInteger(input.connectionRevision) || Number(input.connectionRevision) < 1) return bad(400, 'invalid-input', 'invalid synchronization identity')
      if (this.hasPeerPlugin && !this.hasPeerPlugin('enterprise-connections-server')) return bad(503, 'dependency-unavailable', 'enterprise-connections-server is not available')
      const connections = await this.call({ contractVersion: 1, action: 'task.sync.connections', scope, input: {} }, subject, peer) as { connections: Array<{ connectionId: string; revision: number; instance: string }> }
      const connection = connections.connections.find(item => item.connectionId === input.connectionId && item.revision === input.connectionRevision)
      if (!connection) return bad(409, 'connection-changed', 'connection changed or is not available to this member')
      const binding = await projectRepository(peer, subject, projectId, input.projectRepositoryId as string | undefined)
      const repository = await peer('enterprise-connections-server', { contractVersion: 2, teamId, action: 'repository.resolve', projectId, projectRepositoryId: binding.repositoryId, connectionId: connection.connectionId }) as AccessibleRepository
      if (!repository || !/^[1-9][0-9]*$/.test(repository.repositoryId) || repository.instance !== connection.instance) return bad(502, 'dependency-invalid', 'invalid project repository response')
      contributor(await projectAccess(peer, subject, projectId))
      if (canonical(await projectRepository(peer, subject, projectId, binding.repositoryId)) !== canonical(binding)) return bad(409, 'project-repository-changed', 'project repository changed during synchronization')
      await insertOnce(this.database, `INSERT INTO ${tableName(this.database,'task_sync_jobs')}(job_id,project_id,subject,connection_id,connection_revision,repository_id,repository_binding,instance,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'running')${this.database.dialect==='mysql' ? '' : ' ON CONFLICT DO NOTHING'}`, [input.jobId, projectId, subject, connection.connectionId, connection.revision, repository.repositoryId, JSON.stringify(binding), repository.instance])
      const existing = (await runSql<Job>(this.database, `SELECT * FROM ${tableName(this.database,'task_sync_jobs')} WHERE job_id=$1`, [input.jobId])).rows[0]
      if (!existing || existing.subject !== subject || existing.project_id !== projectId || existing.connection_id !== connection.connectionId || existing.connection_revision !== connection.revision || existing.repository_id !== repository.repositoryId || canonical(existing.repository_binding) !== canonical(binding) || existing.instance !== repository.instance) return bad(409, 'operation-conflict', 'synchronization identity already used')
      return { contractVersion: 1, jobId: existing.job_id }
    }
    exact(input, ['jobId']); if (!id(input.jobId)) return bad(400, 'invalid-input', 'invalid synchronization identity')
    if (c.action === 'task.sync.cancel') await runSql(this.database, `UPDATE ${tableName(this.database,'task_sync_jobs')} SET state='cancelled' WHERE job_id=$1 AND project_id=$2 AND subject=$3 AND state='running'`, [input.jobId, projectId, subject])
    const job = (await runSql<Job>(this.database, `SELECT * FROM ${tableName(this.database,'task_sync_jobs')} WHERE job_id=$1 AND project_id=$2 AND subject=$3`, [input.jobId, projectId, subject])).rows[0]
    if (!job) return bad(404, 'not-found', 'synchronization not found')
    if (c.action === 'task.sync.retry' && job.state === 'cancelled') return bad(409, 'sync-not-retryable', 'synchronization is not retryable')
    const counts = (await runSql<{ effect: string; count: string }>(this.database, `SELECT effect,count(*) AS count FROM ${tableName(this.database,'task_sync_job_items')} WHERE job_id=$1 GROUP BY effect`, [job.job_id])).rows
    contributor(await projectAccess(peer, subject, projectId))
    return { contractVersion: 1, jobId: job.job_id, projectId, state: job.state, page: job.page, created: Number(counts.find(row => row.effect === 'created')?.count ?? 0), updated: Number(counts.find(row => row.effect === 'updated')?.count ?? 0), unchanged: Number(counts.find(row => row.effect === 'unchanged')?.count ?? 0) }
  }
  async batch(raw: unknown, subject: string, peer: CallBusinessPlugin, signal: AbortSignal): Promise<{ more: boolean; cancelled?: boolean }> {
    const c = object(raw); exact(c, ['jobId']); if (!id(c.jobId)) return bad(400, 'invalid-input', 'invalid synchronization identity')
    signal.throwIfAborted()
    const job = (await runSql<Job>(this.database, `SELECT * FROM ${tableName(this.database,'task_sync_jobs')} WHERE job_id=$1 AND subject=$2`, [c.jobId, subject], { signal })).rows[0]
    if (!job) return bad(404, 'not-found', 'synchronization not found')
    if (job.state === 'cancelled') return { more: false, cancelled: true }
    if (job.state !== 'running') return { more: false }
    const { teamId } = await projectAccess(peer, subject, job.project_id)
    contributor(await projectAccess(peer, subject, job.project_id))
    const connections = await this.call({ contractVersion: 1, action: 'task.sync.connections', scope: { projectId: job.project_id }, input: {} }, subject, peer) as { connections: Array<{ connectionId: string; revision: number; instance: string }> }
    if (!connections.connections.some(item => item.connectionId === job.connection_id && item.revision === job.connection_revision && item.instance === job.instance)) return bad(409, 'connection-changed', 'connection changed during synchronization')
    if (canonical(await projectRepository(peer, subject, job.project_id, job.repository_binding.repositoryId)) !== canonical(job.repository_binding)) return bad(409, 'project-repository-changed', 'project repository changed during synchronization')
    if (this.hasPeerPlugin && !this.hasPeerPlugin('enterprise-connections-server')) return bad(503, 'dependency-unavailable', 'enterprise-connections-server is not available')
    const repository = await peer('enterprise-connections-server', { contractVersion: 2, teamId, action: 'repository.resolve', projectId: job.project_id, projectRepositoryId: job.repository_binding.repositoryId, connectionId: job.connection_id }) as AccessibleRepository
    if (!repository || repository.repositoryId !== job.repository_id || repository.instance !== job.instance) return bad(409, 'project-repository-changed', 'project repository changed during synchronization')
    signal.throwIfAborted()
    if (!job.items) {
      const page = await peer('enterprise-connections-server', { contractVersion: 2, teamId, action: 'source.sync-list', projectId: job.project_id, projectRepositoryId: job.repository_binding.repositoryId, connectionId: job.connection_id, connectionRevision: job.connection_revision, repositoryId: job.repository_id, page: job.page }) as Page<SourceSummary>
      signal.throwIfAborted()
      if (!page || !Array.isArray(page.items) || page.items.length > 5 || page.nextPage !== undefined && page.nextPage !== job.page + 1) return bad(502, 'dependency-invalid', 'invalid source page')
      let refs: SourceRef[]
      try { refs = page.items.map(item => checkedSourceRef(item.sourceRef)) } catch { return bad(502, 'dependency-invalid', 'invalid source identity') }
      if (refs.some(ref => ref.kind !== 'issue' || ref.instance !== job.instance || ref.repositoryId !== job.repository_id) || new Set(refs.map(ref => ref.number)).size !== refs.length) return bad(502, 'dependency-invalid', 'source page identity changed')
      await runSql(this.database, `UPDATE ${tableName(this.database,'task_sync_jobs')} SET items=$3,next_page=$4,item_index=0 WHERE job_id=$1 AND subject=$2 AND state='running' AND page=$5 AND items IS NULL`, [job.job_id, subject, JSON.stringify(refs), page.nextPage ?? null, job.page], { signal })
      return { more: true }
    }
    if (job.item_index >= job.items.length) {
      if (job.next_page === null) { await runSql(this.database, `UPDATE ${tableName(this.database,'task_sync_jobs')} SET state='complete' WHERE job_id=$1 AND subject=$2 AND state='running'`, [job.job_id, subject], { signal }); return { more: false } }
      await runSql(this.database, `UPDATE ${tableName(this.database,'task_sync_jobs')} SET page=$3,items=NULL,next_page=NULL,item_index=0 WHERE job_id=$1 AND subject=$2 AND state='running' AND page=$4`, [job.job_id, subject, job.next_page, job.page], { signal })
      return { more: true }
    }
    const ref = checkedSourceRef(job.items[job.item_index])
    const key = sourceIdentityKey(ref), leaseId = randomUUID()
    const db = this.database
    const lease = db.dialect !== 'postgres' ? await db.transaction(async tx => {
      const table = tableName(tx,'task_sync_item_leases')
      const expiry = tx.dialect==='mysql' ? "CONCAT(LEFT(DATE_FORMAT(UTC_TIMESTAMP(3)+INTERVAL 45 SECOND,'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')" : "strftime('%Y-%m-%dT%H:%M:%fZ','now','+45 seconds')"
      const args = [job.project_id,key,job.job_id,leaseId]
      const updated = await runSql(tx,`UPDATE ${table} SET job_id=$3,lease_id=$4,expires_at=${expiry} WHERE project_id=$1 AND source_key=$2 AND expires_at<${clockSql(tx)}`,args)
      if (updated.rowCount) return updated
      return insertOnce(tx,`INSERT INTO ${table}(project_id,source_key,job_id,lease_id,expires_at) VALUES($1,$2,$3,$4,${expiry})${tx.dialect==='mysql'?'':' ON CONFLICT DO NOTHING'}`,args)
    },{signal}) : await this.database.query(`INSERT INTO task_sync_item_leases(project_id,source_key,job_id,lease_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '45 seconds') ON CONFLICT(project_id,source_key) DO UPDATE SET job_id=EXCLUDED.job_id,lease_id=EXCLUDED.lease_id,expires_at=EXCLUDED.expires_at WHERE task_sync_item_leases.expires_at<now() RETURNING job_id`, [job.project_id, key, job.job_id, leaseId], { signal })
    if (!lease.rowCount) return { more: true }
    try {
      const observation = await peer('enterprise-connections-server', { contractVersion: 2, teamId, action: 'source.sync-observe', projectId: job.project_id, projectRepositoryId: job.repository_binding.repositoryId, connectionId: job.connection_id, connectionRevision: job.connection_revision, sourceRef: ref, operationId: `sync:${job.job_id}:${ref.number}`, shareScope: 'project-members' })
      signal.throwIfAborted()
      await recordSynchronizedIssue(this.database, job.project_id, observation, subject, peer, { jobId: job.job_id, leaseId, signal })
    } catch (error) {
      try { await runSql(this.database, `DELETE FROM ${tableName(this.database,'task_sync_item_leases')} WHERE project_id=$1 AND source_key=$2 AND job_id=$3 AND lease_id=$4`, [job.project_id, key, job.job_id, leaseId]) } catch (cleanup) { throw new AggregateError([error, cleanup], 'source synchronization and lease cleanup failed') }
      throw error
    }
    await runSql(this.database, `UPDATE ${tableName(this.database,'task_sync_jobs')} SET item_index=item_index+1 WHERE job_id=$1 AND subject=$2 AND state='running' AND page=$3 AND item_index=$4`, [job.job_id, subject, job.page, job.item_index], { signal })
    return { more: true }
  }
}
