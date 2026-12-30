// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, historyTime, facetFilter, overlap, nodeMapping, arrayValues, tableName, jsonField } from './portable.js'
import { projectTemplateClassification } from './project-task-configuration.js'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { TaskExternalSourceProjection, TaskFacetsSummary, TaskFacetsSummaryProvider, TaskListItem, TaskListPage, TaskOverviewSummary, TaskSortBy, TaskWorkflowNode } from '../../contracts/task-kernel.js'
import type { KernelAccess, KernelCommand, NodeRow, TaskRow, Tx } from './task-kernel-common.js'
import { bad, contributor, currentNodes, isTaskManager, loadNode, loadTask, nodeDto, taskDto, time } from './task-kernel-common.js'
import { canonical, type FlowDocument } from './task-kernel-flow.js'
import { collectUpstreamHandoff } from './task-kernel-handoff.js'
import { containsTerms, queryMatch, queryTerms } from './task-query.js'
import { personalTaskWork } from './task-personal-work.js'

type Cursor = { v: 1; kind: string; projectId: string; taskId: string; subject: string; access: string; projectRevision: number; membershipRevision: number; after: string; upper: string; filter: string }
const cipherKey = (secret: string) => createHash('sha256').update(secret).digest()
function encode(c: Cursor, secret?: string) {
  if (!secret) return Buffer.from(JSON.stringify(c)).toString('base64url')
  const nonce=randomBytes(12), cipher=createCipheriv('aes-256-gcm',cipherKey(secret),nonce)
  const plain=Buffer.from(JSON.stringify(c),'utf8')
  if (plain.length>2048) throw new Error('task cursor exceeds bounded size')
  const bytes=Buffer.concat([cipher.update(Buffer.concat([plain,Buffer.alloc(2048-plain.length,32)])),cipher.final()])
  return Buffer.concat([nonce,cipher.getAuthTag(),bytes]).toString('base64url')
}
function cursor(raw: string, expected: Omit<Cursor,'after'|'upper'>, secret?: string): Cursor {
  let c: Cursor
  try {
    const bytes=Buffer.from(raw,'base64url')
    if (secret) {
      const decipher=createDecipheriv('aes-256-gcm',cipherKey(secret),bytes.subarray(0,12));decipher.setAuthTag(bytes.subarray(12,28))
      c=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8')) as Cursor
    } else c=JSON.parse(bytes.toString('utf8')) as Cursor
  } catch { return bad(409,'snapshot-required','invalid cursor; obtain a new snapshot') }
  if (!c || typeof c !== 'object' || Object.keys(c).sort().join(',') !== 'access,after,filter,kind,membershipRevision,projectId,projectRevision,subject,taskId,upper,v'
    || Object.entries(expected).some(([key,value]) => c[key as keyof Cursor] !== value)
    || typeof c.after !== 'string' || typeof c.upper !== 'string' || c.after.length > 256 || c.upper.length > 128) return bad(409,'snapshot-required','cursor scope or authorization changed; obtain a new snapshot')
  return c
}
function cursorBase(kind: string, projectId: string, taskId: string, subject: string, a: KernelAccess, filter = ''): Omit<Cursor,'after'|'upper'> {
  return {v:1,kind,projectId,taskId,subject,access:a.access,projectRevision:a.projectRevision,membershipRevision:a.membershipRevision,filter}
}
const seqValue = (raw: string) => {
  if (!/^\d+$/.test(raw)) return bad(409,'snapshot-required','invalid sequence cursor')
  const n=Number(raw); if (!Number.isSafeInteger(n) || n<0) return bad(409,'snapshot-required','invalid sequence cursor')
  return n
}
async function head(tx: Tx, taskId: string): Promise<{actual:number;public:number;secret:string}> {
  const row=(await runSql<{sequence:string;public_sequence:string;cursor_secret:string}>(tx, `SELECT sequence,public_sequence,cursor_secret FROM ${tableName(tx,'task_kernel_change_heads')} WHERE task_id=$1`, [taskId])).rows[0]
  const actual=Number(row?.sequence), pub=Number(row?.public_sequence)
  if (!Number.isSafeInteger(actual) || actual<0 || !Number.isSafeInteger(pub) || pub<0 || pub>actual || typeof row?.cursor_secret!=='string') throw new Error('invalid task change head')
  return {actual,public:pub,secret:row.cursor_secret}
}
async function version(tx: Tx, taskId: string, kind: string, revision: number) {
  return (await runSql<{body:unknown}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind=$2 AND revision=$3`, [taskId,kind,revision])).rows[0]?.body ?? bad(404,'not-found','version not found')
}
async function consistent<T>(db: PluginDatabase, body: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(body,{readOnlySnapshot:true})
}
async function taskSummaries(tx: Tx, taskIds: string[], access: KernelAccess): Promise<Map<string, Pick<TaskListItem, 'summary' | 'readSequence' | 'activeNodeOwnerIds'>>> {
  const output = new Map<string, Pick<TaskListItem, 'summary' | 'readSequence' | 'activeNodeOwnerIds'>>()
  if (!taskIds.length) return output
  const rows=(await runSql<{task_id:string;sequence:string;public_sequence:string;active_required:string;completed_required:string;not_applicable_required:string;result_count:string;active_node_owners:string[]|null}>(tx, `
    WITH node_counts AS (
      SELECT n.task_id,count(*) AS active_required,
        count(CASE WHEN r.state='completed' THEN 1 END) AS completed_required,
        count(CASE WHEN r.state='not-applicable' THEN 1 END) AS not_applicable_required
      FROM ${tableName(tx,'task_kernel_nodes')} n JOIN ${tableName(tx,'task_kernel_rounds')} r
        ON r.task_id=n.task_id AND r.node_id=n.node_id AND r.round_id=n.round_id
      WHERE n.task_id IN (${arrayValues(tx,'$1')}) AND n.active AND n.required GROUP BY n.task_id
    ), active_owners AS (
      SELECT ${tx.dialect==='mysql' ? 'DISTINCT' : ''} task_id,${tx.dialect==='postgres' ? 'array_agg(owner_id ORDER BY priority,first_node)' : tx.dialect==='sqlite' ? 'json_group_array(owner_id ORDER BY priority,first_node)' : 'JSON_ARRAYAGG(owner_id) OVER (PARTITION BY task_id ORDER BY priority,first_node ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)'} AS active_node_owners
      FROM (
        SELECT n.task_id,n.owner_id,
          min(CASE WHEN r.state IN ('in-progress','recheck') THEN 0 ELSE 1 END) AS priority,
          min(n.node_id) AS first_node
        FROM ${tableName(tx,'task_kernel_nodes')} n JOIN ${tableName(tx,'task_kernel_rounds')} r
          ON r.task_id=n.task_id AND r.node_id=n.node_id AND r.round_id=n.round_id
        WHERE n.task_id IN (${arrayValues(tx,'$1')}) AND n.active AND r.state NOT IN ('completed','not-applicable')
          AND n.owner_id IS NOT NULL AND n.owner_id<>''
        GROUP BY n.task_id,n.owner_id
      ) grouped ${tx.dialect==='mysql' ? '' : 'GROUP BY task_id'}
    ), result_counts AS (
      SELECT task_id,count(*) AS result_count FROM ${tableName(tx,'task_kernel_content')}
      WHERE task_id IN (${arrayValues(tx,'$1')}) AND kind='result' GROUP BY task_id
    )
    SELECT h.task_id,h.sequence,h.public_sequence,
      COALESCE(n.active_required,0) AS active_required,COALESCE(n.completed_required,0) AS completed_required,
      COALESCE(n.not_applicable_required,0) AS not_applicable_required,COALESCE(r.result_count,0) AS result_count,
      o.active_node_owners
    FROM ${tableName(tx,'task_kernel_change_heads')} h LEFT JOIN node_counts n ON n.task_id=h.task_id
      LEFT JOIN active_owners o ON o.task_id=h.task_id
      LEFT JOIN result_counts r ON r.task_id=h.task_id WHERE h.task_id IN (${arrayValues(tx,'$1')})
  `, [taskIds])).rows
  const byTask=new Map(rows.map(row=>[row.task_id,row]))
  const count=(raw:string) => { const value=Number(raw); if (!Number.isSafeInteger(value) || value<0) throw new Error('invalid task summary'); return value }
  for (const taskId of taskIds) {
    const row=byTask.get(taskId)
    if (!row) throw new Error('missing task summary change head')
    const actual=count(row.sequence), pub=count(row.public_sequence)
    if (pub>actual) throw new Error('invalid public task change sequence')
    const activeNodeOwnerIds = Array.isArray(row.active_node_owners) ? row.active_node_owners.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
    output.set(taskId,{readSequence:access.access==='member'?actual:pub,summary:{
      activeRequiredNodeCount:count(row.active_required),completedRequiredNodeCount:count(row.completed_required),
      notApplicableRequiredNodeCount:count(row.not_applicable_required),resultCount:count(row.result_count),
    },...(activeNodeOwnerIds.length ? { activeNodeOwnerIds } : {})})
  }
  return output
}
async function workDetails(
  tx: Tx,
  projectId: string,
  taskId: string,
  subject: string,
  access: KernelAccess,
  node?: NodeRow,
  task?: TaskRow,
  flow?: FlowDocument,
  templateNode?: { node?: TaskWorkflowNode } | null,
) {
  const progress=(await runSql<{id:string;node_id:string|null;round_id:string|null;body:{text?:unknown};actor_id:string;requirement_revision:number|null;flow_revision:number|null;created_at:Date}>(tx, `SELECT id,node_id,round_id,body,actor_id,requirement_revision,flow_revision,created_at FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND kind='progress' AND ($2${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR node_id IS NULL OR node_id=$2) ORDER BY change_sequence DESC LIMIT 6`, [taskId,node?.node_id ?? null])).rows
  const sources=(await runSql<{link_id:string}>(tx, `SELECT link_id FROM ${tableName(tx,'task_kernel_source_links')} WHERE project_id=$1 AND task_id=$2 AND ${jsonField(tx,'document','state')}='attached' ORDER BY link_id${tx.dialect==='postgres' ? ' COLLATE "C"' : ''} LIMIT 21`, [projectId,taskId])).rows
  const materials=(await runSql<{material_id:string;version:number}>(tx, `SELECT material_id,version FROM ${tableName(tx,'task_kernel_material_versions')} WHERE task_id=$1 AND state='published' AND removed_at IS NULL ORDER BY material_id${tx.dialect==='postgres' ? ' COLLATE "C"' : ''},version LIMIT 21`, [taskId])).rows
  const upstream = node && task && flow ? await collectUpstreamHandoff(tx, task, node.node_id, flow, templateNode) : undefined
  const canManageTask = task ? isTaskManager(access, subject, task) : access.capabilities.includes('task.manage')
  return {
    permissions:{contribute:access.permissions.contribute,manage:canManageTask,loadContext:access.permissions.loadContext,nodeDecision:node ? canManageTask || node.owner_id===subject : null},
    recentProgress:progress.slice(0,5).map(row=>{if(typeof row.body?.text!=='string') throw new Error('invalid persisted task progress');return {id:row.id,nodeId:row.node_id,roundId:row.round_id,text:row.body.text,actorId:row.actor_id,requirementRevision:row.requirement_revision,flowRevision:row.flow_revision,createdAt:time(row.created_at)}}),
    progressHasMore:progress.length>5,sourceLinks:sources.slice(0,20).map(row=>row.link_id),sourceLinksHaveMore:sources.length>20,
    materials:materials.slice(0,20).map(row=>({materialId:row.material_id,version:row.version})),materialsHaveMore:materials.length>20,
    ...(upstream ? {
      upstreamResults:upstream.results.slice(0,20).map(({text:_text,...summary})=>summary),
      upstreamResultsHaveMore:upstream.results.length>20,
      upstreamMaterials:upstream.materials.slice(0,20).map(({sha256:_sha,relation:_rel,...summary})=>summary),
      upstreamMaterialsHaveMore:upstream.materials.length>20,
    } : {}),
    conditions:'Authorization facts are subject to current state, dependencies, revisions and server checks. Read all required source and material references and page older progress separately.',
  }
}
function addCalendarDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const next = new Date(Date.UTC(y!, m! - 1, d! + days))
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`
}

function priorityRank(priority: string | null): number {
  return priority === 'p0' ? 0 : priority === 'p1' ? 1 : priority === 'p2' ? 2 : priority === 'p3' ? 3 : 9
}

type ListRow = TaskRow & {cursor_created:string;cursor_updated:string;description_summary:string}

function sortOrderClause(sortBy: TaskSortBy | 'legacy-id', sortDir: 'asc' | 'desc') {
  if (sortBy === 'legacy-id') {
    return {
      orderBy: 't.id ASC',
      cursorFromRow: (row: ListRow) => row.id,
      applyCursor: (raw: string, params: unknown[]) => `t.id > $${params.push(raw)}`,
    }
  }
  const prioAsc = `CASE t.priority WHEN 'p0' THEN 0 WHEN 'p1' THEN 1 WHEN 'p2' THEN 2 WHEN 'p3' THEN 3 ELSE 9 END`
  const prioDesc = `CASE t.priority WHEN 'p3' THEN 0 WHEN 'p2' THEN 1 WHEN 'p1' THEN 2 WHEN 'p0' THEN 3 ELSE 9 END`
  const dateAsc = `COALESCE(t.delivery_date, '9999-12-31')`
  const dateDesc = `COALESCE(t.delivery_date, '0000-01-01')`
  if (sortBy === 'priority') {
    const expr = sortDir === 'asc' ? prioDesc : prioAsc
    return {
      orderBy: `${expr} ASC, t.updated_at DESC, t.id ASC`,
      cursorFromRow: (row: ListRow) => JSON.stringify([sortDir === 'asc' ? (row.priority === 'p3' ? 0 : row.priority === 'p2' ? 1 : row.priority === 'p1' ? 2 : row.priority === 'p0' ? 3 : 9) : priorityRank(row.priority), row.cursor_updated, row.id]),
      applyCursor: (raw: string, params: unknown[]) => {
        const [k1, k2, k3] = JSON.parse(raw) as [number, string, string]
        const p1 = params.push(k1), p2 = params.push(k2), p3 = params.push(k3)
        return `(${expr} > $${p1} OR (${expr} = $${p1} AND t.updated_at < $${p2}) OR (${expr} = $${p1} AND t.updated_at = $${p2} AND t.id > $${p3}))`
      },
    }
  }
  if (sortBy === 'deliveryDate') {
    const isDesc = sortDir === 'desc'
    const expr = isDesc ? dateDesc : dateAsc
    const op = isDesc ? '<' : '>'
    return {
      orderBy: `${expr} ${isDesc ? 'DESC' : 'ASC'}, t.id ${isDesc ? 'DESC' : 'ASC'}`,
      cursorFromRow: (row: ListRow) => JSON.stringify([row.delivery_date ?? (isDesc ? '0000-01-01' : '9999-12-31'), row.id]),
      applyCursor: (raw: string, params: unknown[]) => {
        const [k1, k2] = JSON.parse(raw) as [string, string]
        const p1 = params.push(k1), p2 = params.push(k2)
        return `(${expr}, t.id) ${op} ($${p1}, $${p2})`
      },
    }
  }
  if (sortBy === 'updatedAt' || sortBy === 'createdAt') {
    const col = sortBy === 'updatedAt' ? 't.updated_at' : 't.created_at'
    const isAsc = sortDir === 'asc'
    const op = isAsc ? '>' : '<'
    return {
      orderBy: `${col} ${isAsc ? 'ASC' : 'DESC'}, t.id ${isAsc ? 'ASC' : 'DESC'}`,
      cursorFromRow: (row: ListRow) => JSON.stringify([sortBy === 'updatedAt' ? row.cursor_updated : row.cursor_created, row.id]),
      applyCursor: (raw: string, params: unknown[]) => {
        const [k1, k2] = JSON.parse(raw) as [string, string]
        const p1 = params.push(k1), p2 = params.push(k2)
        return `(${col}, t.id) ${op} ($${p1}, $${p2})`
      },
    }
  }
  if (sortBy === 'displayKey') {
    const isDesc = sortDir === 'desc'
    const op = isDesc ? '<' : '>'
    return {
      orderBy: `t.id ${isDesc ? 'DESC' : 'ASC'}`,
      cursorFromRow: (row: ListRow) => row.id,
      applyCursor: (raw: string, params: unknown[]) => `t.id ${op} $${params.push(raw)}`,
    }
  }
  return {
    orderBy: `${prioAsc} ASC, ${dateAsc} ASC, t.updated_at DESC, t.id ASC`,
    cursorFromRow: (row: ListRow) => JSON.stringify([priorityRank(row.priority), row.delivery_date ?? '9999-12-31', row.cursor_updated, row.id]),
    applyCursor: (raw: string, params: unknown[]) => {
      const [k1, k2, k3, k4] = JSON.parse(raw) as [number, string, string, string]
      const p1 = params.push(k1), p2 = params.push(k2), p3 = params.push(k3), p4 = params.push(k4)
      return `(${prioAsc} > $${p1} OR (${prioAsc} = $${p1} AND ${dateAsc} > $${p2}) OR (${prioAsc} = $${p1} AND ${dateAsc} = $${p2} AND t.updated_at < $${p3}) OR (${prioAsc} = $${p1} AND ${dateAsc} = $${p2} AND t.updated_at = $${p3} AND t.id > $${p4}))`
    },
  }
}

async function computeFacetsSummary(tx: Tx, projectId: string): Promise<TaskFacetsSummary> {
  const rows = (await runSql<{ labels: string[] | null; external_source: TaskExternalSourceProjection | null }>(tx, `SELECT labels, external_source FROM ${tableName(tx,'task_kernel_tasks')} WHERE project_id=$1 AND purpose='ordinary'`, [projectId])).rows
  const labelSet = new Set<string>()
  const providersMap = new Map<string, {
    providerId: string
    providerName: string
    count: number
    columns: Map<string, { key: string; label: string; kind: TaskExternalSourceProjection['facets'][number]['kind']; filterable: boolean; showInList: boolean; values: Set<string> }>
  }>()
  for (const row of rows) {
    if (Array.isArray(row.labels)) {
      for (const label of row.labels) {
        if (typeof label === 'string' && label.length > 0 && labelSet.size < 100) labelSet.add(label)
      }
    }
    const src = row.external_source
    if (!src || typeof src.providerId !== 'string') continue
    let entry = providersMap.get(src.providerId)
    if (!entry) {
      entry = { providerId: src.providerId, providerName: src.providerName || src.providerId, count: 0, columns: new Map() }
      providersMap.set(src.providerId, entry)
    }
    entry.count++
    for (const facet of src.facets ?? []) {
      let col = entry.columns.get(facet.key)
      if (!col) {
        col = { key: facet.key, label: facet.label, kind: facet.kind, filterable: facet.filterable !== false, showInList: facet.showInList !== false, values: new Set() }
        entry.columns.set(facet.key, col)
      } else {
        if (facet.filterable === true) col.filterable = true
        if (facet.showInList === true) col.showInList = true
      }
      const vals = Array.isArray(facet.value) ? facet.value : facet.value ? [facet.value] : []
      for (const v of vals) {
        if (col.values.size < 50) col.values.add(v)
      }
    }
  }
  const providers: TaskFacetsSummaryProvider[] = [...providersMap.values()]
    .sort((a, b) => b.count - a.count || a.providerId.localeCompare(b.providerId))
    .map(p => ({
      providerId: p.providerId,
      providerName: p.providerName,
      count: p.count,
      columns: [...p.columns.values()].map(col => ({
        key: col.key,
        label: col.label,
        kind: col.kind,
        filterable: col.filterable,
        showInList: col.showInList,
        values: [...col.values].sort(),
      })),
    }))
  return { contractVersion: 1, labels: [...labelSet].sort(), providers }
}

export async function readTaskKernel(db: PluginDatabase, c: KernelCommand, subject: string, access: KernelAccess): Promise<unknown> {
  const {projectId}=c.scope, taskId=c.scope.taskId ?? '', input=c.input!
  if ((c.action==='task.context.get' || c.action==='task.summary.get' || c.action==='node.context.get' || c.action==='task.template.get') && !access.permissions.loadContext) return bad(403,'permission-denied','project member context access is required')
  if (c.action==='operation.get') {
    contributor(access)
    const row=(await runSql<{receipt:unknown}>(db, `SELECT receipt FROM ${tableName(db,'task_kernel_operations')} WHERE actor_id=$1 AND project_id=$2 AND operation_id=$3`, [subject,projectId,(input as unknown as {operationId:string}).operationId])).rows[0]
    return row?.receipt ?? bad(404,'not-found','operation has no committed receipt')
  }
  if (c.action==='task.facets.summary') {
    return consistent(db, tx => computeFacetsSummary(tx, projectId))
  }
  if (c.action==='task.overview.summary') {
    const today = input.today ?? new Date().toISOString().slice(0, 10)
    const weekEnd = addCalendarDays(today, 6)
    return consistent(db, async tx => {
      const row = (await runSql<{
        total: number
        in_progress: number
        not_started: number
        completed: number
        cancelled: number
        overdue: number
        due_this_week: number
        unassigned: number
      }>(tx, `SELECT
          count(*)${tx.dialect==='postgres' ? '::int' : ''} AS total,
          count(CASE WHEN t.status = 'in-progress' THEN 1 END)${tx.dialect==='postgres' ? '::int' : ''} AS in_progress,
          count(CASE WHEN t.status = 'not-started' THEN 1 END)${tx.dialect==='postgres' ? '::int' : ''} AS not_started,
          count(CASE WHEN t.status = 'completed' THEN 1 END)${tx.dialect==='postgres' ? '::int' : ''} AS completed,
          count(CASE WHEN t.status = 'cancelled' THEN 1 END)${tx.dialect==='postgres' ? '::int' : ''} AS cancelled,
          count(CASE WHEN t.delivery_date IS NOT NULL AND t.delivery_date < $2 AND t.status NOT IN ('completed','cancelled') THEN 1 END)${tx.dialect==='postgres' ? '::int' : ''} AS overdue,
          count(CASE WHEN t.delivery_date >= $2 AND t.delivery_date <= $3 AND t.status NOT IN ('completed','cancelled') THEN 1 END)${tx.dialect==='postgres' ? '::int' : ''} AS due_this_week,
          count(CASE WHEN t.owner_id IS NULL AND t.status NOT IN ('completed','cancelled') THEN 1 END)${tx.dialect==='postgres' ? '::int' : ''} AS unassigned
        FROM ${tableName(tx,'task_kernel_tasks')} t
        WHERE t.project_id = $1
          AND t.purpose = 'ordinary'
          AND NOT (t.source_sync AND t.source_history AND NOT t.started)`, [projectId, today, weekEnd])).rows[0]
      const summary: TaskOverviewSummary = {
        contractVersion: 1,
        total: row?.total ?? 0,
        byStatus: {
          inProgress: row?.in_progress ?? 0,
          notStarted: row?.not_started ?? 0,
          completed: row?.completed ?? 0,
          cancelled: row?.cancelled ?? 0,
        },
        risks: {
          overdue: row?.overdue ?? 0,
          dueThisWeek: row?.due_this_week ?? 0,
          unassigned: row?.unassigned ?? 0,
        },
      }
      return summary
    })
  }
  if (c.action==='task.list') {
    if (input.includePersonalWork && (access.access !== 'member' || !access.permissions.loadContext)) return bad(403,'permission-denied','personal work requires project membership')
    if (input.includePersonalWork && input.participantId !== subject) return bad(400,'invalid-input','personal work must select the authenticated participant')
    const purpose=input.purpose ?? 'ordinary'
    if (purpose==='template-trial' && access.access==='public') return bad(403,'permission-denied','trial access requires project membership')
    const sortBy: TaskSortBy | 'legacy-id' = input.sortBy ?? 'legacy-id'
    const sortDir: 'asc' | 'desc' = input.sortDir ?? (sortBy === 'updatedAt' || sortBy === 'createdAt' || sortBy === 'priority' ? 'desc' : 'asc')
    const today = input.today ?? new Date().toISOString().slice(0, 10)
    const filterFingerprint = createHash('sha256').update(JSON.stringify([
      purpose, input.templateId ?? null, input.query ?? null, input.status ?? null, input.statuses ?? null,
      input.ownerId ?? null, input.ownerIds ?? null, input.participantId ?? null, input.includePersonalWork ?? false,
      input.priorities ?? null, input.typeKeys ?? null, input.labels ?? null, input.labelMatch ?? 'any',
      input.domainKeys ?? null,
      input.deliveryDateState ?? null, input.deliveryDateFrom ?? null, input.deliveryDateTo ?? null,
      input.deliveryDateState ? today : null, input.sourceProviderId ?? null, input.sourceFacets ?? null,
      input.includeSourceHistory ?? null, input.triageOnly ?? false, input.view ?? null, sortBy, sortDir,
    ])).digest('hex')
    const base=cursorBase('task.list',projectId,'',subject,access,filterFingerprint), position=input.cursor ? cursor(input.cursor,base).after : ''
    const order = sortOrderClause(sortBy, sortDir)
    return consistent(db, async tx => {
      const params: unknown[] = [projectId, purpose]
      const where: string[] = ['t.project_id=$1', 't.purpose=$2']
      if (position) {
        try { where.push(order.applyCursor(position, params)) } catch { return bad(409, 'snapshot-required', 'invalid task list cursor') }
      }
      if (input.templateId) where.push(`${jsonField(tx,'t.template_ref','id')}=$${params.push(input.templateId)}`)
      const terms = queryTerms(input.query)
      if (terms.length) where.push(containsTerms(`concat_ws(' ',t.title,t.id,t.type_name,COALESCE(${jsonField(tx,'t.external_source','externalKey')},''),COALESCE(${jsonField(tx,'t.external_source','providerName')},''),${jsonField(tx,'r.body','goal')},${jsonField(tx,'r.body','scope')},${jsonField(tx,'r.body','completionCriteria')})`,params.push(terms),tx))
      if (input.status) where.push(`t.status=$${params.push(input.status)}`)
      if (input.statuses?.length) where.push(`t.status IN (${arrayValues(tx,'$'+params.push(input.statuses))})`)
      if (input.ownerId) where.push(`t.owner_id=$${params.push(input.ownerId)}`)
      if (input.ownerIds?.length) {
        const includeUnassigned = input.ownerIds.includes('unassigned')
        const concrete = input.ownerIds.filter(id => id !== 'unassigned')
        const parts: string[] = []
        if (includeUnassigned) parts.push('t.owner_id IS NULL')
        if (concrete.length) parts.push(`t.owner_id IN (${arrayValues(tx,'$'+params.push(concrete))})`)
        where.push(`(${parts.join(' OR ')})`)
      }
      if (input.participantId) {
        const p = params.push(input.participantId)
        where.push(`(t.owner_id=$${p} OR EXISTS (SELECT 1 FROM ${tableName(tx,'task_kernel_nodes')} participant WHERE participant.task_id=t.id AND participant.active AND participant.owner_id=$${p}))`)
      }
      if (input.priorities?.length) {
        const includeNone = input.priorities.includes('none')
        const concrete = input.priorities.filter(p => p !== 'none')
        const parts: string[] = []
        if (includeNone) parts.push('t.priority IS NULL')
        if (concrete.length) parts.push(`t.priority IN (${arrayValues(tx,'$'+params.push(concrete))})`)
        where.push(`(${parts.join(' OR ')})`)
      }
      if (input.typeKeys?.length) where.push(`t.type_key IN (${arrayValues(tx,'$'+params.push(input.typeKeys))})`)
      if (input.labels?.length) {
        where.push(overlap(tx,'t.labels','$'+params.push(input.labels),input.labelMatch==='all'))
      }
      if (input.domainKeys?.length) {
        const includeUnassigned = input.domainKeys.includes('unassigned')
        const concrete = input.domainKeys.filter(key => key !== 'unassigned')
        const parts: string[] = []
        if (includeUnassigned) parts.push('t.primary_domain IS NULL')
        if (concrete.length) {
          const p = params.push(concrete)
          parts.push(`(t.primary_domain IN (${arrayValues(tx,'$'+p)}) OR ${overlap(tx,'t.related_domains','$'+p)})`)
        }
        where.push(`(${parts.join(' OR ')})`)
      }
      if (input.deliveryDateState === 'unscheduled') {
        where.push('t.delivery_date IS NULL')
      } else if (input.deliveryDateState === 'overdue') {
        where.push(`t.delivery_date IS NOT NULL AND t.delivery_date < $${params.push(today)} AND t.status NOT IN ('completed','cancelled')`)
      } else if (input.deliveryDateState === 'today') {
        where.push(`t.delivery_date = $${params.push(today)}`)
      } else if (input.deliveryDateState === 'this-week') {
        const pStart = params.push(today), pEnd = params.push(addCalendarDays(today, 6))
        where.push(`t.delivery_date >= $${pStart} AND t.delivery_date <= $${pEnd}`)
      }
      if (input.deliveryDateFrom) where.push(`t.delivery_date >= $${params.push(input.deliveryDateFrom)}`)
      if (input.deliveryDateTo) where.push(`t.delivery_date <= $${params.push(input.deliveryDateTo)}`)
      if (input.sourceProviderId === 'local') {
        where.push('t.external_source IS NULL')
      } else if (input.sourceProviderId) {
        where.push(`${jsonField(tx,'t.external_source','providerId')}=$${params.push(input.sourceProviderId)}`)
      }
      if (input.sourceFacets?.length) {
        for (const facet of input.sourceFacets) {
          const pKey = params.push(facet.key), pVal = params.push(facet.value)
          where.push(facetFilter(tx,pKey,pVal))
        }
      }
      if (input.view === 'active') {
        where.push(`t.status IN ('not-started','in-progress') AND NOT (t.source_sync AND t.source_history AND NOT t.started)`)
      } else if (input.view === 'done') {
        where.push(`(t.status IN ('completed','cancelled') OR (t.source_sync AND t.source_history AND NOT t.started))`)
      } else if (input.includeSourceHistory === false) {
        where.push('NOT (t.source_sync AND t.source_history AND NOT t.started)')
      }
      if (input.triageOnly === true) {
        where.push(`t.status NOT IN ('completed','cancelled') AND NOT (t.source_sync AND t.source_history AND NOT t.started) AND (t.priority IS NULL OR t.owner_id IS NULL)`)
      }
      const limitParam = params.push(input.limit + 1)
      const cursorTime = (column:'t.created_at'|'t.updated_at') => tx.dialect==='postgres'
        ? `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` : column
      const rows=(await runSql<ListRow>(tx, `SELECT t.*,${cursorTime('t.created_at')} AS cursor_created,${cursorTime('t.updated_at')} AS cursor_updated,
        ${jsonField(tx,'p.body','configuration.source')} AS classification_source,substr(concat_ws(' ',${jsonField(tx,'r.body','goal')},${jsonField(tx,'r.body','scope')},${jsonField(tx,'r.body','completionCriteria')}),1,320) AS description_summary
        FROM ${tableName(tx,'task_kernel_tasks')} t LEFT JOIN ${tableName(tx,'task_kernel_versions')} r ON r.task_id=t.id AND r.kind='requirement' AND r.revision=t.requirement_revision
        LEFT JOIN ${tableName(tx,'task_kernel_versions')} p ON p.task_id=t.id AND p.kind='policy' AND p.revision=t.policy_revision
        WHERE ${where.join(' AND ')} ORDER BY ${order.orderBy} LIMIT $${limitParam}`, params)).rows
      const more=rows.length>input.limit, page=rows.slice(0,input.limit)
      const summaries=await taskSummaries(tx,page.map(row=>row.id),access)
      const tasks: TaskListItem[] = []
      for (const row of page) tasks.push({...taskDto(row),descriptionSummary:row.description_summary,...(input.query ? {match:queryMatch(input.query,row.title,row.id)} : {}),...summaries.get(row.id)!,...(input.includePersonalWork ? {personalWork:await personalTaskWork(tx,row,subject,access)} : {})})
      const facetsSummary = !input.cursor && purpose === 'ordinary' && input.includeFacets === true ? await computeFacetsSummary(tx, projectId) : undefined
      return {contractVersion:1,tasks,nextCursor:more ? encode({...base,after:order.cursorFromRow(page.at(-1)!),upper:''}) : null,hasMore:more,...(facetsSummary ? {facetsSummary} : {})} satisfies TaskListPage
    })
  }
  return consistent(db, async tx => {
    const task=await loadTask(tx,projectId,taskId)
    if (task.purpose==='template-trial' && access.access==='public') return bad(404,'not-found','task not found')
    const state=await head(tx,taskId), readSequence=access.access==='member'?state.actual:state.public
    if (c.action==='task.summary.get') {
      const value=taskDto(task), nodes=await currentNodes(tx,taskId), work=await workDetails(tx,projectId,taskId,subject,access,undefined,task)
      const requirement=await version(tx,taskId,'requirement',task.requirement_revision) as {goal?:string;scope?:string;completionCriteria?:string}
      return {contractVersion:1,subject,access:access.access,
        task:{projectId,taskId,title:value.title,displayKey:value.displayKey,typeKey:value.typeKey,typeName:value.typeName,typeNameSource:projectTemplateClassification(task.type_key,task.purpose,task.classification_source,task.template_ref)?'project-template':'snapshot',ownerId:value.ownerId,status:value.status,priority:value.priority,deliveryDate:value.deliveryDate,labels:value.labels,primaryDomain:value.primaryDomain,relatedDomains:value.relatedDomains,...(value.externalSource ? {externalSource:value.externalSource} : {}),revision:value.revision,requirementRevision:value.requirementRevision,flowRevision:value.flowRevision,updatedAt:value.updatedAt,descriptionSummary:[requirement.goal,requirement.scope,requirement.completionCriteria].filter(Boolean).join(' ').slice(0,320)},
        nodes:nodes.slice(0,20).map(nodeDto),nodesHaveMore:nodes.length>20,
        recentProgress:work.recentProgress.map(entry=>({...entry,text:entry.text.slice(0,320),...(entry.text.length>320?{textTruncated:true}: {})})),progressHasMore:work.progressHasMore,permissions:work.permissions,readSequence}
    }
    if (c.action==='node.list') {
      const filter=JSON.stringify([readSequence,input.query ?? null,input.ownerId ?? null,input.state ?? null])
      const base=cursorBase('node.list',projectId,taskId,subject,access,filter), position=input.cursor ? cursor(input.cursor,base,state.secret).after : ''
      const rows=tx.dialect!=="postgres" ? await nodePage(tx,task,position,input) : (await runSql<NodeRow & {description_summary:string}>(tx, `SELECT n.*,r.round_no,r.cycle,r.state,r.decision_id,r.applicability_decision_id,r.previous_state,
        substr(concat_ws(' ',f.node->>'instructions',standard.body->>'purpose',(SELECT string_agg(value,' ') FROM jsonb_array_elements_text(standard.body->'guidance')),(SELECT string_agg(value,' ') FROM jsonb_array_elements_text(standard.body->'completion')),f.node->>'completion',f.node->>'confirmation'),1,320) AS description_summary
        FROM ${tableName(tx,'task_kernel_nodes')} n JOIN ${tableName(tx,'task_kernel_rounds')} r ON r.task_id=n.task_id AND r.node_id=n.node_id AND r.round_id=n.round_id
        JOIN ${tableName(tx,'task_kernel_versions')} v ON v.task_id=n.task_id AND v.kind='flow' AND v.revision=$7
        LEFT JOIN LATERAL (SELECT value AS node FROM jsonb_array_elements(v.body->'nodes') WHERE value->>'nodeId'=n.node_id LIMIT 1) f ON true
        LEFT JOIN LATERAL (
          SELECT definition.value AS body FROM ${tableName(tx,'task_kernel_versions')} template
          CROSS JOIN LATERAL (SELECT value FROM jsonb_array_elements(template.body->'templateRef'->'nodeMapping') WHERE value->>'nodeId'=n.node_id LIMIT 1) mapping
          CROSS JOIN LATERAL (SELECT value FROM jsonb_array_elements(template.body->'manifest'->'nodes') WHERE value->>'id'=mapping.value->>'templateNodeId' LIMIT 1) source
          CROSS JOIN LATERAL (SELECT value FROM jsonb_array_elements(template.body->'manifest'->'standards') WHERE value->>'id'=source.value->'standard'->>'id' AND value->>'version'=source.value->'standard'->>'version' LIMIT 1) definition
          WHERE template.task_id=n.task_id AND template.kind='template' ORDER BY template.revision DESC LIMIT 1
        ) standard ON true
        WHERE n.task_id=$1 AND n.active AND n.node_id>$2
          AND ${containsTerms("concat_ws(' ',n.title,f.node->>'instructions',f.node->>'inputs',f.node->>'outputs',f.node->>'completion',f.node->>'confirmation',standard.body->>'purpose',standard.body->>'guidance',standard.body->>'inputs',standard.body->>'outputs',standard.body->>'completion',standard.body->>'confirmation')",4,tx)}
          AND ($5${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR n.owner_id=$5) AND ($6${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR r.state=$6) ORDER BY n.node_id LIMIT $3`, [taskId,position,input.limit+1,queryTerms(input.query),input.ownerId ?? null,input.state ?? null,task.flow_revision])).rows
      const more=rows.length>input.limit, page=rows.slice(0,input.limit)
      return {contractVersion:1,subject,access:access.access,task:taskDto(task),nodes:page.map(row=>({...nodeDto(row),descriptionSummary:row.description_summary,...(input.query ? {match:queryMatch(input.query,row.title)} : {})})),nextCursor:more ? encode({...base,after:page.at(-1)!.node_id,upper:''},state.secret) : null,hasMore:more,readSequence}
    }
    if (c.action==='task.view.get' || c.action==='task.context.get') {
      const nodes=await currentNodes(tx,taskId)
      const requirement=await version(tx,taskId,'requirement',task.requirement_revision)
      const flow=await version(tx,taskId,'flow',task.flow_revision)
      const policy=await version(tx,taskId,'policy',task.policy_revision)
      const base=cursorBase('changes',projectId,taskId,subject,access)
      const trialBasis = task.purpose === 'template-trial' ? (await version(tx,taskId,'template',1) as {trialBasis?:unknown}).trialBasis : undefined
      const work=c.action==='task.context.get' ? await workDetails(tx,projectId,taskId,subject,access,undefined,task) : undefined
      const summary=(await taskSummaries(tx,[taskId],access)).get(taskId)!
      return {contractVersion:1,subject,access:access.access,task:taskDto(task),requirement,flow,policy,...(trialBasis ? {trialBasis} : {}),...(work ? {work} : {}),nodes:nodes.map(nodeDto),snapshotCursor:encode({...base,after:String(state.actual),upper:''},state.secret),summary:summary.summary,readSequence:summary.readSequence}
    }
    if (c.action==='task.flow.get' || c.action==='task.requirements.get') {
      const kind=c.action==='task.flow.get'?'flow':'requirement'
      const revision=input.revision ?? (kind==='flow'?task.flow_revision:task.requirement_revision)
      const body=await version(tx,taskId,kind,revision)
      return {contractVersion:1,revision,...(kind==='flow'?{flow:body}:{requirement:body}),readSequence}
    }
    if (c.action==='task.template.get') return {contractVersion:1,subject,access:'member',template:await version(tx,taskId,'template',1),readSequence}
    if (c.action==='task.parts.get') {
      const rows=(await runSql<NodeRow>(tx, `SELECT n.*,r.round_no,r.cycle,r.state,r.decision_id,r.applicability_decision_id,r.previous_state FROM ${tableName(tx,'task_kernel_nodes')} n JOIN ${tableName(tx,'task_kernel_rounds')} r ON r.task_id=n.task_id AND r.node_id=n.node_id AND r.round_id=n.round_id WHERE n.task_id=$1 AND n.node_id IN (${arrayValues(tx,'$2')}) ORDER BY n.node_id`, [taskId,input.nodeIds])).rows
      if (rows.length!==input.nodeIds.length) return bad(404,'not-found','one or more nodes not found')
      return {contractVersion:1,subject,access:access.access,task:taskDto(task),nodes:rows.map(nodeDto),readSequence}
    }
    if (c.action==='node.get' || c.action==='node.context.get') {
      const node=await loadNode(tx,taskId,c.scope.nodeId!)
      if (input?.roundId && input.roundId!==node.round_id) {
        const row=(await runSql<{round_id:string;round_no:number;cycle:number;state:string;decision_id:string|null;applicability_decision_id:string|null;reason:string}>(tx, `SELECT round_id,round_no,cycle,state,decision_id,applicability_decision_id,reason FROM ${tableName(tx,'task_kernel_rounds')} WHERE task_id=$1 AND node_id=$2 AND round_id=$3`, [taskId,node.node_id,input.roundId])).rows[0]
        if (!row) return bad(404,'not-found','round not found')
        return {contractVersion:1,task:taskDto(task),node:nodeDto(node),round:{roundId:row.round_id,roundNo:row.round_no,cycle:row.cycle,state:row.state,decisionId:row.state==='not-applicable'?null:row.decision_id,applicabilityDecisionId:row.applicability_decision_id,reason:row.reason},readSequence}
      }
      if (c.action==='node.context.get') {
        const requirement=await version(tx,taskId,'requirement',task.requirement_revision)
        const flow=await version(tx,taskId,'flow',task.flow_revision)
        const policy=await version(tx,taskId,'policy',task.policy_revision)
        let templateNode:null | {templateRef:unknown;node:unknown;standard:unknown}=null, trialBasis: unknown
        if (task.template_ref || task.adopted_template_revision > 1) {
          type SavedTemplate = {templateRef:NonNullable<typeof task.template_ref>;manifest:{nodes:Array<{id:string;standard:{id:string;version:string}}>;standards:Array<{id:string;version:string}>};trialBasis?:unknown}
          const adopted=await version(tx,taskId,'template',task.adopted_template_revision) as SavedTemplate
          const historical=(await runSql<{body:SavedTemplate}>(tx, `SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='template' AND ${nodeMapping(tx)} ORDER BY revision DESC LIMIT 1`, [taskId,JSON.stringify([{nodeId:node.node_id}])])).rows[0]?.body
          const saved=historical ?? adopted
          trialBasis=saved.trialBasis
          if (!saved || task.adopted_template_revision===1 && canonical(saved.templateRef)!==canonical(task.template_ref) || !Array.isArray(saved.manifest?.nodes) || !Array.isArray(saved.manifest?.standards)) throw new Error('invalid saved task template snapshot')
          const mapped=saved.templateRef.nodeMapping.find(item=>item.nodeId===node.node_id)
          if (mapped) {
            const source=saved.manifest.nodes.find(item=>item.id===mapped.templateNodeId)
            const standard=source && saved.manifest.standards.find(item=>item.id===source.standard.id && item.version===source.standard.version)
            if (!source || !standard) throw new Error('saved template node or standard is missing')
            templateNode={templateRef:saved.templateRef,node:source,standard}
          }
        }
        const work=await workDetails(tx,projectId,taskId,subject,access,node,task,flow as FlowDocument,templateNode as { node?: TaskWorkflowNode } | null)
        return {contractVersion:1,subject,access:access.access,task:taskDto(task),node:nodeDto(node),requirement,flow,policy,templateNode,work,...(trialBasis ? {trialBasis} : {}),readSequence}
      }
      return {contractVersion:1,task:taskDto(task),node:nodeDto(node),readSequence}
    }
    if (c.action==='content.get') {
      const row=(await runSql<{id:string;kind:string;node_id:string|null;round_id:string|null;body:unknown;actor_id:string;requirement_revision:number|null;flow_revision:number|null;created_at:Date}>(tx, `SELECT * FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND kind=$2 AND id=$3`, [taskId,input.kind,input.id])).rows[0]
      if (!row) return bad(404,'not-found','content not found')
      return {contractVersion:1,content:{id:row.id,kind:row.kind,version:1,scope:row.node_id === null ? 'task' : 'node',...(row.node_id === null ? {} : {nodeId:row.node_id,roundId:row.round_id,requirementRevision:row.requirement_revision,flowRevision:row.flow_revision}),body:row.body,actorId:row.actor_id,createdAt:time(row.created_at)},readSequence}
    }
    if (c.action==='task.request.get') {
      const row=(await runSql<{id:string;kind:string;node_id:string|null;round_id:string|null;task_revision:number;node_revision:number|null;body:unknown;actor_id:string;status:string;created_at:Date}>(tx, `SELECT * FROM ${tableName(tx,'task_kernel_requests')} WHERE task_id=$1 AND id=$2`, [taskId,input.requestId])).rows[0]
      if (!row) return bad(404,'not-found','request not found')
      return {contractVersion:1,request:{requestId:row.id,kind:row.kind,nodeId:row.node_id,roundId:row.round_id,taskRevision:row.task_revision,nodeRevision:row.node_revision,body:row.body,actorId:row.actor_id,status:row.status,createdAt:time(row.created_at)},readSequence}
    }
    if (c.action==='task.decision.get') {
      const row=(await runSql<{id:string;kind:string;node_id:string|null;round_id:string|null;cycle:number;active:boolean;body:unknown;actor_id:string;created_at:Date}>(tx, `SELECT * FROM ${tableName(tx,'task_kernel_decisions')} WHERE task_id=$1 AND id=$2`, [taskId,input.decisionId])).rows[0]
      if (!row) return bad(404,'not-found','decision not found')
      return {contractVersion:1,decision:{decisionId:row.id,kind:row.kind,nodeId:row.node_id,roundId:row.round_id,cycle:row.cycle,active:row.active,body:row.body,actorId:row.actor_id,createdAt:time(row.created_at)},readSequence}
    }
    if (c.action==='task.requests.list' || c.action==='task.decisions.list') {
      const isRequest=c.action==='task.requests.list', table=isRequest?'task_kernel_requests':'task_kernel_decisions', newest=input.order!=='oldest'
      const filter=JSON.stringify([readSequence,input.query ?? null,input.actorId ?? null,input.nodeId ?? null,input.createdFrom ?? null,input.createdBefore ?? null,input.kind ?? null,input.status ?? null,input.active ?? null,newest])
      const base=cursorBase(c.action,projectId,taskId,subject,access,createHash('sha256').update(filter).digest('hex')), current=state.actual
      const position=input.cursor ? cursor(input.cursor,base,state.secret) : {...base,after:`${newest?current+1:0}:`,upper:String(current)}
      const divider=position.after.indexOf(':'), upper=seqValue(position.upper)
      if (divider<1) return bad(409,'snapshot-required','invalid page cursor')
      const after=seqValue(position.after.slice(0,divider)), afterId=position.after.slice(divider+1)
      if (after>upper+1 || upper>current || afterId.length>128) return bad(409,'snapshot-required','invalid page cursor')
      const rows=(await runSql<{id:string;kind:string;node_id:string|null;round_id:string|null;actor_id:string;created_sequence:string;created_at:Date;summary:string;summary_truncated:boolean;status?:string;active?:boolean}>(tx, `
        SELECT id,kind,node_id,round_id,actor_id,created_sequence,created_at,${isRequest?'status':'active'},
          substr(${jsonField(tx,'body','reason')},1,320) AS summary,${tx.dialect==='mysql' ? 'char_length' : 'length'}(${jsonField(tx,'body','reason')})>320 AS summary_truncated
        FROM ${tableName(tx,table)} WHERE task_id=$1 AND (created_sequence,id)${newest?'<':'>'}($2,$3) AND created_sequence<=$4
          AND ${containsTerms(`concat_ws(' ',kind,${jsonField(tx,'body','reason')},${jsonField(tx,'body','title')})`,6,tx)}
          AND ($7${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR actor_id=$7) AND ($8${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR node_id=$8)
          AND ($9${tx.dialect==='postgres' ? '::timestamptz' : ''} IS NULL OR created_at>=$9) AND ($10${tx.dialect==='postgres' ? '::timestamptz' : ''} IS NULL OR created_at<$10)
          AND ($11${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR kind=$11) AND ($12${tx.dialect==='postgres' ? (isRequest?'::text':'::boolean') : ''} IS NULL OR ${isRequest?'status':'active'}=$12)
        ORDER BY created_sequence ${newest?'DESC':'ASC'},id ${newest?'DESC':'ASC'} LIMIT $5`, [taskId,after,afterId,upper,input.limit+1,queryTerms(input.query),input.actorId ?? null,input.nodeId ?? null,historyTime(input.createdFrom),historyTime(input.createdBefore),input.kind ?? null,isRequest?input.status ?? null:input.active ?? null])).rows
      const more=rows.length>input.limit, page=rows.slice(0,input.limit), last=page.at(-1)
      return {contractVersion:1,items:page.map(row=>({id:row.id,kind:row.kind,nodeId:row.node_id,roundId:row.round_id,actorId:row.actor_id,createdAt:time(row.created_at),summary:row.summary ?? '',summaryTruncated:row.summary_truncated===true,...(isRequest?{status:row.status}:{active:row.active})})),nextCursor:more && last ? encode({...base,after:`${last.created_sequence}:${last.id}`,upper:String(upper)},state.secret) : null,hasMore:more,readSequence}
    }
    if (c.action==='content.list') {
      const newest=input.order!=='oldest', filter=JSON.stringify([input.kind,input.query ?? null,input.actorId ?? null,input.nodeId ?? null,input.createdFrom ?? null,input.createdBefore ?? null,newest])
      const base=cursorBase('content.list',projectId,taskId,subject,access,createHash('sha256').update(filter).digest('hex')), position=input.cursor ? cursor(input.cursor,base,state.secret) : {...base,after:String(newest?state.actual+1:0),upper:String(state.actual)}
      const after=seqValue(position.after), upper=seqValue(position.upper), current=state.actual
      if (after>upper+1 || upper>current) return bad(409,'snapshot-required','invalid content cursor')
      const rows=(await runSql<{id:string;node_id:string|null;round_id:string|null;actor_id:string;change_sequence:string;created_at:Date;summary:string;summary_truncated:boolean}>(tx, `
        SELECT id,node_id,round_id,actor_id,change_sequence,created_at,substr(${jsonField(tx,'body','text')},1,320) AS summary,${tx.dialect==='mysql' ? 'char_length' : 'length'}(${jsonField(tx,'body','text')})>320 AS summary_truncated
        FROM ${tableName(tx,'task_kernel_content')} WHERE task_id=$1 AND kind=$2 AND change_sequence${newest?'<':'>'}$3 AND change_sequence<=$4
          AND ${containsTerms(`COALESCE(${jsonField(tx,'body','text')},'')`,6,tx)} AND ($7${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR actor_id=$7) AND ($8${tx.dialect==='postgres' ? '::text' : ''} IS NULL OR node_id=$8)
          AND ($9${tx.dialect==='postgres' ? '::timestamptz' : ''} IS NULL OR created_at>=$9) AND ($10${tx.dialect==='postgres' ? '::timestamptz' : ''} IS NULL OR created_at<$10)
        ORDER BY change_sequence ${newest?'DESC':'ASC'} LIMIT $5`, [taskId,input.kind,after,upper,input.limit+1,queryTerms(input.query),input.actorId ?? null,input.nodeId ?? null,historyTime(input.createdFrom),historyTime(input.createdBefore)])).rows
      const more=rows.length>input.limit, page=rows.slice(0,input.limit)
      return {contractVersion:1,content:page.map(row=>({id:row.id,kind:input.kind,version:1,scope:row.node_id === null ? 'task' : 'node',...(row.node_id === null ? {} : {nodeId:row.node_id,roundId:row.round_id}),actorId:row.actor_id,createdAt:time(row.created_at),summary:row.summary,summaryTruncated:row.summary_truncated})),nextCursor:more ? encode({...base,after:String(page.at(-1)!.change_sequence),upper:String(upper)},state.secret) : null,hasMore:more,readSequence}
    }
    if (c.action==='task.changes.list') {
      const base=cursorBase('changes',projectId,taskId,subject,access), position=cursor(input.cursor!,base,state.secret), after=seqValue(position.after), current=state.actual
      if (after>current) return bad(409,'snapshot-required','cursor is ahead of task')
      const rows=(await runSql<{sequence:string;public_sequence:string|null;kind:string;reference:unknown;visibility:string}>(tx, `SELECT sequence,public_sequence,kind,reference,visibility FROM ${tableName(tx,'task_kernel_changes')} WHERE task_id=$1 AND sequence>$2 AND sequence<=$3${access.access==='public'?" AND visibility='public'":''} ORDER BY sequence LIMIT $4`, [taskId,after,current,input.limit+1])).rows
      let scanned=after,bytes=0
      const changes:Array<{sequence:number;kind:string;reference:unknown}>=[]
      for (const row of rows.slice(0,input.limit)) {
        if (row.visibility==='public' && (row.public_sequence===null || !Number.isSafeInteger(Number(row.public_sequence)) || Number(row.public_sequence)<1 || Number(row.public_sequence)>Number(row.sequence))) throw new Error('invalid public task change sequence')
        const item={sequence:Number(access.access==='member'?row.sequence:row.public_sequence),kind:row.kind,reference:row.reference}
        const size=Buffer.byteLength(JSON.stringify(item))
        if (size>240*1024) throw new Error('persisted task change exceeds response bound')
        if (bytes+size>240*1024 && changes.length) break
        bytes+=size; changes.push(item)
        scanned=Number(row.sequence)
      }
      const hasMore=rows.length>changes.length
      if (!hasMore) scanned=current
      return {contractVersion:1,subject,access:access.access,changes,nextCursor:encode({...base,after:String(scanned),upper:''},state.secret),hasMore,readSequence}
    }
    return bad(400,'invalid-input','unsupported read action')
  })
}

async function nodePage(tx:Tx, task:TaskRow, position:string, input:{query?:string;ownerId?:string|null;state?:string;limit:number}) {
  const flow = await version(tx,task.id,'flow',task.flow_revision) as {nodes:Array<{nodeId:string} & Record<string,unknown>>}
  type Standard = {id:string;version:string;purpose:string;guidance:string[];completion:string[]} & Record<string,unknown>
  type Template = {templateRef:NonNullable<TaskRow['template_ref']>;manifest:{nodes:Array<{id:string;standard:{id:string;version:string}}>;standards:Standard[]}}
  const terms=queryTerms(input.query)
  const page:Array<NodeRow & {description_summary:string}>=[]
  const nodes=await currentNodes(tx,task.id)
  const join = (...fields:unknown[])=>fields.filter(v=>v!=null).map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' ')
  for(const row of nodes) {
    if (row.node_id<=position || input.ownerId && row.owner_id!==input.ownerId || input.state && row.state!==input.state) continue
    const node=flow.nodes.find(item=>item.nodeId===row.node_id)
    const saved=(await runSql<{body:Template}>(tx,`SELECT body FROM ${tableName(tx,'task_kernel_versions')} WHERE task_id=$1 AND kind='template'
      AND ${nodeMapping(tx)} ORDER BY revision DESC LIMIT 1`,[task.id,JSON.stringify([{nodeId:row.node_id}])])).rows[0]?.body
    const mapping=saved?.templateRef.nodeMapping.find(m=>m.nodeId===row.node_id)
    const source=saved?.manifest.nodes.find(n=>n.id===mapping?.templateNodeId)
    const standard=saved?.manifest.standards.find(s=>s.id===source?.standard.id && s.version===source.standard.version)
    const search=join(row.title,node?.instructions,node?.inputs,node?.outputs,node?.completion,node?.confirmation,standard?.purpose,standard?.guidance,standard?.inputs,standard?.outputs,standard?.completion,standard?.confirmation).toLowerCase()
    if (!terms.every(term=>search.includes(term))) continue
    const summary=join(node?.instructions,standard?.purpose,standard?.guidance?.join(' '),standard?.completion?.join(' '),node?.completion,node?.confirmation)
    page.push({...row,description_summary:[...summary].slice(0,320).join('')})
    if(page.length>input.limit)break
  }
  return page
}
