// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { decodeJson, params, tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabaseTransaction as Tx, PluginQueryResult } from '@icode-teams/plugin-sdk/host'

const jsonColumns = new Set(['document', 'request', 'result', 'capabilities', 'role_ids'])
const booleanColumns = new Set(['has_role_manage', 'has_space_grant', 'equal', 'starred'])

async function query<Row>(db: Tx, sql: string, values: unknown[]): Promise<PluginQueryResult<Row>> {
  if (db.dialect === 'postgres') return db.query<Row>(sql, values)
  const args = values.map(value => Array.isArray(value) ? JSON.stringify(value) : value)
  const result = await db.query<Record<string, unknown>>(...params(db, sql, args))
  for (const row of result.rows) {
    for (const key of Object.keys(row)) {
      if (jsonColumns.has(key)) row[key] = decodeJson(db, row[key])
      if (booleanColumns.has(key)) row[key] = Boolean(row[key])
    }
  }
  return result as PluginQueryResult<Row>
}

export function projectStore(db: Tx) {
  const pg = db.dialect === 'postgres', mysql = db.dialect === 'mysql'
  const t = (name: string) => tableName(db, name)
  const now = mysql ? "CONCAT(LEFT(DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')" : "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
  const forUpdate = mysql ? ' FOR UPDATE' : ''
  const contains = (list: string, item: string) => mysql
    ? 'JSON_CONTAINS(' + list + ', JSON_QUOTE(' + item + '))'
    : 'EXISTS (SELECT 1 FROM json_each(' + list + ') entries WHERE entries.value=' + item + ')'
  const repositories = mysql
    ? "JSON_TABLE(COALESCE(JSON_EXTRACT(document,'$.repositories'),JSON_ARRAY(JSON_EXTRACT(document,'$.repository'))), '$[*]' COLUMNS(repo_id TEXT PATH '$.identity'))"
    : "json_each(COALESCE(json_extract(document,'$.repositories'),json_array(json_extract(document,'$.repository'))))"
  const incoming = (column: string) => mysql ? 'VALUES(' + column + ')' : 'EXCLUDED.' + column
  const nonPgGrantMatch = (teamsParam: string, userParam: string) =>
    `EXISTS (SELECT 1 FROM ${t('space_grants')} g WHERE g.project_id = ${t('projects')}.id AND ((g.grantee_kind = 'user' AND g.grantee_id = ${userParam}) OR (g.grantee_kind = 'team' AND ${contains(teamsParam, 'g.grantee_id')})))`
  const nonPgGrantManage = (teamsParam: string, userParam: string) =>
    `EXISTS (SELECT 1 FROM ${t('space_grants')} g JOIN ${t('project_roles')} r ON r.project_id = g.project_id AND ${contains('g.role_ids', 'r.role_id')} WHERE g.project_id = ${t('projects')}.id AND ((g.grantee_kind = 'user' AND g.grantee_id = ${userParam}) OR (g.grantee_kind = 'team' AND ${contains(teamsParam, 'g.grantee_id')})) AND ${contains('r.capabilities', "'project.manage'")})`

  return {
    getProject<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT id, team_id, owner_team_id, document FROM ${t('projects')} WHERE id=$1`, values)
    },
    insertOperations<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `INSERT INTO project_management.operations(subject, operation_id, request, result) VALUES ($1,$2,$3::jsonb,$4::jsonb)`
        : `INSERT INTO ${t('operations')}(subject, operation_id, request, result) VALUES ($1,$2,$3,$4)`, values)
    },
    insertProjects<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `INSERT INTO project_management.projects(id, team_id, owner_team_id, document) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT(id) DO UPDATE SET owner_team_id = EXCLUDED.owner_team_id, document = EXCLUDED.document`
        : `INSERT INTO ${t('projects')}(id, team_id, owner_team_id, document) VALUES ($1,$2,$3,$4) ${mysql ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT (id) DO UPDATE SET'} owner_team_id = ${incoming('owner_team_id')}, document = ${incoming('document')}`, values)
    },
    lockProject<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `SELECT id, team_id, owner_team_id, document FROM project_management.projects WHERE id = $1 FOR UPDATE`
        : `SELECT id, team_id, owner_team_id, document FROM ${t('projects')} WHERE id = $1${forUpdate}`, values)
    },
    getOperation<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `SELECT request, result, request=$3::jsonb AS equal FROM project_management.operations WHERE subject = $1 AND operation_id = $2`
        : `SELECT request, result, false AS equal FROM ${t('operations')} WHERE subject = $1 AND operation_id = $2`, values)
    },
    searchVisibleProjects<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `SELECT id, team_id, owner_team_id, document, EXISTS (SELECT 1 FROM project_management.space_grants g WHERE g.project_id = project_management.projects.id AND ((g.grantee_kind = 'user' AND g.grantee_id = $6) OR (g.grantee_kind = 'team' AND g.grantee_id = ANY($1::text[])))) AS has_space_grant, (EXISTS (SELECT 1 FROM project_management.project_role_assignments a JOIN project_management.project_roles r ON r.project_id = a.project_id AND r.role_id = a.role_id WHERE a.project_id = project_management.projects.id AND a.user_id = $6 AND r.capabilities ? 'project.manage') OR EXISTS (SELECT 1 FROM project_management.space_grants g JOIN project_management.project_roles r ON r.project_id = g.project_id AND g.role_ids ? r.role_id WHERE g.project_id = project_management.projects.id AND ((g.grantee_kind = 'user' AND g.grantee_id = $6) OR (g.grantee_kind = 'team' AND g.grantee_id = ANY($1::text[]))) AND r.capabilities ? 'project.manage')) AS has_role_manage, EXISTS (SELECT 1 FROM project_management.project_stars s WHERE s.user_id = $6 AND s.project_id = project_management.projects.id) AS starred FROM project_management.projects WHERE (COALESCE(owner_team_id, team_id) = ANY($1::text[]) OR EXISTS (SELECT 1 FROM project_management.space_grants g WHERE g.project_id = project_management.projects.id AND ((g.grantee_kind = 'user' AND g.grantee_id = $6) OR (g.grantee_kind = 'team' AND g.grantee_id = ANY($1::text[])))) OR document->>'visibility' = 'public') AND ($2::text IS NULL OR COALESCE(owner_team_id, team_id) = $2 OR EXISTS (SELECT 1 FROM project_management.space_grants g WHERE g.project_id = project_management.projects.id AND g.grantee_kind = 'team' AND g.grantee_id = $2)) AND id>$3 AND ($4::text IS NULL OR position(lower($4) in lower(document->>'name'))>0 OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN document ? 'repositories' THEN document->'repositories' WHEN document ? 'repository' THEN jsonb_build_array(document->'repository') ELSE '[]'::jsonb END) AS repo WHERE position(lower($4) in lower(repo->>'identity'))>0)) ORDER BY id LIMIT $5`
        : `SELECT id, team_id, owner_team_id, document, ${nonPgGrantMatch('$1', '$6')} AS has_space_grant, (EXISTS (SELECT 1 FROM ${t('project_role_assignments')} a JOIN ${t('project_roles')} r ON r.project_id = a.project_id AND r.role_id = a.role_id WHERE a.project_id = ${t('projects')}.id AND a.user_id = $6 AND ${contains('r.capabilities', "'project.manage'")}) OR ${nonPgGrantManage('$1', '$6')}) AS has_role_manage, EXISTS (SELECT 1 FROM ${t('project_stars')} s WHERE s.user_id = $6 AND s.project_id = ${t('projects')}.id) AS starred FROM ${t('projects')} WHERE (${contains('$1', 'COALESCE(owner_team_id, team_id)')} OR ${nonPgGrantMatch('$1', '$6')} OR ${mysql ? "JSON_UNQUOTE(JSON_EXTRACT(document,'$.visibility'))" : "json_extract(document,'$.visibility')"} = 'public') AND ($2 IS NULL OR COALESCE(owner_team_id, team_id) = $2 OR EXISTS (SELECT 1 FROM ${t('space_grants')} g WHERE g.project_id = ${t('projects')}.id AND g.grantee_kind = 'team' AND g.grantee_id = $2)) AND id>$3 AND ($4 IS NULL OR instr(lower(${mysql ? "JSON_UNQUOTE(JSON_EXTRACT(document,'$.name'))" : "json_extract(document,'$.name')"}),lower($4)) >0 OR EXISTS (SELECT 1 FROM ${repositories} AS repo WHERE instr(lower(${mysql ? 'repo.repo_id' : "json_extract(repo.value, '$.identity')"}),lower($4)) >0)) ORDER BY id LIMIT $5`, values)
    },
    listVisibleProjects<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `SELECT id, team_id, owner_team_id, document, EXISTS (SELECT 1 FROM project_management.space_grants g WHERE g.project_id = project_management.projects.id AND ((g.grantee_kind = 'user' AND g.grantee_id = $3) OR (g.grantee_kind = 'team' AND g.grantee_id = ANY($1::text[])))) AS has_space_grant, (EXISTS (SELECT 1 FROM project_management.project_role_assignments a JOIN project_management.project_roles r ON r.project_id = a.project_id AND r.role_id = a.role_id WHERE a.project_id = project_management.projects.id AND a.user_id = $3 AND r.capabilities ? 'project.manage') OR EXISTS (SELECT 1 FROM project_management.space_grants g JOIN project_management.project_roles r ON r.project_id = g.project_id AND g.role_ids ? r.role_id WHERE g.project_id = project_management.projects.id AND ((g.grantee_kind = 'user' AND g.grantee_id = $3) OR (g.grantee_kind = 'team' AND g.grantee_id = ANY($1::text[]))) AND r.capabilities ? 'project.manage')) AS has_role_manage, EXISTS (SELECT 1 FROM project_management.project_stars s WHERE s.user_id = $3 AND s.project_id = project_management.projects.id) AS starred FROM project_management.projects WHERE (COALESCE(owner_team_id, team_id) = ANY($1::text[]) OR EXISTS (SELECT 1 FROM project_management.space_grants g WHERE g.project_id = project_management.projects.id AND ((g.grantee_kind = 'user' AND g.grantee_id = $3) OR (g.grantee_kind = 'team' AND g.grantee_id = ANY($1::text[])))) OR document->>'visibility' = 'public') AND ($2::text IS NULL OR COALESCE(owner_team_id, team_id) = $2 OR EXISTS (SELECT 1 FROM project_management.space_grants g WHERE g.project_id = project_management.projects.id AND g.grantee_kind = 'team' AND g.grantee_id = $2)) ORDER BY id`
        : `SELECT id, team_id, owner_team_id, document, ${nonPgGrantMatch('$1', '$3')} AS has_space_grant, (EXISTS (SELECT 1 FROM ${t('project_role_assignments')} a JOIN ${t('project_roles')} r ON r.project_id = a.project_id AND r.role_id = a.role_id WHERE a.project_id = ${t('projects')}.id AND a.user_id = $3 AND ${contains('r.capabilities', "'project.manage'")}) OR ${nonPgGrantManage('$1', '$3')}) AS has_role_manage, EXISTS (SELECT 1 FROM ${t('project_stars')} s WHERE s.user_id = $3 AND s.project_id = ${t('projects')}.id) AS starred FROM ${t('projects')} WHERE (${contains('$1', 'COALESCE(owner_team_id, team_id)')} OR ${nonPgGrantMatch('$1', '$3')} OR ${mysql ? "JSON_UNQUOTE(JSON_EXTRACT(document,'$.visibility'))" : "json_extract(document,'$.visibility')"} = 'public') AND ($2 IS NULL OR COALESCE(owner_team_id, team_id) = $2 OR EXISTS (SELECT 1 FROM ${t('space_grants')} g WHERE g.project_id = ${t('projects')}.id AND g.grantee_kind = 'team' AND g.grantee_id = $2)) ORDER BY id`, values)
    },
    shareProject<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `SELECT id, team_id, owner_team_id, document FROM project_management.projects WHERE id = $1 FOR SHARE`
        : `SELECT id, team_id, owner_team_id, document FROM ${t('projects')} WHERE id = $1${mysql ? ' FOR SHARE' : ''}`, values)
    },
    getProjectById<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT id, team_id, owner_team_id, document FROM ${t('projects')} WHERE id = $1`, values)
    },
    getOperationRequest<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT request FROM ${t('operations')} WHERE subject=$1 AND operation_id=$2`, values)
    },
    listProjectReferences<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT id, team_id, owner_team_id, document FROM ${t('projects')} ORDER BY id`, values)
    },
    insertRoleRevisions<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `INSERT INTO project_management.project_role_revisions (project_id, revision, updated_at) VALUES ($1, 1, now()) ON CONFLICT (project_id) DO UPDATE SET revision = project_management.project_role_revisions.revision + 1, updated_at = now()`
        : `INSERT INTO ${t('project_role_revisions')} (project_id, revision, updated_at) VALUES ($1, 1, ${now}) ${mysql ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT (project_id) DO UPDATE SET'} revision = ${t('project_role_revisions')}.revision + 1, updated_at = ${now}`, values)
    },
    insertRoles<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `INSERT INTO project_management.project_roles (project_id, role_id, name, description, capabilities) VALUES ($1, $2, $3, $4, $5::jsonb)`
        : `INSERT INTO ${t('project_roles')} (project_id, role_id, name, description, capabilities) VALUES ($1, $2, $3, $4, $5)`, values)
    },
    listRoles<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT role_id, name, description, capabilities, created_at, updated_at FROM ${t('project_roles')} WHERE project_id = $1 ORDER BY created_at ASC, role_id ASC`, values)
    },
    insertRoleAssignments<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `INSERT INTO ${t('project_role_assignments')} (project_id, user_id, role_id) VALUES ($1, $2, $3)`, values)
    },
    deleteRoleAssignments<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `DELETE FROM ${t('project_role_assignments')} WHERE project_id = $1 AND user_id = $2`, values)
    },
    userRoleIds<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT role_id FROM ${t('project_role_assignments')} WHERE project_id = $1 AND user_id = $2`, values)
    },
    deleteRoles<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `DELETE FROM ${t('project_roles')} WHERE project_id = $1 AND role_id = $2`, values)
    },
    updateRoles<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `UPDATE project_management.project_roles SET name = $3, description = $4, capabilities = $5::jsonb, updated_at = now() WHERE project_id = $1 AND role_id = $2`
        : `UPDATE ${t('project_roles')} SET name = $3, description = $4, capabilities = $5, updated_at = ${now} WHERE project_id = $1 AND role_id = $2`, values)
    },
    projectRoles<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT role_id, name, description, capabilities, created_at, updated_at FROM ${t('project_roles')} WHERE project_id = $1`, values)
    },
    lockRoleRevision<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `SELECT revision FROM project_management.project_role_revisions WHERE project_id = $1 FOR UPDATE`
        : `SELECT revision FROM ${t('project_role_revisions')} WHERE project_id = $1${forUpdate}`, values)
    },
    listAssignments<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT user_id, role_id, updated_at FROM ${t('project_role_assignments')} WHERE project_id = $1 ORDER BY user_id ASC, role_id ASC`, values)
    },
    assignedCapabilities<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT r.role_id, r.capabilities FROM ${t('project_role_assignments')} a JOIN ${t('project_roles')} r ON r.project_id = a.project_id AND r.role_id = a.role_id WHERE a.project_id = $1 AND a.user_id = $2 ORDER BY r.role_id`, values)
    },
    getRoleRevision<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT revision FROM ${t('project_role_revisions')} WHERE project_id = $1`, values)
    },
    listSpaceGrants<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT grant_id, project_id, grantee_kind, grantee_id, role_ids, granted_by, created_at, updated_at FROM ${t('space_grants')} WHERE project_id = $1 ORDER BY grantee_kind ASC, grantee_id ASC`, values)
    },
    getSpaceGrant<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT grant_id, project_id, grantee_kind, grantee_id, role_ids, granted_by, created_at, updated_at FROM ${t('space_grants')} WHERE project_id = $1 AND grantee_kind = $2 AND grantee_id = $3`, values)
    },
    upsertSpaceGrant<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `INSERT INTO project_management.space_grants (project_id, grant_id, grantee_kind, grantee_id, role_ids, granted_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6) ON CONFLICT (project_id, grantee_kind, grantee_id) DO UPDATE SET role_ids = EXCLUDED.role_ids, granted_by = EXCLUDED.granted_by, updated_at = now()`
        : `INSERT INTO ${t('space_grants')} (project_id, grant_id, grantee_kind, grantee_id, role_ids, granted_by) VALUES ($1, $2, $3, $4, $5, $6) ${mysql ? 'ON DUPLICATE KEY UPDATE' : 'ON CONFLICT (project_id, grantee_kind, grantee_id) DO UPDATE SET'} role_ids = ${incoming('role_ids')}, granted_by = ${incoming('granted_by')}, updated_at = ${now}`, values)
    },
    deleteSpaceGrant<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `DELETE FROM ${t('space_grants')} WHERE project_id = $1 AND grantee_kind = $2 AND grantee_id = $3`, values)
    },
    updateSpaceGrantRoles<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `UPDATE project_management.space_grants SET role_ids = $3::jsonb, updated_at = now() WHERE project_id = $1 AND grant_id = $2`
        : `UPDATE ${t('space_grants')} SET role_ids = $3, updated_at = ${now} WHERE project_id = $1 AND grant_id = $2`, values)
    },
    isProjectStarred<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `SELECT 1 AS starred FROM ${t('project_stars')} WHERE user_id = $1 AND project_id = $2`, values)
    },
    starProject<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, pg
        ? `INSERT INTO project_management.project_stars (user_id, project_id) VALUES ($1, $2) ON CONFLICT (user_id, project_id) DO NOTHING`
        : mysql
          ? `INSERT INTO ${t('project_stars')} (user_id, project_id) VALUES ($1, $2) ON DUPLICATE KEY UPDATE user_id = user_id`
          : `INSERT INTO ${t('project_stars')} (user_id, project_id) VALUES ($1, $2) ON CONFLICT (user_id, project_id) DO NOTHING`, values)
    },
    unstarProject<Row = Record<string, unknown>>(values: unknown[]) {
      return query<Row>(db, `DELETE FROM ${t('project_stars')} WHERE user_id = $1 AND project_id = $2`, values)
    },
  }
}
