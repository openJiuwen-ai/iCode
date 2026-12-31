// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { PluginDatabase, PluginDatabaseTransaction as Tx, PluginQueryResult } from '@icode-teams/plugin-sdk/host'
import { tableName as physicalTable, params, decodeJson } from '@icode-teams/plugin-sdk/host'

export function tableName(db:Tx,name:string) {
  const target = physicalTable(db,name)
  return db.dialect==='postgres' ? name : target
}
const documents = new Set(['active_node_owners','body','context_basis','data','declared_value','definition','delivery','document','external_source','items','labels','mission','observation','plan','receipt','reference','related_domains','repository_binding','request','resource','result','snapshot','target','template_ref'])
const flags = new Set(['recorded','summary_truncated','active','historical','inherited','is_current','required','source_history','source_sync','started'])
const dates = new Set(['adopted_at','applied_at','at','completed_at','created_at','detached_at','expires_at','published_at','removed_at','updated_at'])

export async function runSql<Row = Record<string, unknown>>(db: Tx, text: string, values: unknown[] = [], options?: {signal?: AbortSignal}): Promise<PluginQueryResult<Row>> {
  const input = db.dialect==='postgres' ? values : values.map(v=>typeof v==='boolean'?Number(v):Array.isArray(v)?JSON.stringify(v):v instanceof Date?v.toISOString():v)
  const query: PluginDatabase['query'] = db.query.bind(db)
  const result = await query<Row>(...params(db,text,input),options)
  if (db.dialect!=='postgres') for (const r of result.rows) {
    const row = r as Record<string,unknown>
    for (const [key,value] of Object.entries(row)) {
      if (value == null) continue
      if (documents.has(key)) row[key] = decodeJson(db,value)
      if (flags.has(key)) row[key] = Boolean(value)
      if (dates.has(key)) row[key] = new Date(String(value))
    }
  }
  return result
}

export async function mutationLock(db: Tx, postgres: string, values: unknown[]) {
  if (db.dialect==='postgres') await db.query(postgres,values)
  if (db.dialect==='mysql') {
    const held = await db.query(`SELECT id FROM ${tableName(db,'collaboration_mutex')} WHERE id=1 FOR UPDATE`)
    if (!held.rows.length) throw new Error('Missing collaboration mutex')
  }
}
export function rowLock(db: Tx, kind: 'UPDATE'|'SHARE', alias?: string) {
  if (db.dialect==='sqlite') return ''
  return ' FOR '+kind+(db.dialect==='postgres' && alias ? ' OF '+alias : '')
}
export function clockSql(db: Tx) {
  if (db.dialect==='postgres') return 'now()'
  if (db.dialect==='mysql') return "CONCAT(LEFT(DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')"
  return "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
}
export function jsonField(db: Tx, column: string, path: string) {
  if (db.dialect==='postgres') return column + path.split('.').map((key,i,parts)=>(i===parts.length-1 ? '->>' : '->') + `'${key}'`).join('')
  if (db.dialect==='mysql') return `JSON_UNQUOTE(JSON_EXTRACT(${column},'$.${path}'))`
  return `json_extract(${column},'$.${path}')`
}
export function arrayValues(db: Tx, parameter: string) {
  if (db.dialect==='postgres') return `SELECT unnest(${parameter}::text[])`
  if (db.dialect==='mysql') return `SELECT value FROM JSON_TABLE(${parameter},'$[*]' COLUMNS(value varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$')) AS elements`
  return `SELECT value FROM json_each(${parameter})`
}
export async function replayRow<Row>(db: Tx, text: string, values: unknown[]) {
  const result = await runSql<Record<string,unknown>>(db,text,values.slice(0,-1))
  return {rowCount:result.rowCount, rows:result.rows.map(({request,declared_value,...rest})=>({
    ...rest, same:isDeepStrictEqual(request===undefined ? declared_value : request,JSON.parse(String(values.at(-1))))
  } as Row))}
}
export function seedSequence(db: Tx, taskId: unknown) {
  return runSql(db,`INSERT INTO ${tableName(db,'task_kernel_change_heads')}(task_id,sequence,cursor_secret) VALUES($1,0,$2)`,[taskId,randomUUID()+randomUUID()])
}
export async function insertOnce<Row = Record<string,unknown>>(db: Tx, text: string, values: unknown[]) {
  try {
    return await runSql<Row>(db,text,values)
  } catch(error) {
    if (db.dialect==='mysql' && (error as {code?:string}).code==='ER_DUP_ENTRY') return {rows:[] as Row[],rowCount:0}
    throw error
  }
}
export async function returnWrite<Row>(db: Tx, text: string, values: unknown[], readBack: string) {
  const result=await runSql<Row>(db,text,values)
  if (db.dialect!=='mysql' || !result.rowCount) return result
  return runSql<Row>(db,readBack,values)
}

