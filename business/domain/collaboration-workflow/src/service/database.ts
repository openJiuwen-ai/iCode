// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseTransaction as Tx } from '@icode-teams/plugin-sdk/host'
import { decodeJson, params, tableName } from '@icode-teams/plugin-sdk/host'

export { tableName }

export async function workflowQuery<T = Record<string, unknown>>(tx: Tx, text: string, values: unknown[] = []) {
  const result = await tx.query<T>(...params(tx,text,values.map(value =>
    typeof value === 'boolean' && tx.dialect !== 'postgres' ? Number(value) : value)))
  if (tx.dialect !== 'postgres') {
    for (const item of result.rows) {
      const row = item as Record<string, unknown>
      for (const key of ['record','manifest','content','request','receipt']) {
        if (key in row) row[key] = decodeJson(tx,row[key])
      }
      if ('is_default' in row) row.is_default = Boolean(row.is_default)
      if ('draft_revision' in row) row.draft_revision = Number(row.draft_revision)
    }
  }
  return result
}

export async function workflowLock(tx: Tx, key: string) {
  if (tx.dialect === 'postgres') await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key])
  if (tx.dialect === 'mysql') {
    const { rows } = await tx.query(`SELECT id FROM ${tableName(tx,'workflow_mutex')} WHERE id=1 FOR UPDATE`)
    if (!rows.length) throw new Error('Missing workflow mutex')
  }
}

export function authoringList(tx: Tx, shared: boolean) {
  const field = (path: string) => {
    if (tx.dialect === 'postgres') return `record #>> '{${path.replaceAll('.',',')}}'`
    if (tx.dialect === 'mysql') return `record->>'$.${path}'`
    return `json_extract(record,'$.${path}')`
  }
  return `SELECT request_id,${field('createdAt')} AS created_at,${field('instruction')} AS instruction,
      COALESCE((${field('draft.revision')})${tx.dialect==='postgres' ? '::integer' : ''},0) AS draft_revision
    FROM ${tableName(tx,'authoring_requests')}
    WHERE project_id=$1 AND created_by=$2 AND template_id=$3 AND ${field('basis.kind')} ${shared ? "='shared'" : 'IS NULL'}
    ORDER BY ${field('createdAt')} DESC LIMIT 50`
}

export function workflowSchema(tx: Tx, existing: string[]) {
  if (tx.dialect === 'postgres') return existing
  const mysql = tx.dialect === 'mysql'
  const table = (name: string) => tableName(tx,name)
  const id = mysql ? 'varchar(191)' : 'text'
  const json = mysql ? 'json' : 'text'
  const options = mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''
  const definitions = (scope: string, key: string) => [
    `CREATE TABLE IF NOT EXISTS ${table(scope+'templates')} (${key} ${id} NOT NULL, id ${id} NOT NULL, revision integer NOT NULL DEFAULT 0, PRIMARY KEY(${key},id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table(scope+'template_versions')} (${key} ${id} NOT NULL, id ${id} NOT NULL, version ${id} NOT NULL, record ${json} NOT NULL, PRIMARY KEY(${key},id,version), FOREIGN KEY(${key},id) REFERENCES ${table(scope+'templates')}(${key},id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table(scope+'standard_versions')} (${key} ${id} NOT NULL, id ${id} NOT NULL, version ${id} NOT NULL, content ${json} NOT NULL, PRIMARY KEY(${key},id,version))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table(scope+'operations')} (${key} ${id} NOT NULL, operation_id ${id} NOT NULL, digest ${id} NOT NULL, record ${json} NOT NULL, PRIMARY KEY(${key},operation_id))${options}`,
  ]
  return [
    ...definitions('', 'team_id'), ...definitions('project_', 'project_id'),
    ...(mysql ? [
      `CREATE TABLE IF NOT EXISTS ${table('workflow_mutex')} (id int PRIMARY KEY) ENGINE=InnoDB`,
      `INSERT INTO ${table('workflow_mutex')}(id) VALUES(1) ON DUPLICATE KEY UPDATE id=1`,
    ] : []),
    `CREATE TABLE IF NOT EXISTS ${table('project_template_proposals')} (project_id ${id} NOT NULL, proposal_id ${id} NOT NULL, template_id ${id} NOT NULL, created_by ${id} NOT NULL, digest ${id} NOT NULL, record ${json} NOT NULL, PRIMARY KEY(project_id,proposal_id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('shared_workflow_templates')} (id ${id} PRIMARY KEY, owner_id ${id} NOT NULL, revision integer NOT NULL CHECK(revision > 0))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('shared_workflow_versions')} (id ${id} NOT NULL, version ${id} NOT NULL, record ${json} NOT NULL, PRIMARY KEY(id,version), FOREIGN KEY(id) REFERENCES ${table('shared_workflow_templates')}(id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('shared_workflow_standards')} (id ${id} NOT NULL, version ${id} NOT NULL, content ${json} NOT NULL, PRIMARY KEY(id,version))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('shared_workflow_operations')} (actor_id ${id} NOT NULL, operation_id ${id} NOT NULL, request ${json} NOT NULL, receipt ${json} NOT NULL, PRIMARY KEY(actor_id,operation_id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('trial_snapshots')} (
  project_id ${id} NOT NULL, snapshot_id ${id} NOT NULL, operation_id ${id} NOT NULL,
  digest ${id} NOT NULL, record ${json} NOT NULL, PRIMARY KEY(project_id,snapshot_id), UNIQUE(project_id,operation_id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('authoring_requests')} (project_id ${id} NOT NULL, request_id ${id} NOT NULL, created_by ${id} NOT NULL, template_id ${id} NOT NULL, digest ${id} NOT NULL, record ${json} NOT NULL, PRIMARY KEY(project_id,request_id)

      ${mysql ? ', INDEX authoring_owner_index(project_id,created_by,template_id)' : ''})${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('project_template_seeds')} (project_id ${id} PRIMARY KEY, seeded_at varchar(32) NOT NULL)${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('project_template_items')} (project_id ${id} NOT NULL, id ${id} NOT NULL, title text NOT NULL, category text, is_default boolean NOT NULL DEFAULT false, latest_revision integer NOT NULL DEFAULT 1, deleted_at varchar(32), updated_by ${id} NOT NULL, updated_at varchar(32) NOT NULL, PRIMARY KEY(project_id, id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('project_template_ops')} (project_id ${id} NOT NULL, actor_id ${id} NOT NULL, operation_id ${id} NOT NULL, digest ${id} NOT NULL, receipt ${json} NOT NULL, PRIMARY KEY(project_id, actor_id, operation_id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('authoring_drafts')} (project_id ${id} NOT NULL, request_id ${id} NOT NULL, revision integer NOT NULL, operation_id ${id} NOT NULL, digest ${id} NOT NULL, record ${json} NOT NULL, PRIMARY KEY(project_id,request_id,revision), UNIQUE(project_id,request_id,operation_id), FOREIGN KEY(project_id,request_id) REFERENCES ${table('authoring_requests')}(project_id,request_id))${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('project_template_revisions')} (project_id ${id} NOT NULL, id ${id} NOT NULL, revision integer NOT NULL, source ${mysql ? 'longtext' : 'text'} NOT NULL, manifest ${json} NOT NULL, digest ${id} NOT NULL, published_by ${id} NOT NULL, published_at varchar(32) NOT NULL, PRIMARY KEY(project_id, id, revision), FOREIGN KEY(project_id, id) REFERENCES ${table('project_template_items')}(project_id, id))${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('authoring_owner_index')} ON ${table('authoring_requests')}(project_id,created_by,template_id)`]),
  ]
}
