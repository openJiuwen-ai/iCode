// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { params, physicalName, tableName } from '@icode-teams/plugin-sdk/host'

export async function createProjectTables(db: PluginDatabase) {
  if (db.dialect === 'postgres') {
    await db.query('CREATE TABLE IF NOT EXISTS project_management.projects (id text PRIMARY KEY, team_id text NOT NULL, owner_team_id text, document jsonb NOT NULL)')
    await db.query('ALTER TABLE project_management.projects ADD COLUMN IF NOT EXISTS owner_team_id text')
    await db.query('UPDATE project_management.projects SET owner_team_id = team_id WHERE owner_team_id IS NULL')
    await db.query('CREATE TABLE IF NOT EXISTS project_management.operations (subject text NOT NULL, operation_id text NOT NULL, request jsonb NOT NULL, result jsonb NOT NULL, PRIMARY KEY(subject, operation_id))')
    await db.query(`
      CREATE TABLE IF NOT EXISTS project_management.project_role_revisions (
        project_id text PRIMARY KEY,
        revision integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `)
    await db.query(`
      CREATE TABLE IF NOT EXISTS project_management.project_roles (
        project_id text NOT NULL,
        role_id text NOT NULL,
        name text NOT NULL,
        description text NOT NULL DEFAULT '',
        capabilities jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, role_id)
      )
    `)
    await db.query(`
      CREATE TABLE IF NOT EXISTS project_management.project_role_assignments (
        project_id text NOT NULL,
        user_id text NOT NULL,
        role_id text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, user_id, role_id),
        FOREIGN KEY (project_id, role_id) REFERENCES project_management.project_roles(project_id, role_id) ON DELETE CASCADE
      )
    `)
    await db.query(`
      CREATE TABLE IF NOT EXISTS project_management.space_grants (
        project_id text NOT NULL,
        grant_id text NOT NULL,
        grantee_kind text NOT NULL CHECK (grantee_kind IN ('team', 'user')),
        grantee_id text NOT NULL,
        role_ids jsonb NOT NULL,
        granted_by text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, grant_id),
        UNIQUE (project_id, grantee_kind, grantee_id)
      )
    `)
    await db.query(`
      CREATE TABLE IF NOT EXISTS project_management.project_stars (
        user_id text NOT NULL,
        project_id text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, project_id)
      )
    `)
    return
  }

  const mysql = db.dialect === 'mysql'
  const t = (name: string) => tableName(db, name)
  const key = mysql ? 'VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin' : 'TEXT'
  const json = mysql ? 'JSON' : 'TEXT'
  const now = mysql ? "DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ')" : "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
  await db.query(`CREATE TABLE IF NOT EXISTS ${t('projects')} (id ${key} PRIMARY KEY, team_id text NOT NULL, owner_team_id text, document ${json} NOT NULL)`)
  if (mysql) {
    const col = await db.query<{ column_name?: string; COLUMN_NAME?: string }>(
      ...params(db, "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = $1 AND column_name = 'owner_team_id'", [physicalName(db, 'projects')]),
    )
    if (col.rows.length === 0) {
      await db.query(`ALTER TABLE ${t('projects')} ADD COLUMN owner_team_id text`)
    }
  } else {
    const cols = await db.query<{ name: string }>(...params(db, 'SELECT name FROM pragma_table_info($1)', [physicalName(db, 'projects')]))
    if (!cols.rows.some(col => col.name === 'owner_team_id')) {
      await db.query(`ALTER TABLE ${t('projects')} ADD COLUMN owner_team_id text`)
    }
  }
  await db.query(`UPDATE ${t('projects')} SET owner_team_id = team_id WHERE owner_team_id IS NULL`)
  await db.query(`CREATE TABLE IF NOT EXISTS ${t('operations')} (subject ${key} NOT NULL, operation_id ${key} NOT NULL, request ${json} NOT NULL, result ${json} NOT NULL, PRIMARY KEY(subject, operation_id))`)
  await db.query(`CREATE TABLE IF NOT EXISTS ${t('project_role_revisions')} ( project_id ${key} PRIMARY KEY, revision integer NOT NULL DEFAULT 0, updated_at VARCHAR(40) NOT NULL DEFAULT (${now}) )`)
  await db.query(`CREATE TABLE IF NOT EXISTS ${t('project_roles')} ( project_id ${key} NOT NULL, role_id ${key} NOT NULL, name text NOT NULL, description VARCHAR(255) NOT NULL DEFAULT '', capabilities ${json} NOT NULL, created_at VARCHAR(40) NOT NULL DEFAULT (${now}), updated_at VARCHAR(40) NOT NULL DEFAULT (${now}), PRIMARY KEY (project_id, role_id) )`)
  await db.query(`CREATE TABLE IF NOT EXISTS ${t('project_role_assignments')} ( project_id ${key} NOT NULL, user_id ${key} NOT NULL, role_id ${key} NOT NULL, updated_at VARCHAR(40) NOT NULL DEFAULT (${now}), PRIMARY KEY (project_id, user_id, role_id), FOREIGN KEY (project_id, role_id) REFERENCES ${t('project_roles')}(project_id, role_id) ON DELETE CASCADE )`)
  await db.query(`CREATE TABLE IF NOT EXISTS ${t('space_grants')} ( project_id ${key} NOT NULL, grant_id ${key} NOT NULL, grantee_kind VARCHAR(16) NOT NULL, grantee_id ${key} NOT NULL, role_ids ${json} NOT NULL, granted_by ${key} NOT NULL, created_at VARCHAR(40) NOT NULL DEFAULT (${now}), updated_at VARCHAR(40) NOT NULL DEFAULT (${now}), PRIMARY KEY (project_id, grant_id), UNIQUE (project_id, grantee_kind, grantee_id) )`)
  await db.query(`CREATE TABLE IF NOT EXISTS ${t('project_stars')} ( user_id ${key} NOT NULL, project_id ${key} NOT NULL, created_at VARCHAR(40) NOT NULL DEFAULT (${now}), PRIMARY KEY (user_id, project_id) )`)
  if (mysql) {
    await db.query(`CREATE TABLE IF NOT EXISTS ${t('authorization_lock')} (id INTEGER PRIMARY KEY)`)
    await db.query(`INSERT INTO ${t('authorization_lock')} VALUES(1) ON DUPLICATE KEY UPDATE id=1`)
  }
}