export function taskInVersion(db: Tx, body: string, task: string, includeReleases = true) {
  const test = (key: 'plan' | 'release') => {
    const path = (key === 'plan' ? '$' : '$.releases[*]') + '.plan.features[*].tasks[*]'
    if (db.dialect === 'postgres') return `jsonb_path_exists(${body}, '${path} ? (@.taskId == $task)', jsonb_build_object('task',${task}::text))`
    if (db.dialect === 'mysql') return `0 < (SELECT COUNT(*) FROM JSON_TABLE(${body},'${path}' COLUMNS(tid varchar(180) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.taskId')) ver WHERE ver.tid=${task})`
    return `EXISTS (SELECT 1 FROM ${key==='plan' ? "json_each("+body+",'$.plan.features')" : "json_each("+body+",'$.releases') rel, json_each(rel.value,'$.plan.features')"} feature, json_each(feature.value,'$.tasks') linked WHERE json_extract(linked.value,'$.taskId')=${task})`
  }
  return includeReleases ? '('+test('plan')+' OR '+test('release')+')' : test('plan')
}
export function nodeMapping(db: Tx) {
  if (db.dialect === 'postgres') return "body->'templateRef'->'nodeMapping' @> $2::jsonb"
  if (db.dialect === 'mysql') return "JSON_CONTAINS(body,$2,'$.templateRef.nodeMapping')"
  return "EXISTS (SELECT 1 FROM json_each(body,'$.templateRef.nodeMapping') mapping WHERE json_extract(mapping.value,'$.nodeId')=json_extract($2,'$[0].nodeId'))"
}
export function overlap(db: Tx, column: string, parameter: string, all=false) {
  if (db.dialect==='postgres') return `${column} ${column==='t.labels' ? (all?'@>':'&&') : '?|'} ${parameter}::text[]`
  if (db.dialect==='mysql') return `${all?'JSON_CONTAINS':'JSON_OVERLAPS'}(${column},${parameter})`
  if (all) return `NOT EXISTS (SELECT 1 FROM json_each(${parameter}) term WHERE term.value NOT IN (SELECT value FROM json_each(${column})))`
  return `EXISTS (SELECT 1 FROM json_each(${parameter}) term JOIN json_each(${column}) entry ON entry.value=term.value)`
}
export function historyTime(value: unknown) {
  return value === undefined ? null : new Date(String(value)).toISOString()
}
export function facetFilter(db: Tx, key: number, value: number) {
  if (db.dialect==='mysql') return `0 < (SELECT COUNT(*) FROM JSON_TABLE(t.external_source,'$.facets[*]' COLUMNS(fkey varchar(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.key', scalar_value varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.value' NULL ON ERROR, NESTED PATH '$.value[*]' COLUMNS(fvalue varchar(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$'))) f WHERE f.fkey=$${key} AND lower(coalesce(f.fvalue,f.scalar_value))=lower($${value}))`
  if (db.dialect==='sqlite') return `EXISTS (SELECT 1 FROM json_each(t.external_source,'$.facets') f, json_each(f.value,'$.value') fv WHERE json_extract(f.value,'$.key')=$${key} AND lower(fv.value)=lower($${value}))`
  return `EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(t.external_source->'facets','[]'::jsonb)) AS f WHERE f->>'key'=$${key} AND ((jsonb_typeof(f->'value')='string' AND lower(f->>'value')=lower($${value})) OR (jsonb_typeof(f->'value')='array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(f->'value') AS fv WHERE lower(fv)=lower($${value})))))`
}
export function trialMaterial(db: Tx, name: 'files'|'materialFiles') {
  if (db.dialect==='mysql') return `0 < (SELECT COUNT(*) FROM JSON_TABLE(v.body,'$.trialBasis.${name}[*]' COLUMNS(project varchar(180) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.reference.scope.projectId',task varchar(180) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.reference.scope.taskId',material varchar(180) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.reference.materialId',version int PATH '$.reference.version')) elem WHERE elem.project=$1 AND elem.task=$2 AND elem.material=$3 AND elem.version=$4)`
  const source = db.dialect==='postgres' ? `jsonb_array_elements(COALESCE(v.body->'trialBasis'->'${name}','[]')) elem` : `json_each(v.body,'$.trialBasis.${name}') elem`
  const field = (path:string)=>jsonField(db,db.dialect==='postgres'?'elem':'elem.value','reference.'+path)
  return `EXISTS (SELECT 1 FROM ${source} WHERE ${field('scope.projectId')}=$1 AND ${field('scope.taskId')}=$2 AND ${field('materialId')}=$3 AND CAST(${field('version')} AS ${db.dialect==='postgres'?'text':'TEXT'})=$4)`
}
