// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, historyTime, mutationLock, returnWrite, insertOnce, replayRow, tableName, rowLock } from './portable.js'
import { taskAssistantSessionScope } from '../shared/assistant-scope.js'
import { createHash } from 'node:crypto'
import { checkTaskSessionDates } from '../../contracts/task-session-query.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ProjectSessionEntry, ProjectSessionTaskMeta } from '@icode-teams/internal-session-ui/session-sharing'
import { TrialBasisContent, trialBasisDigest } from './trial-basis-content.js'
import type { TaskMaterialsService } from './task-materials.js'
import type { TaskSessionLink } from '../../contracts/task-session.js'
import type { TaskWorkflowNode } from '../../contracts/task-kernel.js'
import { loadTask } from './task-kernel-common.js'
import { loadFlow } from './task-kernel-flow.js'
import { collectUpstreamHandoff, type UpstreamHandoffResult } from './task-kernel-handoff.js'

type Json = Record<string, unknown>
type Scope = { projectId: string; taskId: string; nodeId?: string; linkId: string }
interface SessionScopeRow { link_id: string; project_id: string; task_id: string; node_id: string | null; round_id: string | null }
interface TaskSessionReferenceRow {
  referenceId: string
  projectId: string
  sessionId: string
  taskId: string
  nodeId: string | null
  roundId: string | null
  linkId: string
  createdBy: string
  createdAt: string
  removedAt?: string
}
interface Preparation extends SessionScopeRow { actor_id: string; request_id: string; request: Json }
interface TaskGuidance { id: string; componentId: string }
interface Kernel { call(raw: unknown, subject: string, peer: CallBusinessPlugin): Promise<unknown> }
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const capacityExceeded = (message: string): never => {
  throw Object.assign(new Error(message), { status: 413, code: 'capacity-exceeded' })
}
const staleContext = (): never => {
  throw Object.assign(new Error('任务进展或节点轮次已变化，请重新准备最新任务上下文。'), { status: 409, code: 'task-context-stale' })
}
const obj = (v: unknown): Json => v && typeof v === 'object' && !Array.isArray(v) ? v as Json : fail(400, 'object required')
const str = (v: unknown): string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !v.includes('\0') ? v : fail(400, 'invalid identifier')
const canonical = (v: unknown): string => JSON.stringify(v, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
const cleanSyncText = (raw: string | null | undefined, maxLen: number): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/\0/g, '').trim().slice(0, maxLen).trim()
  return cleaned.length > 0 ? cleaned : undefined
}
const exact = (value: Json, fields: string) => { if (Object.keys(value).sort().join(',') !== fields.split(',').sort().join(',')) fail(400, 'invalid fields') }
const storedDirectoryRecord = (value: unknown): Json => {
  const record = obj(value), directory = obj(record.directory)
  if (!Object.hasOwn(directory, 'repositoryId')) return record
  exact(directory, 'repositoryId,bindingId,expectedRevision'); str(directory.repositoryId)
  return { ...record, directory: { bindingId: directory.bindingId, expectedRevision: directory.expectedRevision } }
}
const scopeOf = (raw: unknown): Scope => { const v = obj(raw); exact(v, v.nodeId === undefined ? 'projectId,taskId,linkId' : 'projectId,taskId,nodeId,linkId'); return { projectId: str(v.projectId), taskId: str(v.taskId), ...(v.nodeId === undefined ? {} : { nodeId: str(v.nodeId) }), linkId: str(v.linkId) } }

export const taskSessionMigration = { version: '0015_task_sessions', statements: [
  `CREATE TABLE task_session_links(link_id text PRIMARY KEY, project_id text NOT NULL, task_id text NOT NULL, node_id text NOT NULL, round_id text NOT NULL, owner_id text NOT NULL, binding_id text UNIQUE NOT NULL, scope_revision integer NOT NULL CHECK(scope_revision>0), latest_snapshot jsonb, attach_request jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(task_id,node_id,round_id) REFERENCES task_kernel_rounds(task_id,node_id,round_id))`,
  `CREATE INDEX task_session_link_page ON task_session_links(project_id,task_id,node_id,link_id)`,
  `CREATE TABLE task_continuation_plans(actor_id text NOT NULL, request_id text NOT NULL, project_id text NOT NULL, task_id text NOT NULL, node_id text NOT NULL, link_id text NOT NULL REFERENCES task_session_links(link_id), request jsonb NOT NULL, plan jsonb NOT NULL, PRIMARY KEY(actor_id,request_id))`,
] } as const

export const taskSessionScopeMigration = { version: '0022_task_session_scope', statements: [
  'ALTER TABLE task_session_links ALTER COLUMN node_id DROP NOT NULL',
  'ALTER TABLE task_session_links ALTER COLUMN round_id DROP NOT NULL',
  'ALTER TABLE task_session_links ADD CONSTRAINT task_session_scope_pair CHECK ((node_id IS NULL) = (round_id IS NULL))',
  'ALTER TABLE task_continuation_plans ALTER COLUMN node_id DROP NOT NULL',
  'ALTER TABLE task_continuation_plans ADD COLUMN context_basis jsonb',
] } as const

export const taskSessionSharingMigration = { version: '0025_task_session_sharing', statements: [
  "ALTER TABLE task_session_links ADD COLUMN title text NOT NULL DEFAULT '共享会话' CHECK (char_length(title) BETWEEN 1 AND 256)",
  'ALTER TABLE task_session_links ADD COLUMN synced_at timestamptz',
  'ALTER TABLE task_session_links ADD COLUMN pending_publication jsonb',
  'ALTER TABLE task_session_links ADD COLUMN revoked_at timestamptz',
  'ALTER TABLE task_session_links ADD COLUMN continued_from jsonb',
] } as const

export const taskProjectSessionMigration = { version: '0026_task_project_sessions', statements: [
  'ALTER TABLE task_session_links ADD COLUMN project_session_id text',
  'CREATE INDEX task_session_project_reference ON task_session_links(project_id,project_session_id)',
  'CREATE TABLE task_project_forks(actor_id text NOT NULL,request_id text NOT NULL,project_id text NOT NULL,request jsonb NOT NULL,PRIMARY KEY(actor_id,request_id))',
] } as const

export const taskSessionPreparationMigration = { version: '0027_task_session_preparations', statements: [
  'ALTER TABLE task_continuation_plans DROP CONSTRAINT task_continuation_plans_link_id_fkey',
  'DELETE FROM task_session_links WHERE project_session_id IS NULL',
  'ALTER TABLE task_session_links ALTER COLUMN project_session_id SET NOT NULL',
  'ALTER TABLE task_session_links DROP COLUMN owner_id, DROP COLUMN binding_id, DROP COLUMN scope_revision, DROP COLUMN latest_snapshot, DROP COLUMN attach_request, DROP COLUMN title, DROP COLUMN synced_at, DROP COLUMN pending_publication, DROP COLUMN continued_from',
  'ALTER TABLE task_session_links RENAME COLUMN revoked_at TO detached_at',
  `CREATE TABLE task_session_preparations(actor_id text NOT NULL, request_id text NOT NULL, project_id text NOT NULL, task_id text NOT NULL, node_id text, round_id text, link_id text NOT NULL, request jsonb NOT NULL, PRIMARY KEY(actor_id,request_id), CHECK ((node_id IS NULL) = (round_id IS NULL)), FOREIGN KEY(task_id,node_id,round_id) REFERENCES task_kernel_rounds(task_id,node_id,round_id))`,
] } as const

export const taskSessionBackfillMigration = { version: '0035_task_session_index_backfill', statements: [
  `CREATE TABLE IF NOT EXISTS task_session_index_backfill(project_id text PRIMARY KEY, completed_at timestamptz NOT NULL DEFAULT now())`,
] } as const

