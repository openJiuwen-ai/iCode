// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { tableName } from '@icode-teams/plugin-sdk/host'
import { PROJECT_SESSION_OWNER } from '@icode-teams/internal-session-ui/session-sharing'
import { latestGrantedSnapshotJoin } from './store.js'

interface ProjectScope {
  projectId: string
  scope: string
  meaningfulOnly: boolean
}

interface Page extends ProjectScope {
  domainKeys: string[]
  adapterId?: string
  authorId?: string
  sourceKind?: 'shared-snapshot' | 'domain-indexed'
  taskLinkState?: 'linked' | 'unlinked'
  taskId?: string
  nodeId?: string
  since?: number
  until?: number
  query?: string
  sortBy: 'turnCount' | 'syncedAt' | 'activity'
  limit: number
  offset: number
  includeTotal: boolean
}

function projectSelection(tx: PluginDatabaseTransaction, input: ProjectScope) {
  const pg = tx.dialect === 'postgres', mysql = tx.dialect === 'mysql'
  const t = (name: string) => tableName(tx, name)
  const values: unknown[] = [PROJECT_SESSION_OWNER, input.scope]
  const bind = (value: unknown) => '$' + values.push(value)
  const field = (column: string, path: string) => pg
    ? `${column} #>> '{${path.replaceAll('.', ',')}}'`
    : `${column}->>'$.${path}'`
  const identity = (key: string) => field('s.identity', key)
  const nativeId = identity('nativeSessionId')
  const rawAdapter = `LOWER(TRIM(COALESCE(CASE WHEN s.updated_at IS NOT NULL THEN s.adapter_id ELSE NULL END, ${identity('adapterId')}, CASE WHEN s.updated_at IS NOT NULL THEN s.tool ELSE NULL END, '')))`
  const adapter = `COALESCE(NULLIF(CASE WHEN substr(${rawAdapter},1,14)='agent-adapter-'
    THEN substr(${rawAdapter},15) ELSE ${rawAdapter} END,''),'unknown')`
  const millis = (expr: string) => pg ? `FLOOR(EXTRACT(EPOCH FROM ${expr})*1000)` : expr
  const updated = 'COALESCE(s.updated_at,v.created_at,b.claimed_at,s.source_created_at)'
  const greatest = tx.dialect === 'sqlite' ? 'MAX' : 'GREATEST'
  const recent = `${greatest}(COALESCE(${millis('v.created_at')},0),${millis(updated)})`
  const activity = `${greatest}(${recent},COALESCE(${millis('b.claimed_at')},0))`
  const synced = millis('COALESCE(v.created_at,s.updated_at,b.claimed_at,s.source_created_at)')
  const turns = field('v.snapshot', 'descriptor.native.turnCounter')
  const indexedTurns = 'CASE WHEN s.updated_at IS NOT NULL THEN s.turn_count ELSE NULL END'
  const turnCount = `COALESCE(${indexedTurns},${pg ? `(${turns})::numeric` : `CAST(${turns} AS SIGNED)`},0)`

  const from = `FROM ${t('sm_bindings')} b
    JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id
    ${latestGrantedSnapshotJoin(tx)}`
  const where = ['b.owner_peer=$1', pg ? 'b.scope=$2::jsonb' : 'b.scope=$2', 'b.revoked_at IS NULL']
  if (mysql) where.push('b.scope_digest=UNHEX(SHA2($2,256))')
  const refs = () => `FROM ${t('sm_references')} r
    WHERE r.project_id=${bind(input.projectId)} AND r.session_id=b.binding_id AND r.removed_at IS NULL`
  const linked = () => `EXISTS (SELECT 1 ${refs()})`
  const meaningful = (hasLink: string) => `(s.meaningful OR v.snapshot_id IS NOT NULL OR ${hasLink})`

  function search(text: string) {
    const join = (expr: string, order: string) => mysql
      ? `GROUP_CONCAT(${expr} ORDER BY ${order} SEPARATOR ' ')`
      : `string_agg(${expr},' ' ORDER BY ${order})`
    const files = pg ? `SELECT ${join('f.item', 'f.ord')} FROM jsonb_array_elements_text(s.touched_files) WITH ORDINALITY f(item,ord)`
      : mysql ? `SELECT ${join('f.item', 'f.ord')} FROM JSON_TABLE(s.touched_files,'$[*]' COLUMNS(ord FOR ORDINALITY,item TEXT PATH '$')) f`
      : `SELECT ${join('f.value', 'f.key')} FROM json_each(s.touched_files) f`
    const ref = "concat_ws(' ',COALESCE(r.task_id,''),COALESCE(r.display_key,''),COALESCE(r.task_title,''),COALESCE(r.node_title,''),r.label)"
    const hay = `LOWER(concat_ws(' ',COALESCE(NULLIF(s.title,''),NULLIF(s.source_title,''),${nativeId}),
      COALESCE(s.latest_preview,''),COALESCE(s.cwd,${field('v.snapshot', 'descriptor.source.cwd')},''),
      b.binding_id,${nativeId},(${files}),(SELECT ${join(ref, 'r.created_at,r.reference_id')} ${refs()})))`
    const pairs = new Map<string, string>()
    for (const ch of text) {
      const upper = ch.toUpperCase()
      if (ch > '\x7f' && upper !== ch && upper.toLowerCase() === ch) pairs.set(ch, upper)
    }
    if (pairs.size && tx.dialect === 'sqlite') {
      const literal = [...text].map(ch => {
        if (ch === '*' || ch === '?' || ch === '[') return `[${ch}]`
        return pairs.has(ch) ? `[${ch}${pairs.get(ch)}]` : ch
      }).join('')
      return `${hay} GLOB ${bind('*' + literal + '*')}`
    }
    const folded = pg && pairs.size
      ? `translate(${hay},${bind([...pairs.values()].join(''))},${bind([...pairs.keys()].join(''))})`
      : hay
    return pg ? `strpos(${folded},${bind(text)})>0` : `instr(${folded},${bind(text)})>0`
  }

  function page(filters: Page) {
    const requireLink = filters.taskId || filters.nodeId || filters.taskLinkState === 'linked'
    if (input.meaningfulOnly && !requireLink) where.push(meaningful(filters.taskLinkState === 'unlinked' ? 'FALSE' : linked()))
    if (filters.authorId) where.push(`b.owner_id=${bind(filters.authorId)}`)
    if (filters.adapterId) where.push(`${adapter}=${bind(filters.adapterId)}`)
    if (filters.sourceKind) where.push(filters.sourceKind === 'shared-snapshot' ? 'v.snapshot_id IS NOT NULL' : 'v.snapshot_id IS NULL')
    if (filters.taskLinkState === 'unlinked') where.push(`NOT ${linked()}`)
    if (requireLink) {
      const task = filters.taskId ? ` AND r.task_id=${bind(filters.taskId)}` : ''
      const node = filters.nodeId ? ` AND r.node_id=${bind(filters.nodeId)}` : ''
      where.push(`EXISTS (SELECT 1 ${refs()}${task}${node})`)
    }
    if (filters.domainKeys.length) {
      const keys = bind(pg ? filters.domainKeys : JSON.stringify(filters.domainKeys))
      where.push(pg ? `(b.domain_key=ANY(${keys}::text[]) OR b.related_domain_keys ?| ${keys}::text[])`
        : mysql ? `(JSON_CONTAINS(${keys},JSON_QUOTE(b.domain_key)) OR JSON_OVERLAPS(b.related_domain_keys,${keys}))`
        : `(b.domain_key IN (SELECT value FROM json_each(${keys})) OR EXISTS (
          SELECT 1 FROM json_each(b.related_domain_keys) WHERE value IN (SELECT value FROM json_each(${keys}))))`)
    }
    if (Number.isFinite(filters.since)) where.push(`${activity}>=${bind(filters.since)}`)
    if (Number.isFinite(filters.until)) where.push(`${activity}<=${bind(filters.until)}`)
    if (filters.query) where.push(search(filters.query))

    const sort = filters.sortBy === 'turnCount' ? turnCount : filters.sortBy === 'syncedAt' ? synced : activity
    const order = 'ORDER BY sort_key DESC,binding_id DESC'
    const lookahead = filters.includeTotal ? '' : `${order} LIMIT ${bind(filters.limit + 1)} OFFSET ${bind(filters.offset)}`
    const hint = mysql && filters.query ? '/*+ SET_VAR(group_concat_max_len=67108864) */' : ''
    const sql = `WITH candidates AS (
      SELECT b.binding_id AS binding_id,v.snapshot_id,${sort} AS sort_key ${from}
      WHERE ${where.join(' AND ')} ${lookahead}
    ), page_keys AS (
      SELECT candidates.*,COUNT(*) OVER () AS result_count FROM candidates
      ${order} LIMIT ${bind(filters.limit)}
    )
    SELECT ${hint} b.*,s.identity,s.source_title,s.source_created_at,
      s.indexed_revision,s.adapter_id,s.tool,s.title,s.cwd,s.repo_identity,
      s.touched_files,s.turn_count,s.latest_preview,s.meaningful,s.updated_at,
      s.text_version,s.text_revision,s.synced_ms,
      v.snapshot,v.created_at AS synced_at,k.result_count
    FROM page_keys k
    JOIN ${t('sm_bindings')} b ON b.binding_id=k.binding_id
    JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id
    ${latestGrantedSnapshotJoin(tx, 'k.snapshot_id')}
    ORDER BY k.sort_key DESC,k.binding_id DESC`
    return { sql, values }
  }

  function aggregate(subject: string, weekCutoff?: number) {
    const stats = weekCutoff !== undefined
    const visibleFields = stats ? `${recent} AS recent_ms` : `${adapter} AS adapter, b.owner_id, v.snapshot_id, ${linked()} AS has_link`
    if (input.meaningfulOnly) where.push(meaningful(linked()))
    const related = pg ? 'jsonb_array_elements_text(a.related_domain_keys) d(value)'
      : mysql ? "JSON_TABLE(CAST(a.related_domain_keys AS JSON),'$[*]' COLUMNS(value VARCHAR(256) COLLATE utf8mb4_0900_bin PATH '$')) d"
      : 'json_each(a.related_domain_keys) d'
    const timestamp = stats ? ',a.recent_ms' : ''
    const groups = `WITH visible AS (
      SELECT b.binding_id,b.domain_key,b.related_domain_keys,${visibleFields}
      ${from} WHERE ${where.join(' AND ')}
    ), domains AS (
      SELECT a.binding_id,a.domain_key${timestamp} FROM visible a WHERE a.domain_key<>''
      UNION
      SELECT a.binding_id,d.value${timestamp} FROM visible a CROSS JOIN ${related}
    )`
    const sql = stats
      ? `${groups} SELECT domain_key,COUNT(*) AS total,
          COUNT(CASE WHEN recent_ms>=${bind(weekCutoff)} THEN 1 END) AS recent_count FROM domains GROUP BY domain_key`
      : `${groups} SELECT 'summary' AS kind,'' AS bucket,COUNT(*) AS total,
          COUNT(CASE WHEN has_link THEN 1 END) AS linked_count,COUNT(snapshot_id) AS shared_count,
          COUNT(CASE WHEN owner_id=${bind(subject)} THEN 1 END) AS mine_count FROM visible
        UNION ALL SELECT 'adapter',adapter,COUNT(*),0,0,0 FROM visible GROUP BY adapter
        UNION ALL SELECT 'domain',domain_key,COUNT(*),0,0,0 FROM domains GROUP BY domain_key`
    return { sql, values }
  }
  return { page, aggregate }
}

export function projectPage(tx: PluginDatabaseTransaction, input: Page) {
  return projectSelection(tx, input).page(input)
}

export function projectAggregates(tx: PluginDatabaseTransaction, input: ProjectScope, subject: string, weekCutoff?: number) {
  return projectSelection(tx, input).aggregate(subject, weekCutoff)
}
