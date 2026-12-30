// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowQuery, tableName } from './database.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { TemplateDirectoryQuery } from '../../contracts/shared-templates.js'
import type { PublishedTemplate } from '../contract.js'

export async function templateDirectory(database: PluginDatabase, input: TemplateDirectoryQuery, builtins: PublishedTemplate[], scope?: { teamId: string; projectId?: string }): Promise<unknown> {
  const offset = input.offset ?? 0, limit = input.limit ?? 20, versions = input.versions ?? 'current'
  const summaries = builtins.map(record => ({ template: record.template, revision: record.revision, seriesRevision: Math.max(...builtins.filter(item => item.template.id === record.template.id).map(item => item.revision)), ownerId: 'builtin', title: record.manifest.title, taskTypes: record.manifest.taskTypes, manifestSha256: record.manifest.manifestSha256, sourceSha256: record.manifest.source.sha256, builtin: true, purposeSearch: record.manifest.standards.map(standard => standard.purpose).join(' '), ...(scope ? { teamId: scope.teamId, ...(scope.projectId ? { projectId: scope.projectId } : {}) } : {}) }))
  const table = scope ? scope.projectId ? 'project_template_versions' : 'template_versions' : 'shared_workflow_versions'
  const heads = scope ? scope.projectId ? 'project_templates' : 'templates' : 'shared_workflow_templates'
  const column = scope?.projectId ? 'project_id' : 'team_id'
  if (database.dialect !== 'postgres') {
    return database.transaction(async tx => {
      const source = tableName(tx,table), series = tableName(tx,heads)
      const revision = tx.dialect === 'mysql' ? "CAST(v.record->>'$.revision' AS UNSIGNED)" : "json_extract(v.record,'$.revision')"
      const id = tx.dialect === 'mysql' ? "v.record->>'$.template.id'" : "json_extract(v.record,'$.template.id')"
      const scopeJoin = scope ? `AND t.${column}=v.${column}` : ''
      const scopeFilter = scope ? `t.${column}=$1 AND` : ''
      const args = scope ? [scope.projectId ?? scope.teamId] : []
      const broken = await workflowQuery(tx,`SELECT t.id FROM ${series} t LEFT JOIN ${source} v
        ON v.id=t.id ${scopeJoin} AND ${revision}=t.revision
        WHERE ${scopeFilter} (v.id IS NULL OR ${id} IS NULL OR ${id}<>t.id) LIMIT 1`,args)
      if (broken.rows.length) throw new Error('invalid template directory head')
      const needle = input.query?.toLowerCase()
      const visible = (entry: typeof summaries[number]) =>
        (versions==='all' || entry.revision===entry.seriesRevision) &&
        (!input.taskType || entry.taskTypes.includes(input.taskType)) &&
        (!needle || entry.title.toLowerCase().includes(needle) || entry.purposeSearch.toLowerCase().includes(needle))
      const entries = summaries.filter(visible)
      for (let skip=0;skip<Number.MAX_SAFE_INTEGER;skip+=16) {
        const { rows } = await workflowQuery<{record:PublishedTemplate & {ownerId:string};series_revision:number}>(tx,
          `SELECT v.record,t.revision AS series_revision FROM ${source} v JOIN ${series} t ON t.id=v.id ${scopeJoin}
           WHERE ${scopeFilter} 1=1 ORDER BY v.id, ${revision} DESC LIMIT 16 OFFSET ${skip}`,args)
        for (const {record,series_revision} of rows) {
          const {template,revision,manifest}=record
          const entry = {template,revision,seriesRevision:series_revision,ownerId:scope ? record.publishedBy : record.ownerId,
            title:manifest.title,taskTypes:manifest.taskTypes,manifestSha256:manifest.manifestSha256,sourceSha256:manifest.source.sha256,
            purposeSearch:manifest.standards.map(standard=>standard.purpose).join(' '),builtin:false,
            ...(scope ? {teamId:scope.teamId,...(scope.projectId ? {projectId:scope.projectId} : {})} : {})}
          if (visible(entry)) entries.push(entry)
        }
        if (rows.length<16 || entries.length>offset+limit+summaries.length) break
      }
      entries.sort((a,b)=>Buffer.compare(Buffer.from(a.template.id),Buffer.from(b.template.id)) || b.revision-a.revision)
      const hasMore=entries.length>offset+limit
      const templates = entries.slice(offset,offset+limit).map(({purposeSearch:_purpose,builtin,...value}) =>
        ({...value,...(builtin ? {builtin:true}:{}),isCurrent:value.revision===value.seriesRevision}))
      return {contractVersion:1,templates,offset,limit,versions,hasMore,...(hasMore ? {nextOffset:offset+limit}:{})}
    }, {readOnlySnapshot:true})
  }
  const broken = await database.query(`SELECT t.id FROM ${heads} t LEFT JOIN ${table} v ON v.id=t.id ${scope ? `AND v.${column}=t.${column}` : ''} AND (v.record->>'revision')::int=t.revision WHERE ${scope ? `t.${column}=$1::text AND` : ''} (v.id IS NULL OR v.record->'template'->>'id' IS DISTINCT FROM t.id) LIMIT 1`, scope ? [scope.projectId ?? scope.teamId] : [])
  if (broken.rows.length) throw new Error('invalid template directory head')
  const rows = (await database.query<{ value: Record<string, unknown> }>(`WITH directory AS (
    SELECT jsonb_build_object('template',v.record->'template','revision',v.record->'revision','seriesRevision',t.revision,
      'title',v.record->'manifest'->'title','taskTypes',v.record->'manifest'->'taskTypes',
      'manifestSha256',v.record->'manifest'->'manifestSha256','sourceSha256',v.record->'manifest'->'source'->'sha256',
      'ownerId',${scope ? "v.record->'publishedBy'" : "v.record->'ownerId'"}) ${scope ? `|| jsonb_build_object('teamId',$2::text) ${scope.projectId ? "|| jsonb_build_object('projectId',$3::text)" : ''}` : ''} AS value,
      (SELECT string_agg(s->>'purpose',' ') FROM jsonb_array_elements(v.record->'manifest'->'standards') s) AS purpose
    FROM ${table} v JOIN ${heads} t ON t.id=v.id ${scope ? `AND t.${column}=v.${column}` : ''}
    WHERE ${scope ? `v.${column}=COALESCE($3::text,$2::text)` : '($2::text IS NULL AND $3::text IS NULL)'}
    UNION ALL SELECT value-'purposeSearch',value->>'purposeSearch' AS purpose FROM jsonb_array_elements($1::jsonb)
  ) SELECT value || jsonb_build_object('isCurrent',(value->>'revision')::int=(value->>'seriesRevision')::int) AS value
    FROM directory WHERE ($4::text IS NULL OR strpos(lower(value->>'title'),lower($4))>0 OR strpos(lower(purpose),lower($4))>0)
    AND ($5::text='all' OR (value->>'revision')::int=(value->>'seriesRevision')::int)
    AND ($6::text IS NULL OR (value->'taskTypes') ? $6)
    ORDER BY value->'template'->>'id' COLLATE "C",(value->>'revision')::int DESC LIMIT $7 OFFSET $8`,
  [JSON.stringify(summaries), scope?.teamId ?? null, scope?.projectId ?? null, input.query ?? null, versions, input.taskType ?? null, limit + 1, offset])).rows
  const hasMore = rows.length > limit
  return { contractVersion: 1, templates: rows.slice(0, limit).map(row => row.value), offset, limit, versions, hasMore, ...(hasMore ? { nextOffset: offset + limit } : {}) }
}