export const taskSessionOutboxMigration = { version: '0036_task_session_index_outbox', statements: [
  `CREATE TABLE IF NOT EXISTS task_session_index_outbox(project_id text NOT NULL, project_session_id text NOT NULL, last_error text, last_status integer, attempts integer NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(project_id, project_session_id))`,
  `CREATE INDEX IF NOT EXISTS task_session_index_outbox_project_idx ON task_session_index_outbox(project_id, updated_at ASC)`,
] } as const

export class TaskSessions {
  constructor(
    private readonly db: PluginDatabase,
    private readonly kernel: Kernel,
    private readonly guidance: TaskGuidance,
    private readonly trialContent: TrialBasisContent,
    private readonly taskMaterials: TaskMaterialsService,
    _onProjectionWarning?: (event: string, attrs: Record<string, string | number | boolean>) => void,
    private readonly hasPeerPlugin?: (componentId: string) => boolean,
  ) {
    if (guidance.componentId !== 'skill-teams-collaboration' || guidance.id !== 'teams-collaboration' || Object.hasOwn(guidance, 'text')) throw new Error('Invalid packaged Task guidance')
  }
  private async member(scope: { projectId: string; taskId: string; nodeId?: string | null }, subject: string, peer: CallBusinessPlugin, details = false) {
    const taskScope = {projectId:scope.projectId,taskId:scope.taskId}
    const view = obj(await this.kernel.call(details ? {contractVersion:1,action:scope.nodeId == null ? 'task.context.get' : 'node.context.get',scope:{...taskScope,...(scope.nodeId == null ? {} : {nodeId:scope.nodeId})}}
      : scope.nodeId == null ? {contractVersion:1,action:'task.view.get',scope:taskScope} : {contractVersion:1,action:'task.parts.get',scope:taskScope,input:{nodeIds:[scope.nodeId]}}, subject, peer))
    if (!details && scope.nodeId != null) {
      const nodes = view.nodes
      if (!Array.isArray(nodes) || nodes.length !== 1) fail(503,'invalid task node authorization projection')
      view.node = (nodes as unknown[])[0]
    }
    const task = obj(view.task)
    if (view.subject !== subject || view.access !== 'member' || task.projectId !== scope.projectId || task.taskId !== scope.taskId || scope.nodeId != null && obj(view.node).nodeId !== scope.nodeId) fail(403, 'current task member context is required')
    return view
  }
  private async fetchTaskReferences(
    projectId: string,
    taskId: string,
    peer: CallBusinessPlugin,
    options?: { linkId?: string; includeRemoved?: boolean },
  ): Promise<TaskSessionReferenceRow[]> {
    if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return []
    const res = await peer('session-management-server', {
      action: 'project-session.references.for-task',
      projectId,
      taskId,
      ...(options?.linkId ? { linkId: options.linkId } : {}),
      ...(options?.includeRemoved ? { includeRemoved: true } : {}),
    }) as { references?: Array<Record<string, unknown>> } | undefined
    const refs = Array.isArray(res?.references) ? res.references : []
    const out: TaskSessionReferenceRow[] = []
    for (const ref of refs) {
      if (typeof ref.linkId !== 'string' || !ref.linkId || typeof ref.sessionId !== 'string' || !ref.sessionId) continue
      out.push({
        referenceId: typeof ref.referenceId === 'string' ? ref.referenceId : '',
        projectId: typeof ref.projectId === 'string' && ref.projectId ? ref.projectId : projectId,
        sessionId: ref.sessionId,
        taskId: typeof ref.taskId === 'string' && ref.taskId ? ref.taskId : taskId,
        nodeId: typeof ref.nodeId === 'string' && ref.nodeId ? ref.nodeId : null,
        roundId: typeof ref.roundId === 'string' && ref.roundId ? ref.roundId : null,
        linkId: ref.linkId,
        createdBy: typeof ref.createdBy === 'string' ? ref.createdBy : '',
        createdAt: typeof ref.createdAt === 'string' ? ref.createdAt : new Date().toISOString(),
        ...(typeof ref.removedAt === 'string' ? { removedAt: ref.removedAt } : {}),
      })
    }
    return out
  }
  private async projectProjection(r: TaskSessionReferenceRow, peer: CallBusinessPlugin): Promise<TaskSessionLink> {
    if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return fail(503, 'session-management-server is not available')
    const session = await peer('session-management-server', { action: 'project-session.get', projectId: r.projectId, sessionId: r.sessionId }) as ProjectSessionEntry
    const snapshot = session.latestReadySnapshotRef ?? null
    const hasTextIndex = Boolean(session.hasTextIndex)
    return {
      scope: { projectId: r.projectId, taskId: r.taskId, ...(r.nodeId === null ? {} : { nodeId: r.nodeId }), linkId: r.linkId },
      roundId: r.roundId,
      createdAt: r.createdAt,
      projectSessionId: session.sessionId,
      sessionOwnerId: session.ownerId,
      nativeIdentity: session.identity,
      title: session.title,
      latestSnapshot: snapshot,
      latestReady: snapshot ? { snapshotRef: snapshot, syncedAt: session.syncedAt ?? null } : null,
      ...(hasTextIndex ? { hasTextIndex: true } : {}),
      canContinue: Boolean(snapshot || hasTextIndex),
    }
  }
  private async preparation(c: Json, scope: Scope, subject: string, peer: CallBusinessPlugin): Promise<Preparation> {
    const existingRef = (await this.fetchTaskReferences(scope.projectId, scope.taskId, peer, { linkId: scope.linkId, includeRemoved: true }))[0]
    if (existingRef && (existingRef.removedAt || existingRef.projectId !== scope.projectId || existingRef.taskId !== scope.taskId || (existingRef.nodeId ?? null) !== (scope.nodeId ?? null))) {
      fail(409, 'session association belongs to another scope or is detached')
    }
    return this.db.transaction(async tx => {
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-session-preparation', subject, c.requestId])])
      const old = (await runSql<Preparation>(tx, `SELECT * FROM ${tableName(tx,'task_session_preparations')} WHERE actor_id=$1 AND request_id=$2`, [subject, str(c.requestId)])).rows[0]
      if (old) { if (canonical(old.request) !== canonical(c)) fail(409, 'continuation request id reused'); return old }
      if (!(await runSql(tx, `SELECT id FROM ${tableName(tx,'task_kernel_tasks')} WHERE id=$1 AND project_id=$2${rowLock(tx,'UPDATE')}`, [scope.taskId, scope.projectId])).rows.length) fail(404, 'task not found')
      const node = existingRef
        ? { round_id: existingRef.roundId }
        : (scope.nodeId === undefined ? { round_id: null } : (await runSql<{ round_id: string }>(tx, `SELECT round_id FROM ${tableName(tx,'task_kernel_nodes')} WHERE task_id=$1 AND node_id=$2 AND active=true`, [scope.taskId, scope.nodeId ?? null])).rows[0])
      if (!node) fail(404, 'active node not found')
      return (await returnWrite<Preparation>(tx, `INSERT INTO ${tableName(tx,'task_session_preparations')}(actor_id,request_id,project_id,task_id,node_id,round_id,link_id,request) VALUES($1,$2,$3,$4,$5,$6,$7,$8)${tx.dialect==='mysql' ? '' : ' RETURNING *'}`, [subject, c.requestId, scope.projectId, scope.taskId, scope.nodeId ?? null, node.round_id, scope.linkId, JSON.stringify(c)], `SELECT * FROM ${tableName(tx,'task_session_preparations')} WHERE actor_id=$1 AND request_id=$2`)).rows[0]!
    })
  }
  private async change(tx: PluginDatabaseTransaction, link: SessionScopeRow, kind: string, reference: unknown, subject: string) {
    const row = (await returnWrite<{ sequence: string }>(tx, `UPDATE ${tableName(tx,'task_kernel_change_heads')} SET sequence=sequence+1 WHERE task_id=$1${tx.dialect==='mysql' ? '' : ' RETURNING sequence'}`, [link.task_id], `SELECT * FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id=$1`)).rows[0]
    if (!row) fail(404, 'task not found')
    await runSql(tx, `INSERT INTO ${tableName(tx,'task_kernel_changes')}(task_id,sequence,kind,reference,actor_id,visibility) VALUES($1,$2,$3,$4,$5,'member')`, [link.task_id, row.sequence, kind, JSON.stringify(reference), subject])
  }
  private async loadTaskMetaForLink(projectId: string, taskId: string, nodeId?: string): Promise<ProjectSessionTaskMeta | undefined> {
    const taskRow = (await runSql<{
      title: string
      display_key: string | null
      primary_domain: string | null
      related_domains: unknown
    }>(this.db, `SELECT title, display_key, primary_domain, related_domains FROM ${tableName(this.db, 'task_kernel_tasks')} WHERE id=$1 AND project_id=$2`, [taskId, projectId])).rows[0]
    if (!taskRow) return undefined
    let nodeTitle: string | undefined
    if (nodeId) {
      const nodeRow = (await runSql<{ title: string | null }>(this.db, `SELECT title FROM ${tableName(this.db, 'task_kernel_nodes')} WHERE task_id=$1 AND node_id=$2 AND active=true`, [taskId, nodeId])).rows[0]
      nodeTitle = cleanSyncText(nodeRow?.title, 256)
    }
    const relatedDomains = Array.isArray(taskRow.related_domains)
      ? taskRow.related_domains.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
      : []
    const taskTitle = cleanSyncText(taskRow.title, 256)
    const displayKey = cleanSyncText(taskRow.display_key ?? taskId, 128)
    const primaryDomain = typeof taskRow.primary_domain === 'string' && taskRow.primary_domain.trim() ? taskRow.primary_domain.trim() : null
    return {
      ...(taskTitle ? { taskTitle } : {}),
      ...(displayKey ? { displayKey } : {}),
      ...(nodeTitle ? { nodeTitle } : {}),
      primaryDomain,
      ...(relatedDomains.length > 0 ? { relatedDomains } : {}),
    }
  }
  private async resolveActiveNodeRoundId(projectId: string, taskId: string, nodeId?: string | null): Promise<string | null> {
    if (!nodeId) return null
    const taskExists = (await runSql<{ id: string }>(this.db, `SELECT id FROM ${tableName(this.db, 'task_kernel_tasks')} WHERE id=$1 AND project_id=$2`, [taskId, projectId])).rows[0]
    if (!taskExists) fail(404, 'task not found')
    const node = (await runSql<{ round_id: string }>(this.db, `SELECT round_id FROM ${tableName(this.db, 'task_kernel_nodes')} WHERE task_id=$1 AND node_id=$2 AND active=true`, [taskId, nodeId])).rows[0]
    if (!node) fail(404, 'active node not found')
    return node.round_id
  }
  private async recordSessionChange(
    projectId: string,
    taskId: string,
    nodeId: string | null,
    roundId: string | null,
    linkId: string,
    projectSessionId: string,
    kind: 'session.attached' | 'session.detached',
    subject: string,
  ): Promise<void> {
    await this.db.transaction(async tx => {
      if (!(await runSql(tx, `SELECT id FROM ${tableName(tx, 'task_kernel_tasks')} WHERE id=$1 AND project_id=$2${rowLock(tx, 'UPDATE')}`, [taskId, projectId])).rows.length) return
      await this.change(tx, { link_id: linkId, project_id: projectId, task_id: taskId, node_id: nodeId, round_id: roundId }, kind, {
        linkId,
        projectSessionId,
        ...(nodeId === null ? {} : { nodeId, roundId }),
      }, subject)
    })
  }
  async call(raw: unknown, subject: string, peer: CallBusinessPlugin): Promise<unknown> {
    const c = obj(raw), action = str(c.action)
    if (!['task.session.list','task.session.get','task.session.link','task.session.unlink','task.session.auto-link','task.session.batch-link','task.session.fork.bind','task.session.fork.binding.get','task.continuation.get','task.continuation.prepare'].includes(action)) fail(400, 'unsupported task session action')
    if (action === 'task.session.auto-link') {
      exact(c, 'action,scope,adapterId,nativeSessionId,trigger')
      const rawScope = obj(c.scope)
      exact(rawScope, rawScope.nodeId === undefined ? 'projectId,taskId' : 'projectId,taskId,nodeId')
      const autoScope = {
        projectId: str(rawScope.projectId),
        taskId: str(rawScope.taskId),
        ...(rawScope.nodeId === undefined ? {} : { nodeId: str(rawScope.nodeId) }),
      }
      const adapterId = str(c.adapterId)
      const canonicalAdapter = adapterId.trim().toLowerCase().replace(/^agent-adapter-/, '') || adapterId
      const nativeSessionId = str(c.nativeSessionId)
      const trigger = str(c.trigger)
      await this.member(autoScope, subject, peer)
      if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return fail(503, 'session-management-server is not available')
      const roundId = await this.resolveActiveNodeRoundId(autoScope.projectId, autoScope.taskId, autoScope.nodeId ?? null)
      const taskMeta = await this.loadTaskMetaForLink(autoScope.projectId, autoScope.taskId, autoScope.nodeId)
      const registered = await peer('session-management-server', {
        action: 'project-session.pending-task-link.register',
        projectId: autoScope.projectId,
        taskId: autoScope.taskId,
        ...(autoScope.nodeId ? { nodeId: autoScope.nodeId } : {}),
        ...(roundId ? { roundId } : {}),
        adapterId: canonicalAdapter,
        nativeSessionId,
        ...(taskMeta ? { taskMeta } : {}),
      }) as { linked?: boolean; pending?: boolean; existing?: boolean; sessionId?: string; linkId?: string; referenceId?: string }
      const effectiveLinkId = typeof registered?.linkId === 'string' && registered.linkId ? registered.linkId : ''
      if (registered?.linked && !registered.existing && registered.sessionId && effectiveLinkId) {
        await this.recordSessionChange(autoScope.projectId, autoScope.taskId, autoScope.nodeId ?? null, roundId, effectiveLinkId, registered.sessionId, 'session.attached', subject)
      }
      return {
        outcome: registered?.linked ? 'linked' : 'pending',
        trigger,
        adapterId: canonicalAdapter,
        nativeSessionId,
        linkId: effectiveLinkId,
        ...(registered?.sessionId ? { sessionId: registered.sessionId } : {}),
        ...(registered?.referenceId ? { referenceId: registered.referenceId } : {}),
      }
    }
    if (action === 'task.session.batch-link') {
      exact(c, c.operationId === undefined ? 'action,projectId,links' : 'action,projectId,links,operationId')
      const projectId = str(c.projectId)
      const operationId = c.operationId === undefined ? undefined : str(c.operationId)
      const rawLinks = Array.isArray(c.links) ? c.links as unknown[] : fail(400, 'links must contain 1..100 items')
      if (rawLinks.length === 0 || rawLinks.length > 100) fail(400, 'links must contain 1..100 items')
      const access = obj(await peer('project-management-server', { action: 'project.access.resolve', projectId }))
      if (access.subject !== subject || access.access !== 'member') fail(403, 'current project team membership is required')
      if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return fail(503, 'session-management-server is not available')
      if (operationId) {
        const prior = (await replayRow<{ same: boolean; receipt: unknown }>(
          this.db,
          `SELECT request,receipt FROM ${tableName(this.db, 'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`,
          [subject, operationId, JSON.stringify(c)],
        )).rows[0]
        if (prior) {
          if (!prior.same) fail(409, 'operation id reused')
          return prior.receipt
        }
      }
      const taskMetaCache = new Map<string, ProjectSessionTaskMeta | undefined>()
      const roundIdCache = new Map<string, string | null>()
      const seenBatchKeys = new Set<string>()
      const enriched: Array<Record<string, unknown>> = []
      let primaryTaskId: string | undefined
      for (const rawItem of rawLinks) {
        const item = obj(rawItem)
        const taskId = str(item.taskId)
        if (!primaryTaskId) primaryTaskId = taskId
        const nodeId = item.nodeId === undefined ? undefined : str(item.nodeId)
        const cacheKey = `${taskId}\0${nodeId ?? ''}`
        if (!taskMetaCache.has(cacheKey)) {
          await this.member({ projectId, taskId, ...(nodeId ? { nodeId } : {}) }, subject, peer)
          roundIdCache.set(cacheKey, await this.resolveActiveNodeRoundId(projectId, taskId, nodeId ?? null))
          taskMetaCache.set(cacheKey, await this.loadTaskMetaForLink(projectId, taskId, nodeId))
        }
        const taskMeta = taskMetaCache.get(cacheKey)
        const roundId = roundIdCache.get(cacheKey) ?? null
        const sessionId = item.sessionId === undefined ? undefined : str(item.sessionId)
        const rawAdapterId = item.adapterId === undefined ? undefined : str(item.adapterId)
        const adapterId = rawAdapterId ? (rawAdapterId.trim().toLowerCase().replace(/^agent-adapter-/, '') || rawAdapterId) : undefined
        const nativeSessionId = item.nativeSessionId === undefined ? undefined : str(item.nativeSessionId)
        if (!sessionId && !(adapterId && nativeSessionId)) fail(400, 'each batch link item requires sessionId or adapterId + nativeSessionId')
        const dedupKey = `${cacheKey}\0${sessionId ?? `${adapterId}:${nativeSessionId}`}`
        if (seenBatchKeys.has(dedupKey)) continue
        seenBatchKeys.add(dedupKey)
        enriched.push({
          taskId,
          ...(nodeId ? { nodeId } : {}),
          ...(roundId ? { roundId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(adapterId ? { adapterId } : {}),
          ...(nativeSessionId ? { nativeSessionId } : {}),
          ...(taskMeta ? { taskMeta } : {}),
        })
      }
      const batchResult = await peer('session-management-server', {
        action: 'project-session.task-links.batch',
        projectId,
        links: enriched,
      }) as { projectId?: string; linked?: number; pending?: number; failed?: number; items?: Array<Record<string, unknown>> }
      if (Array.isArray(batchResult?.items)) {
        for (const item of batchResult.items) {
          if (item.status !== 'linked' || item.existing === true || typeof item.taskId !== 'string' || typeof item.sessionId !== 'string' || typeof item.linkId !== 'string') continue
          const nodeId = typeof item.nodeId === 'string' && item.nodeId ? item.nodeId : null
          const roundId = roundIdCache.get(`${item.taskId}\0${nodeId ?? ''}`) ?? null
          await this.recordSessionChange(projectId, item.taskId, nodeId, roundId, item.linkId, item.sessionId, 'session.attached', subject)
        }
      }
      if (operationId && primaryTaskId) {
        await insertOnce(
          this.db,
          `INSERT INTO ${tableName(this.db, 'task_kernel_operations')}(actor_id,operation_id,project_id,task_id,request,receipt) VALUES($1,$2,$3,$4,$5,$6)${this.db.dialect === 'mysql' ? '' : ' ON CONFLICT(actor_id,operation_id) DO NOTHING'}`,
          [subject, operationId, projectId, primaryTaskId, JSON.stringify(c), JSON.stringify(batchResult)],
        )
      }
      return batchResult
    }
    if (Buffer.byteLength(JSON.stringify(c)) > 64 * 1024) capacityExceeded('session request too large')
    if (action === 'task.session.fork.bind' || action === 'task.session.fork.binding.get') {
      exact(c, action === 'task.session.fork.bind' ? 'action,projectId,requestId,request' : 'action,projectId,requestId')
      if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return fail(503, 'session-management-server is not available')
      const projectId = str(c.projectId), requestId = str(c.requestId)
      let row = (await runSql<{request:Json}>(this.db, `SELECT request FROM ${tableName(this.db,'task_project_forks')} WHERE actor_id=$1 AND request_id=$2 AND project_id=$3`, [subject,requestId,projectId])).rows[0]
      if (action === 'task.session.fork.bind') {
        const request = obj(c.request), target = scopeOf(request.targetScope)
        if (target.projectId !== projectId || request.projectId !== projectId || request.requestId !== requestId) fail(400,'fork target must belong to the source project')
        await this.member(target,subject,peer)
        const source = obj(await peer('session-management-server',{action:'project-session.get',projectId,sessionId:str(request.sessionId)}))
        if (request.mode === 'qa') {
          if (source.hasTextIndex !== true || request.snapshotId !== undefined) fail(409, 'Selected conversation is unavailable')
          request.textVersion = str(request.textVersion ?? row?.request.textVersion ?? source.textVersion)
        }
        if (row && canonical(row.request) !== canonical(request)) fail(409,'task fork request id reused')
        await insertOnce(this.db, `INSERT INTO ${tableName(this.db,'task_project_forks')}(actor_id,request_id,project_id,request) VALUES($1,$2,$3,$4)${this.db.dialect==='mysql' ? '' : ' ON CONFLICT(actor_id,request_id) DO NOTHING'}`, [subject,requestId,projectId,JSON.stringify(request)])
        row = (await runSql<{request:Json}>(this.db, `SELECT request FROM ${tableName(this.db,'task_project_forks')} WHERE actor_id=$1 AND request_id=$2 AND project_id=$3`, [subject,requestId,projectId])).rows[0]
        if (!row || canonical(row.request) !== canonical(request)) fail(409,'task fork request id reused')
      }
      if (!row) fail(404,'task fork request not found')
      await this.member(scopeOf(row!.request.targetScope),subject,peer)
      if (action === 'task.session.fork.binding.get') await peer('session-management-server', { action: 'project-session.get', projectId, sessionId: str(row!.request.sessionId) })
      return row!.request
    }
    if (action === 'task.continuation.get') {
      exact(c, c.requireCurrent === true ? 'action,projectId,requestId,requireCurrent' : 'action,projectId,requestId')
      const row = (await runSql<{ project_id: string; task_id: string; node_id: string; link_id: string; request: Json; plan: unknown }>(this.db, `SELECT * FROM ${tableName(this.db,'task_continuation_plans')} WHERE actor_id=$1 AND request_id=$2 AND project_id=$3`, [subject, str(c.requestId), str(c.projectId)])).rows[0]
      if (!row) fail(404, 'continuation plan not found')
      const current = await this.member({ projectId: row.project_id, taskId: row.task_id, nodeId: row.node_id }, subject, peer, true)
      const basis = obj(obj(obj(obj(row.plan).manifest).inlineContext).value)
      if (c.requireCurrent === true && (basis.readSequence !== current.readSequence ||
        (basis.roundId ?? null) !== await this.resolveActiveNodeRoundId(row.project_id, row.task_id, row.node_id))) {
        staleContext()
      }
      if (basis.historySessionId) {
        if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return fail(503, 'session-management-server is not available')
        await peer('session-management-server', { action: 'project-session.get', projectId: row.project_id, sessionId: str(basis.historySessionId) })
      }
      if (obj(current.task).purpose === 'template-trial') {
        const plan = obj(row.plan), manifest = obj(plan.manifest), inline = obj(manifest.inlineContext), value = obj(inline.value)
        if (!current.trialBasis || !value.trialBasis || trialBasisDigest(current.trialBasis) !== value.trialBasisSha256 || canonical(obj(current.trialBasis).directory) !== canonical(obj(value.trialBasis).directory)) fail(409, '模板试运行的固定依据不可用或已变化；请重新创建试运行。')
      }
      return { subject, requestId: c.requestId, plan: storedDirectoryRecord(row.plan), sourceSnapshot: null }
    }
    if (action === 'task.session.list') {
      exact(c, ['action','scope','after',...['from','before','limit'].filter(key=>c[key]!==undefined)].join(','))
      const s = obj(c.scope); exact(s, s.nodeId === undefined ? 'projectId,taskId' : 'projectId,taskId,nodeId')
      const scope = { projectId: str(s.projectId), taskId: str(s.taskId), ...(s.nodeId === undefined ? {} : { nodeId: str(s.nodeId) }) }
      await this.member(scope, subject, peer)
      checkTaskSessionDates(c)
      const limit=c.limit===undefined?50:typeof c.limit==='number'?c.limit:fail(400,'invalid session page limit')
      if(!Number.isSafeInteger(limit)||limit<1||limit>50||typeof c.after!=='string'||c.after.length>2048)fail(400,'invalid session query')
      const filter=createHash('sha256').update(canonical([scope,subject,c.from ?? null,c.before ?? null])).digest('hex')
      let after=''
      if(c.after){let saved:unknown;try{saved=JSON.parse(Buffer.from(c.after as string,'base64url').toString('utf8'))}catch{fail(409,'session query cursor changed')};if(!Array.isArray(saved)||saved.length!==2||saved[0]!==filter||typeof saved[1]!=='string'||saved[1].length>256)fail(409,'session query cursor changed');after=(saved as string[])[1]}
      const fromTime = historyTime(c.from)
      const beforeTime = historyTime(c.before)
      const fromMs = fromTime ? Date.parse(fromTime) : null
      const beforeMs = beforeTime ? Date.parse(beforeTime) : null
      const allRefs = await this.fetchTaskReferences(scope.projectId, scope.taskId, peer)
      const rows = allRefs
        .filter(r => {
          if (r.nodeId !== (scope.nodeId ?? null)) return false
          if (r.linkId <= after) return false
          const ts = Date.parse(r.createdAt)
          if (fromMs !== null && !(ts >= fromMs)) return false
          if (beforeMs !== null && !(ts < beforeMs)) return false
          return true
        })
        .sort((a, b) => (a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0))
      await this.member(scope, subject, peer)
      return {
        sessions: await Promise.all(rows.slice(0, limit).map(r => this.projectProjection(r, peer))),
        hasMore: rows.length > limit,
        nextCursor: rows.length > limit ? Buffer.from(JSON.stringify([filter, rows[limit - 1]!.linkId])).toString('base64url') : null,
      }
    }
    const scope = scopeOf(c.scope)
    await this.member(scope, subject, peer)
    if (action === 'task.session.link' || action === 'task.session.unlink') {
      exact(c, action === 'task.session.link' ? 'action,scope,sessionId,roundId,operationId' : 'action,scope,operationId')
      if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return fail(503, 'session-management-server is not available')
      const operationId = str(c.operationId)
      const projectSession = action === 'task.session.link'
        ? await peer('session-management-server', { action: 'project-session.get', projectId: scope.projectId, sessionId: str(c.sessionId) }) as ProjectSessionEntry : null
      if (projectSession && (projectSession.scope.projectId !== scope.projectId || projectSession.sessionId !== c.sessionId)) fail(409, 'project session scope changed')
      if (projectSession && (scope.nodeId === undefined ? c.roundId !== null : typeof c.roundId !== 'string')) fail(400, 'session round must match the task scope')
      const replayed = await this.db.transaction(async tx => {
        const prior = (await replayRow<{ same: boolean; receipt: unknown }>(tx, `SELECT request,receipt FROM ${tableName(tx, 'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject, operationId, JSON.stringify(c)])).rows[0]
        if (prior) { if (!prior.same) fail(409, 'operation id reused'); return { found: true as const, receipt: prior.receipt } }
        if (!(await runSql(tx, `SELECT id FROM ${tableName(tx, 'task_kernel_tasks')} WHERE id=$1 AND project_id=$2`, [scope.taskId, scope.projectId])).rows.length) fail(404, 'task not found')
        if (projectSession && scope.nodeId !== undefined && !(await runSql(tx, `SELECT 1 FROM ${tableName(tx, 'task_kernel_rounds')} WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [scope.taskId, scope.nodeId, c.roundId])).rows.length) fail(404, 'node round not found')
        return { found: false as const }
      })
      if (replayed.found) return replayed.receipt
      let created = false
      let createdRefId = ''
      let refSessionId = ''
      let refRoundId: string | null = null
      let refCreatedAt = new Date().toISOString()
      if (projectSession) {
        const referenceId = `task-link:${createHash('sha256').update(JSON.stringify([scope.projectId, scope.taskId, scope.nodeId ?? null, scope.linkId, String(c.sessionId)])).digest('hex').slice(0, 32)}`
        const taskMeta = await this.loadTaskMetaForLink(scope.projectId, scope.taskId, scope.nodeId)
        const added = await peer('session-management-server', {
          action: 'project-session.reference.add',
          projectId: scope.projectId,
          sessionId: String(c.sessionId),
          referenceId,
          label: scope.nodeId === undefined ? `任务 ${scope.taskId}` : `任务 ${scope.taskId} / 节点 ${scope.nodeId}`,
          taskId: scope.taskId,
          ...(scope.nodeId === undefined ? {} : { nodeId: scope.nodeId }),
          ...(typeof c.roundId === 'string' ? { roundId: c.roundId } : {}),
          linkId: scope.linkId,
          createdBy: subject,
          ...(taskMeta ? { taskMeta } : {}),
        }) as { outcome?: unknown; createdAt?: unknown; sessionId?: unknown; roundId?: unknown }
        created = added?.outcome === 'registered'
        createdRefId = referenceId
        refSessionId = typeof added?.sessionId === 'string' ? added.sessionId : String(c.sessionId)
        refRoundId = typeof added?.roundId === 'string' ? added.roundId : (typeof c.roundId === 'string' ? c.roundId : null)
        refCreatedAt = typeof added?.createdAt === 'string' ? added.createdAt : new Date().toISOString()
      } else {
        const removed = await peer('session-management-server', {
          action: 'project-session.reference.remove',
          projectId: scope.projectId,
          taskId: scope.taskId,
          ...(scope.nodeId === undefined ? {} : { nodeId: scope.nodeId }),
          linkId: scope.linkId,
        }) as { sessionId?: unknown; roundId?: unknown; createdAt?: unknown }
        refSessionId = typeof removed?.sessionId === 'string' ? removed.sessionId : ''
        refRoundId = typeof removed?.roundId === 'string' ? removed.roundId : null
        refCreatedAt = typeof removed?.createdAt === 'string' ? removed.createdAt : new Date().toISOString()
      }
      return await this.db.transaction(async tx => {
        await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(['task-kernel-operation', subject, operationId])])
        const prior = (await replayRow<{ same: boolean; receipt: unknown }>(tx, `SELECT request,receipt FROM ${tableName(tx, 'task_kernel_operations')} WHERE actor_id=$1 AND operation_id=$2`, [subject, operationId, JSON.stringify(c)])).rows[0]
        if (prior) { if (!prior.same) fail(409, 'operation id reused'); return prior.receipt }
        if (!(await runSql(tx, `SELECT id FROM ${tableName(tx, 'task_kernel_tasks')} WHERE id=$1 AND project_id=$2${rowLock(tx, 'UPDATE')}`, [scope.taskId, scope.projectId])).rows.length) fail(404, 'task not found')
        await this.change(tx, { link_id: scope.linkId, project_id: scope.projectId, task_id: scope.taskId, node_id: scope.nodeId ?? null, round_id: refRoundId }, projectSession ? 'session.attached' : 'session.detached', {
          linkId: scope.linkId,
          projectSessionId: refSessionId,
          ...(scope.nodeId === undefined ? {} : { nodeId: scope.nodeId, roundId: refRoundId }),
        }, subject)
        const receipt = { scope, roundId: refRoundId, createdAt: refCreatedAt, projectSessionId: refSessionId, detached: !projectSession }
        await runSql(tx, `INSERT INTO ${tableName(tx, 'task_kernel_operations')}(actor_id,operation_id,project_id,task_id,request,receipt) VALUES($1,$2,$3,$4,$5,$6)`, [subject, operationId, scope.projectId, scope.taskId, JSON.stringify(c), JSON.stringify(receipt)])
        return receipt
      }).catch(async error => {
        if (!created || typeof (error as { status?: unknown }).status !== 'number') throw error
        if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) throw error
        try { await peer('session-management-server', { action: 'project-session.reference.remove', projectId: scope.projectId, referenceId: createdRefId }) }
        catch (cleanup) { throw new Error(`${error instanceof Error ? error.message : String(error)}; association reference could not be withdrawn: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`) }
        throw error
      })
    }
    if (action === 'task.continuation.prepare') {
      exact(c, 'action,scope,requestId,snapshotId,directory,owner,configuration')
      if (c.snapshotId !== null) fail(422, 'shared history requires the project session fork entry')
      const old = (await runSql<{ request: unknown; plan: unknown }>(this.db, `SELECT request,plan FROM ${tableName(this.db,'task_continuation_plans')} WHERE actor_id=$1 AND request_id=$2`, [subject, str(c.requestId)])).rows[0]
      if (old) { if (canonical(storedDirectoryRecord(old.request)) !== canonical(c)) fail(409, 'continuation request id reused'); return { subject, requestId: c.requestId, plan: storedDirectoryRecord(old.plan) } }
      return this.prepare(c, scope, await this.preparation(c, scope, subject, peer), subject, peer)
    }
    if (action === 'task.session.get') {
      exact(c,'action,scope')
      if (this.hasPeerPlugin && !this.hasPeerPlugin('session-management-server')) return fail(503, 'session-management-server is not available')
      const ref = (await this.fetchTaskReferences(scope.projectId, scope.taskId, peer, { linkId: scope.linkId }))[0]
      if (!ref || ref.removedAt || ref.projectId !== scope.projectId || ref.taskId !== scope.taskId || (ref.nodeId ?? null) !== (scope.nodeId ?? null)) {
        fail(404, 'session association not found or detached')
      }
      return this.projectProjection(ref, peer)
    }
    return fail(400, 'unsupported task session action')
  }
  async content(reference: unknown, subject: string, peer: CallBusinessPlugin) {
    const r = obj(reference)
    if (r.kind === 'task-context-basis') {
      exact(r, 'kind,scope,requestId,sha256')
      const scope = scopeOf(r.scope)
      await this.member(scope, subject, peer)
      const saved = (await runSql<{ context_basis: unknown }>(this.db, `SELECT context_basis FROM ${tableName(this.db,'task_continuation_plans')} WHERE actor_id=$1 AND request_id=$2 AND link_id=$3 AND project_id=$4 AND task_id=$5 AND node_id ${this.db.dialect==='mysql' ? '<=>' : 'IS NOT DISTINCT FROM'} $6`, [subject, str(r.requestId), scope.linkId, scope.projectId, scope.taskId, scope.nodeId ?? null])).rows[0]
      if (!saved?.context_basis) fail(404, 'fixed task context is unavailable')
      return this.trialContent.resolve(scope.projectId, scope.taskId, saved!.context_basis, str(r.sha256), 'task-context-basis')
    }
    if (r.kind === 'task-trial-basis') {
      exact(r, 'kind,scope,trialBasisSha256')
      const scope = scopeOf(r.scope), view = await this.member(scope, subject, peer, true)
      if (obj(view.task).purpose !== 'template-trial' || !view.trialBasis || typeof r.trialBasisSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.trialBasisSha256)) return fail(404, '试运行依据不可用')
      return this.trialContent.resolve(scope.projectId, scope.taskId, view.trialBasis, r.trialBasisSha256, 'trial-basis')
    }
    return fail(400, 'unsupported task content reference')
  }
  private async prepare(c: Json, scope: Scope, preparation: Preparation, subject: string, peer: CallBusinessPlugin) {
    exact(c, 'action,scope,requestId,snapshotId,directory,owner,configuration')
    if (c.snapshotId !== null) fail(422, 'shared history requires the project session fork entry')
    const requestId = str(c.requestId)
    const old = (await runSql<{ request: unknown; plan: unknown }>(this.db, `SELECT request,plan FROM ${tableName(this.db,'task_continuation_plans')} WHERE actor_id=$1 AND request_id=$2`, [subject, requestId])).rows[0]
    if (old) { if (canonical(storedDirectoryRecord(old.request)) !== canonical(c)) fail(409, 'continuation request id reused'); return { subject, requestId, plan: storedDirectoryRecord(old.plan) } }
    const view = obj(await this.kernel.call({ contractVersion: 1, action: 'task.context.get', scope: { projectId: scope.projectId, taskId: scope.taskId } }, subject, peer))
    const nodeContext = scope.nodeId === undefined ? undefined : obj(await this.kernel.call({ contractVersion: 1, action: 'node.context.get', scope: { projectId: scope.projectId, taskId: scope.taskId, nodeId: scope.nodeId } }, subject, peer))
    if (nodeContext && nodeContext.readSequence !== view.readSequence) staleContext()
    const node = nodeContext && obj(obj(nodeContext.node).round).roundId !== preparation.round_id
      ? obj(await this.kernel.call({ contractVersion: 1, action: 'node.get', scope: { projectId: scope.projectId, taskId: scope.taskId, nodeId: scope.nodeId }, input: { roundId: preparation.round_id } }, subject, peer))
      : nodeContext
    const currentWork = obj(nodeContext ? nodeContext.work : view.work)
    const task = obj(view.task)
    if (node && obj(node.task).revision !== task.revision) staleContext()
    let trialBasis: Json | undefined
    if (task.purpose === 'template-trial') {
      trialBasis = obj(view.trialBasis)
      if (trialBasis.directory === null) fail(409, '本轮模板试运行未固定工作目录；请先设置目录并重新创建试运行。')
      const fixed = { ...obj(trialBasis.directory) }, selected = obj(c.directory)
      if (typeof fixed.repositoryId === 'string') delete fixed.repositoryId
      if (Object.keys(fixed).sort().join(',') !== 'bindingId,expectedRevision,selectionRevision' || !Number.isSafeInteger(fixed.selectionRevision)
        || selected.bindingId !== fixed.bindingId || selected.expectedRevision !== fixed.expectedRevision) fail(409, '模板试运行的工作目录依据已变化；请重新创建试运行。')
    }
    const progress: unknown[] = [], results: unknown[] = []
    for (const kind of ['progress', 'result']) {
      if (kind === 'progress') {
        const recent = currentWork.recentProgress
        if (!Array.isArray(recent)) fail(503, 'invalid bounded task progress')
        for (const raw of [...recent as unknown[]].reverse()) {
          const item = obj(raw)
          if (scope.nodeId !== undefined && item.nodeId !== null && item.nodeId !== scope.nodeId) continue
          const saved = obj(await this.kernel.call({ contractVersion: 1, action: 'content.get', scope: { projectId: scope.projectId, taskId: scope.taskId }, input: { kind, id: item.id, version: 1 } }, subject, peer))
          progress.push(saved.content)
        }
        continue
      }
      let cursor: string | undefined
      do {
        const page = obj(await this.kernel.call({ contractVersion: 1, action: 'content.list', scope: { projectId: scope.projectId, taskId: scope.taskId }, input: { kind, order: 'oldest', limit: 50, ...(cursor ? { cursor } : {}) } }, subject, peer))
        if (!Array.isArray(page.content)) fail(503, 'invalid fixed task content page')
        for (const raw of page.content as unknown[]) {
          const item = obj(raw)
          if (scope.nodeId !== undefined && (item.nodeId !== scope.nodeId || item.roundId !== preparation.round_id)) continue
          const saved = obj(await this.kernel.call({ contractVersion: 1, action: 'content.get', scope: { projectId: scope.projectId, taskId: scope.taskId }, input: { kind, id: item.id, version: 1 } }, subject, peer))
          ;(kind === 'progress' ? progress : results).push(saved.content)
          if (Buffer.byteLength(JSON.stringify([progress, results])) > 4 * 1024 * 1024) capacityExceeded('fixed task progress exceeds the supported context size')
        }
        if (page.nextCursor !== null && (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor.length > 16384)) fail(503, 'invalid fixed task content cursor')
        cursor = page.nextCursor === null ? undefined : page.nextCursor as string
      } while (cursor)
    }
    const upstreamHandoff: UpstreamHandoffResult = scope.nodeId === undefined
      ? { results: [], materials: [], ancestorNodeIds: [] }
      : await this.db.transaction(async tx => {
          const taskRow = await loadTask(tx, scope.projectId, scope.taskId)
          const flowDoc = await loadFlow(tx, scope.taskId, taskRow.flow_revision)
          const templateNode = nodeContext?.templateNode && typeof nodeContext.templateNode === 'object'
            ? nodeContext.templateNode as { node?: TaskWorkflowNode }
            : null
          return collectUpstreamHandoff(tx, taskRow, scope.nodeId!, flowDoc, templateNode)
        }, { readOnlySnapshot: true })
    const PER_ITEM_INLINE_BYTES = 32 * 1024
    const TOTAL_INLINE_BYTES = 128 * 1024
    let usedInlineBytes = 0
    const upstreamResults = upstreamHandoff.results.map(item => {
      const base = {
        nodeId: item.nodeId,
        nodeTitle: item.nodeTitle,
        roundId: item.roundId,
        relation: item.relation,
        resultId: item.resultId,
        version: item.version,
        actorId: item.actorId,
        createdAt: item.createdAt,
        summary: item.summary,
        ...(item.summaryTruncated ? { summaryTruncated: true } : {}),
      }
      if (item.relation === 'ancestor') return base
      const textBytes = Buffer.byteLength(item.text, 'utf8')
      if (textBytes <= PER_ITEM_INLINE_BYTES && usedInlineBytes + textBytes <= TOTAL_INLINE_BYTES) {
        usedInlineBytes += textBytes
        return { ...base, text: item.text }
      }
      return { ...base, textTruncated: true }
    })
    const relevantSessionNodeIds = scope.nodeId === undefined ? [] : [scope.nodeId, ...upstreamHandoff.ancestorNodeIds]
    const relatedLinkRows = (await this.fetchTaskReferences(scope.projectId, scope.taskId, peer))
      .filter(row => row.nodeId === null || relevantSessionNodeIds.includes(row.nodeId))
      .sort((a, b) => (Date.parse(b.createdAt) - Date.parse(a.createdAt)) || (a.linkId < b.linkId ? 1 : a.linkId > b.linkId ? -1 : 0))
      .slice(0, 20)
    const relatedSessions = (!this.hasPeerPlugin || this.hasPeerPlugin('session-management-server'))
      ? await Promise.all(relatedLinkRows.map(async row => {
          const session = await peer('session-management-server', { action: 'project-session.get', projectId: row.projectId, sessionId: row.sessionId }) as ProjectSessionEntry
          return {
            linkId: row.linkId,
            projectSessionId: session.sessionId,
            scopeKind: row.nodeId === null ? 'task' as const : 'node' as const,
            ...(row.nodeId === null ? {} : { nodeId: row.nodeId }),
            title: session.title,
            hasReadySnapshot: Boolean(session.latestReadySnapshotRef),
            note: '仅在需要核对历史讨论原话时按需查阅',
          }
        }))
      : []
    const projectView = obj(await peer('project-management-server', { action: 'project.get', projectId: scope.projectId }))
    const project = obj(projectView.project)
    if (projectView.subject !== subject || project.projectId !== scope.projectId) fail(403, 'Project identity changed while preparing task opening')
    const excerpt = (value: unknown, max: number) => typeof value === 'string' ? value.length > max ? value.slice(0, max) + '…' : value : ''
    const requirement = obj(view.requirement)
    const statusLabels: Record<string, string> = { 'not-started': '待开始', pending: '待开始', 'in-progress': '进行中', recheck: '待核对', completed: '已完成', cancelled: '已取消', 'not-applicable': '不适用' }
    const statusLabel = (value: unknown): string => typeof value === 'string' && Object.hasOwn(statusLabels, value) ? statusLabels[value]! : fail(503, 'invalid task opening state')
    const priorityLabels: Record<string, string> = { p0: 'P0（紧急）', p1: 'P1（高）', p2: 'P2（中）', p3: 'P3（低）' }
    const scheduleParts = [
      typeof task.priority === 'string' && Object.hasOwn(priorityLabels, task.priority) ? `优先级 ${priorityLabels[task.priority]}` : '',
      typeof task.deliveryDate === 'string' && task.deliveryDate ? `交付日期 ${task.deliveryDate}` : '',
    ].filter(Boolean)
    const extSource = task.externalSource && typeof task.externalSource === 'object' && !Array.isArray(task.externalSource)
      ? task.externalSource as { providerName?: unknown; externalKey?: unknown; url?: unknown; externalState?: unknown; facets?: Array<{ label?: unknown; value?: unknown }> }
      : undefined
    const extFacetSummary = Array.isArray(extSource?.facets)
      ? extSource.facets.slice(0, 4).map(f => {
          const val = Array.isArray(f?.value) ? f.value.join('/') : typeof f?.value === 'string' ? f.value : ''
          return typeof f?.label === 'string' && val ? `${f.label}: ${val}` : ''
        }).filter(Boolean).join('；')
      : ''
    const extLine = extSource && typeof extSource.providerName === 'string' && typeof extSource.externalKey === 'string'
      ? `外部关联：${extSource.providerName} ${extSource.externalKey}${typeof extSource.externalState === 'string' && extSource.externalState ? `（${extSource.externalState}）` : ''}${typeof extSource.url === 'string' && extSource.url ? ` · ${extSource.url}` : ''}${extFacetSummary ? ` · ${excerpt(extFacetSummary, 200)}` : ''}`
      : ''
    const opening = [
      `任务：${excerpt(task.title, 200)}`,
      ...(node && typeof obj(node.node).title === 'string' ? [`节点：${excerpt(obj(node.node).title, 200)}`] : []),
      typeof project.name === 'string' ? `项目：${project.name}` : '当前项目',
      `本次场景：${trialBasis ? '模板试运行' : scope.nodeId ? '节点协作' : '任务协作'}。使用 teams-collaboration，按需读取 references/${trialBasis ? 'template-trial' : 'task-collaboration'}.md。`,
      `状态：任务${statusLabel(task.status)}${node ? `，节点${statusLabel(obj(obj(node.node).round).state)}` : ''}`,
      ...(scheduleParts.length ? [`排期：${scheduleParts.join(' · ')}`] : []),
      ...(extLine ? [extLine] : []),
      ...(['goal', 'scope', 'completionCriteria'] as const).flatMap(key => typeof requirement[key] === 'string' && requirement[key] ? [`${{goal:'目标',scope:'范围',completionCriteria:'完成条件'}[key]}：${excerpt(requirement[key], 400)}`] : []),
      ...(upstreamResults.length ? [`上游已采纳成果：${upstreamResults.length} 项（详见上下文包 upstreamResults / upstreamMaterials）。`] : []),
      trialBasis ? '请按固定模板和材料开展本次试运行，检查节点流程与完成条件，记录需要调整的地方。' : '请先核对当前状态与已有结果，简要说明进展和下一步，不要重复安排已完成的工作。',
    ].join('\n\n')
    const fork = (await runSql<{ request: Json }>(this.db, `SELECT request FROM ${tableName(this.db,'task_project_forks')} WHERE actor_id=$1 AND request_id=$2 AND project_id=$3`, [subject, requestId, scope.projectId])).rows[0]
    if (fork && canonical(fork.request.targetScope) !== canonical(c.scope)) fail(409, 'Task fork target changed')
    const inline = { opening, readSequence: view.readSequence, ...(fork ? { historySessionId: fork.request.sessionId, ...(fork.request.mode === 'qa' ? { historyTextVersion: fork.request.textVersion } : {}) } : {}), projectId: scope.projectId, guidance: this.guidance, taskId: scope.taskId, ...(scope.nodeId === undefined ? {} : { nodeId: scope.nodeId, roundId: preparation.round_id }), linkId: scope.linkId, taskRevision: task.revision, requirementRevision: task.requirementRevision, flowRevision: task.flowRevision, ...(typeof task.priority === 'string' ? { priority: task.priority } : {}), ...(typeof task.deliveryDate === 'string' ? { deliveryDate: task.deliveryDate } : {}), ...(extSource ? { externalSource: task.externalSource } : {}), requirement: view.requirement, ...(node ? { node: node.node, round: node.round ?? obj(node.node).round } : {}), ...(trialBasis ? { trialBasis: { directory: trialBasis.directory }, trialBasisSha256: trialBasisDigest(trialBasis) } : {}) }
    if (Buffer.byteLength(JSON.stringify(inline)) > 32 * 1024) capacityExceeded('task context exceeds continuation package limit')
    const materials: Json[] = []
    if (trialBasis) {
      const fixed = await this.trialContent.prepare(scope.projectId, scope.taskId, trialBasis, 'trial-basis')
      materials.push({ id: 'trial-basis', version: fixed.sha256, sha256: fixed.sha256, bytes: fixed.sizeBytes, mediaType: 'application/json', required: true, reference: { kind: 'task-trial-basis', scope, trialBasisSha256: fixed.sha256 } })
      for (const group of ['materialFiles', 'files']) {
      if (trialBasis[group] !== undefined && !Array.isArray(trialBasis[group])) fail(409, '试运行材料依据无效')
      for (const [index, raw] of (Array.isArray(trialBasis[group]) ? trialBasis[group] as unknown[] : []).entries()) {
        const file = obj(raw), reference = obj(file.reference), fileScope = obj(reference.scope)
        if (fileScope.projectId !== scope.projectId) fail(409, '试运行附件项目不匹配')
        const receipt = obj(await this.taskMaterials.call({ contractVersion: 1, action: 'task.material.get', scope: fileScope, input: { materialId: reference.materialId, version: reference.version } }, subject, peer)), material = obj(receipt.material), saved = obj(material.file)
        if (material.state !== 'published' || material.kind !== 'file' || material.name !== file.name || saved.contentType !== file.contentType || saved.sizeBytes !== file.sizeBytes || saved.sha256 !== file.sha256) fail(409, '试运行附件未发布或与固定依据不符')
        materials.push({ id: group === 'materialFiles' ? `trial-text-${index}` : `trial-file-${index}`, version: String(reference.version), sha256: file.sha256, bytes: file.sizeBytes, mediaType: file.contentType, required: true, reference })
      }
      }
    }
    const PACK_MAX_FILE_BYTES = 256 * 1024
    const PACK_MAX_TOTAL_BYTES = 1024 * 1024
    const PACK_TEXT_TYPES = new Set(['text/markdown', 'text/plain', 'application/json'])
    let packagedUpstreamBytes = 0
    const upstreamMaterials = upstreamHandoff.materials.map((item, index) => {
      const canPackage = item.relation === 'explicit-input'
        && item.kind === 'file'
        && typeof item.contentType === 'string' && PACK_TEXT_TYPES.has(item.contentType)
        && typeof item.sizeBytes === 'number' && item.sizeBytes <= PACK_MAX_FILE_BYTES
        && typeof item.sha256 === 'string'
        && packagedUpstreamBytes + item.sizeBytes <= PACK_MAX_TOTAL_BYTES
      if (canPackage) {
        packagedUpstreamBytes += item.sizeBytes!
        materials.push({
          id: `upstream-material-${index}`,
          version: String(item.version),
          sha256: item.sha256!,
          bytes: item.sizeBytes!,
          mediaType: item.contentType!,
          required: false,
          reference: { kind: 'task-material', scope: { projectId: scope.projectId, taskId: scope.taskId }, materialId: item.materialId, version: item.version },
        })
      }
      return {
        materialId: item.materialId,
        version: item.version,
        name: item.name,
        kind: item.kind,
        ...(item.deliverableKey ? { deliverableKey: item.deliverableKey } : {}),
        ...(item.sourcePath ? { sourcePath: item.sourcePath } : {}),
        ...(item.source ? { source: item.source } : {}),
        nodeId: item.nodeId,
        nodeTitle: item.nodeTitle,
        ...(item.resultId ? { resultId: item.resultId } : {}),
        ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
        ...(item.contentType ? { contentType: item.contentType } : {}),
        inPackage: canPackage,
      }
    })
    const bytes = materials.reduce((total, item) => total + Number(item.bytes), 0)
    if (bytes > 512 * 1024 * 1024) capacityExceeded('selected context exceeds supported package size')
    const contextBasis = {
      task: view.task, requirement: view.requirement, flow: view.flow, policy: view.policy, nodes: view.nodes,
      progress, results,
      upstreamResults, upstreamMaterials, relatedSessions,
      progressHasMore: currentWork.progressHasMore,
      olderProgress: { action: 'content.list', scope: { projectId: scope.projectId, taskId: scope.taskId }, input: { kind: 'progress', limit: 20 } },
      resultQuery: { action: 'content.list', scope: { projectId: scope.projectId, taskId: scope.taskId }, input: { kind: 'result', limit: 20 } },
      materialQuery: { action: 'task.material.list', scope: { projectId: scope.projectId, taskId: scope.taskId }, input: { limit: 20 } },
      readSequence: view.readSequence,
    }
    const fixedContext = await this.trialContent.prepare(scope.projectId, scope.taskId, contextBasis, 'task-context-basis')
    if (materials.length >= 512 || bytes + fixedContext.sizeBytes > 512 * 1024 * 1024) capacityExceeded('selected context exceeds supported package size')
    materials.push({ id: 'task-context-basis', version: fixedContext.sha256, sha256: fixedContext.sha256, bytes: fixedContext.sizeBytes, mediaType: 'application/json', required: true, reference: { kind: 'task-context-basis', scope, requestId, sha256: fixedContext.sha256 } })
    const inlineVersion = createHash('sha256').update(canonical(inline)).digest('hex')
    const plan = { projectId: scope.projectId, directory: obj(c.directory), owner: obj(c.owner), configuration: obj(c.configuration), manifest: { contractVersion: 1, cliCapability: taskAssistantSessionScope(scope, !!trialBasis), packageId: requestId, version: inlineVersion, inlineContext: { version: inlineVersion, value: inline }, materials } }
    if (Buffer.byteLength(JSON.stringify(plan.manifest)) > 256 * 1024) capacityExceeded('continuation manifest exceeds supported size')
    const currentView = await this.member(scope, subject, peer)
    if (currentView.readSequence !== view.readSequence) staleContext()
    await this.member(scope, subject, peer)
    return this.db.transaction(async tx => {
      await mutationLock(tx, 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`task-continuation:${subject}:${requestId}`])
      const concurrent = (await runSql<{ request: unknown; plan: unknown }>(tx, `SELECT request,plan FROM ${tableName(tx,'task_continuation_plans')} WHERE actor_id=$1 AND request_id=$2`, [subject, requestId])).rows[0]
      if (concurrent) { if (canonical(storedDirectoryRecord(concurrent.request)) !== canonical(c)) fail(409, 'continuation request id reused'); return { subject, requestId, plan: storedDirectoryRecord(concurrent.plan) } }
      await runSql(tx, `INSERT INTO ${tableName(tx,'task_continuation_plans')}(actor_id,request_id,project_id,task_id,node_id,link_id,request,plan,context_basis) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [subject, requestId, scope.projectId, scope.taskId, scope.nodeId ?? null, scope.linkId, JSON.stringify(c), JSON.stringify(plan), JSON.stringify(contextBasis)])
      return { subject, requestId, plan }
    })
  }
}
