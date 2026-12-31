// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { initializeCollaboration } from "./portable-schema.js"
import { missionMigration, projectWorkMigration } from './mission-migration.js'
import { taskDomainBindingMigration, taskIdDisplayKeyMigration, taskKernelMigration, taskManagementV1Migration, taskProgressMigration, taskTypeChangeMigration } from './task-kernel-migration.js'
import { taskSessionMigration, taskSessionScopeMigration, taskSessionSharingMigration, taskProjectSessionMigration, taskSessionPreparationMigration, taskSessionBackfillMigration, taskSessionOutboxMigration } from './task-session.js'
import { taskMaterialsCurrentMigration, taskMaterialsDeliverableMigration, taskMaterialsMigration, taskMaterialsRemovalMigration } from './task-materials.js'
import { taskRelationsMigration } from './task-relations.js'
import { taskSourcesMigration } from './task-sources.js'
import { taskSyncItemMigration } from './task-sync-item.js'
import { taskSyncMigration } from './task-sync.js'
import { taskConfigurationMigration, projectTemplateAdoptionMigration } from './task-configuration-migration.js'
import { releaseAssociationMigration, releaseMigration } from './releases/migration.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'

const MIGRATIONS: ReadonlyArray<{ version: string; statements: readonly string[] }> = [
  {
    version: '0001_init',
    statements: [
      `CREATE TABLE IF NOT EXISTS workspaces (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
        created_by  text NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now(),
        archived_at timestamptz
      )`,
      `CREATE TABLE IF NOT EXISTS workspace_members (
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id      text NOT NULL,
        role         text NOT NULL CHECK (role IN ('project-owner','business-owner','developer')),
        joined_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace_id, user_id)
      )`,
      `CREATE TABLE IF NOT EXISTS repo_connections (
        workspace_id    uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        owner           text NOT NULL CHECK (owner ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$'),
        repo            text NOT NULL CHECK (repo ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$'),
        provider        text NOT NULL DEFAULT 'github' CHECK (provider = 'github'),
        state           text NOT NULL CHECK (state IN ('never-connected','connected','failed','revoked')),
        last_sync_at    timestamptz,
        last_sync_error text,
        next_sync_at    timestamptz,
        created_at      timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS repo_credentials (
        workspace_id     uuid PRIMARY KEY REFERENCES repo_connections(workspace_id) ON DELETE CASCADE,
        token_ciphertext text NOT NULL,
        provided_by      text NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id  text PRIMARY KEY,
        workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
        event_type   text NOT NULL,
        received_at  timestamptz NOT NULL DEFAULT now(),
        applied_at   timestamptz,
        status       text NOT NULL CHECK (status IN ('received','applied','ignored','failed'))
      )`,
      `CREATE TABLE IF NOT EXISTS repo_issues (
        workspace_id   uuid NOT NULL REFERENCES repo_connections(workspace_id) ON DELETE CASCADE,
        number         integer NOT NULL CHECK (number > 0),
        title          text NOT NULL CHECK (char_length(title) <= 4000),
        state          text NOT NULL CHECK (state IN ('open','closed')),
        labels         jsonb NOT NULL DEFAULT '[]',
        updated_at     timestamptz NOT NULL,
        linked_task_id uuid,
        PRIMARY KEY (workspace_id, number)
      )`,
      `CREATE TABLE IF NOT EXISTS repo_pull_requests (
        workspace_id  uuid NOT NULL REFERENCES repo_connections(workspace_id) ON DELETE CASCADE,
        number        integer NOT NULL CHECK (number > 0),
        title         text NOT NULL CHECK (char_length(title) <= 4000),
        state         text NOT NULL CHECK (state IN ('open','closed','merged','draft')),
        branch        text NOT NULL,
        checks_rollup text NOT NULL CHECK (checks_rollup IN ('passed','failed','pending','none')),
        updated_at    timestamptz NOT NULL,
        linked_task_id uuid,
        PRIMARY KEY (workspace_id, number)
      )`,
      `CREATE TABLE IF NOT EXISTS tasks (
        id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id        uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title               text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 240),
        status              text NOT NULL CHECK (status IN ('draft','running','blocked','done','cancelled')),
        linked_issue_number integer,
        biz_owner_user_id   text NOT NULL,
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS tasks_workspace_idx ON tasks(workspace_id, created_at DESC)`,
      `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'repo_issues_linked_task_fk') THEN
          ALTER TABLE repo_issues ADD CONSTRAINT repo_issues_linked_task_fk FOREIGN KEY (linked_task_id) REFERENCES tasks(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'repo_prs_linked_task_fk') THEN
          ALTER TABLE repo_pull_requests ADD CONSTRAINT repo_prs_linked_task_fk FOREIGN KEY (linked_task_id) REFERENCES tasks(id) ON DELETE SET NULL;
        END IF;
      END $$`,
      `CREATE TABLE IF NOT EXISTS workflow_nodes (
        id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id          uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        title            text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
        description      text NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
        assignee_user_id text NOT NULL,
        status           text NOT NULL CHECK (status IN ('pending','ready','running','blocked','done','skipped')),
        x integer NOT NULL, y integer NOT NULL,
        last_activity_at timestamptz
      )`,
      `CREATE INDEX IF NOT EXISTS workflow_nodes_task_idx ON workflow_nodes(task_id)`,
      `CREATE TABLE IF NOT EXISTS workflow_edges (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id      uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        from_node_id uuid NOT NULL REFERENCES workflow_nodes(id) ON DELETE CASCADE,
        to_node_id   uuid NOT NULL REFERENCES workflow_nodes(id) ON DELETE CASCADE,
        UNIQUE (task_id, from_node_id, to_node_id)
      )`,
      `CREATE INDEX IF NOT EXISTS workflow_edges_task_idx ON workflow_edges(task_id)`,
      `CREATE TABLE IF NOT EXISTS node_sessions (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id      uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        node_id      uuid NOT NULL REFERENCES workflow_nodes(id) ON DELETE CASCADE,
        session_id   text NOT NULL CHECK (session_id ~ '^[0-9a-f]{12}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
        captured_at  timestamptz NOT NULL DEFAULT now(),
        facts        jsonb NOT NULL DEFAULT '[]',
        file_changes jsonb NOT NULL DEFAULT '[]',
        milestones   jsonb NOT NULL DEFAULT '[]',
        artifacts    jsonb NOT NULL DEFAULT '[]',
        size_bytes   integer NOT NULL CHECK (size_bytes >= 0),
        truncated    boolean NOT NULL DEFAULT false
      )`,
      `CREATE INDEX IF NOT EXISTS node_sessions_node_idx ON node_sessions(node_id, captured_at DESC)`,
      `CREATE TABLE IF NOT EXISTS handoffs (
        id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id         uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        from_node_id    uuid NOT NULL REFERENCES workflow_nodes(id) ON DELETE CASCADE,
        to_node_ids     uuid[] NOT NULL,
        session_id      text NOT NULL CHECK (session_id ~ '^[0-9a-f]{12}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
        note            text NOT NULL DEFAULT '' CHECK (char_length(note) <= 2000),
        node_session_id uuid REFERENCES node_sessions(id),
        by_user_id      text NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS handoffs_task_idx ON handoffs(task_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS task_events (
        task_id  uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        seq      integer NOT NULL CHECK (seq > 0),
        kind     text NOT NULL,
        node_id  uuid,
        actor_id text,
        payload  jsonb NOT NULL DEFAULT '{}',
        at       timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (task_id, seq)
      )`,
      `CREATE TABLE IF NOT EXISTS notifications (
        id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        recipient_user_id text NOT NULL,
        kind              text NOT NULL,
        title             text NOT NULL CHECK (char_length(title) <= 240),
        body              text NOT NULL DEFAULT '' CHECK (char_length(body) <= 4000),
        task_id           uuid,
        node_id           uuid,
        read_at           timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS notifications_recipient_idx ON notifications(recipient_user_id, read_at, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS escalations (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id    uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        node_id    uuid NOT NULL REFERENCES workflow_nodes(id) ON DELETE CASCADE,
        question   text NOT NULL CHECK (char_length(question) <= 2000),
        impact     text NOT NULL CHECK (char_length(impact) <= 2000),
        tried      jsonb NOT NULL DEFAULT '[]',
        status     text NOT NULL CHECK (status IN ('open','decided','closed')),
        decision   text,
        decided_by text,
        decided_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS escalations_task_idx ON escalations(task_id, status)`,
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`,
    ],
  },
  {
    version: '0002_pat_credentials',
    statements: [
      `ALTER TABLE repo_connections DROP COLUMN IF EXISTS installation_id`,
      `CREATE TABLE IF NOT EXISTS repo_credentials (
        workspace_id     uuid PRIMARY KEY REFERENCES repo_connections(workspace_id) ON DELETE CASCADE,
        token_ciphertext text NOT NULL,
        provided_by      text NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now()
      )`,
      `ALTER TABLE webhook_deliveries ALTER COLUMN workspace_id DROP NOT NULL`,
    ],
  },
  {
    version: '0003_node_session_content',
    statements: [
      `ALTER TABLE node_sessions DROP COLUMN IF EXISTS milestones`,
      `ALTER TABLE node_sessions DROP COLUMN IF EXISTS artifacts`,
      `ALTER TABLE node_sessions ADD COLUMN IF NOT EXISTS outside_root integer NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: '0004_repo_sync_cursor',
    statements: [
      `ALTER TABLE repo_connections
        ADD COLUMN IF NOT EXISTS sync_cursor        timestamptz,
        ADD COLUMN IF NOT EXISTS sync_backlog       boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS pass_kind          text NOT NULL DEFAULT 'incremental',
        ADD COLUMN IF NOT EXISTS pass_id            integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS pass_started_at    timestamptz,
        ADD COLUMN IF NOT EXISTS next_full_pass_at  timestamptz,
        ADD COLUMN IF NOT EXISTS last_verified_at   timestamptz`,
      `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'repo_connections_pass_kind_check') THEN
          ALTER TABLE repo_connections ADD CONSTRAINT repo_connections_pass_kind_check CHECK (pass_kind IN ('incremental','full'));
        END IF;
      END $$`,
      `ALTER TABLE repo_issues
        ADD COLUMN IF NOT EXISTS last_seen_pass integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS retired_at     timestamptz`,
      `ALTER TABLE repo_pull_requests
        ADD COLUMN IF NOT EXISTS last_seen_pass   integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS retired_at       timestamptz,
        ADD COLUMN IF NOT EXISTS head_sha         text,
        ADD COLUMN IF NOT EXISTS checks_checked_at timestamptz`,
      `CREATE INDEX IF NOT EXISTS repo_issues_page ON repo_issues (workspace_id, updated_at DESC, number DESC)`,
      `CREATE INDEX IF NOT EXISTS repo_prs_page ON repo_pull_requests (workspace_id, updated_at DESC, number DESC)`,
    ],
  },
  {
    version: '0005_repo_identity_and_pass_pages',
    statements: [
      `ALTER TABLE repo_connections
        ADD COLUMN IF NOT EXISTS repo_id              bigint,
        ADD COLUMN IF NOT EXISTS full_pass_issue_page integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS full_pass_pull_page  integer NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: '0006_repo_connection_generation',
    statements: [
      `ALTER TABLE repo_connections
        ADD COLUMN IF NOT EXISTS generation uuid NOT NULL DEFAULT gen_random_uuid()`,
    ],
  },
  {
    version: '0007_workflow_node_created_at',
    statements: [
      `ALTER TABLE workflow_nodes
        ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`,
      `CREATE INDEX IF NOT EXISTS workflow_nodes_created_idx ON workflow_nodes(task_id, created_at, id)`,
    ],
  },
  {
    version: '0008_handoff_invalidation',
    statements: [
      `ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS invalidated_at timestamptz`,
      `CREATE INDEX IF NOT EXISTS handoffs_valid_idx ON handoffs(task_id, from_node_id, created_at DESC) WHERE invalidated_at IS NULL`,
    ],
  },
  {
    version: '0009_project_delivery',
    statements: [
      `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id text`,
      `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS delivery jsonb`,
      `ALTER TABLE tasks ALTER COLUMN workspace_id DROP NOT NULL`,
      `ALTER TABLE tasks ADD CONSTRAINT task_scope CHECK (
        (delivery IS NULL AND workspace_id IS NOT NULL AND project_id IS NULL) OR
        (delivery IS NOT NULL AND workspace_id IS NULL AND project_id IS NOT NULL))`,
      `CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id, created_at, id) WHERE project_id IS NOT NULL`,
      `CREATE TABLE delivery_origins (
        provider text NOT NULL, kind text NOT NULL, origin_id text NOT NULL, project_id text NOT NULL,
        task_id uuid NOT NULL UNIQUE REFERENCES tasks(id), operation_id text NOT NULL, actor_id text NOT NULL,
        snapshot_digest text NOT NULL, snapshot jsonb NOT NULL,
        PRIMARY KEY (provider, project_id, kind, origin_id)
      )`,
      `CREATE UNIQUE INDEX delivery_legacy_origin_idx ON delivery_origins(provider, origin_id) WHERE kind='legacy-task'`,
      `CREATE TABLE delivery_repository_bindings (
        project_id text PRIMARY KEY, revision integer NOT NULL CHECK (revision > 0), repository_id text NOT NULL,
        repository_identity text NOT NULL, workspace_id uuid NOT NULL REFERENCES workspaces(id),
        repo_id bigint NOT NULL, generation uuid NOT NULL
      )`,
      `CREATE TABLE delivery_operations (
        actor_id text NOT NULL,
        project_id text NOT NULL,
        operation_id text NOT NULL,
        task_id uuid REFERENCES tasks(id),
        request_digest text NOT NULL,
        receipt jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (actor_id, project_id, operation_id)
      )`,
    ],
  },
  releaseMigration,
  releaseAssociationMigration,
  missionMigration,
  projectWorkMigration,
  taskKernelMigration,
  taskSessionMigration,
  taskMaterialsMigration,
  taskRelationsMigration,
  taskSourcesMigration,
  taskSyncItemMigration,
  taskSyncMigration,
  taskProgressMigration,
  taskSessionScopeMigration,
  taskConfigurationMigration,
  taskTypeChangeMigration,
  taskSessionSharingMigration,
  {
    version: '0026_retire_repo_tables_for_scm_platform',
    statements: [
      `UPDATE tasks SET linked_issue_number = NULL WHERE linked_issue_number IS NOT NULL`,
      `DROP TABLE IF EXISTS repo_pull_requests`,
      `DROP TABLE IF EXISTS repo_issues`,
      `DROP TABLE IF EXISTS webhook_deliveries`,
      `DROP TABLE IF EXISTS repo_credentials`,
      `DROP TABLE IF EXISTS repo_connections`,
      `CREATE UNIQUE INDEX IF NOT EXISTS tasks_issue_link_unique ON tasks(workspace_id, linked_issue_number) WHERE linked_issue_number IS NOT NULL`,
    ],
  },
  {
    version: '0027_issue_link_repo_identity',
    statements: [
      `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS linked_repo_external_id text`,
      `UPDATE tasks SET linked_issue_number = NULL WHERE linked_issue_number IS NOT NULL`,
    ],
  },
  taskProjectSessionMigration,
  taskSessionPreparationMigration,
  taskMaterialsDeliverableMigration,
  taskMaterialsCurrentMigration,
  projectTemplateAdoptionMigration,
  taskMaterialsRemovalMigration,
  taskManagementV1Migration,
  taskDomainBindingMigration,
  taskSessionBackfillMigration,
  taskSessionOutboxMigration,
  taskIdDisplayKeyMigration,
  {
    version: '0038_retire_legacy_workspace_tables',
    statements: [
      `DROP TABLE IF EXISTS notifications CASCADE`,
      `DROP TABLE IF EXISTS escalations CASCADE`,
      `DROP TABLE IF EXISTS task_events CASCADE`,
      `DROP TABLE IF EXISTS handoffs CASCADE`,
      `DROP TABLE IF EXISTS node_sessions CASCADE`,
      `DROP TABLE IF EXISTS workflow_edges CASCADE`,
      `DROP TABLE IF EXISTS workflow_nodes CASCADE`,
      `DROP TABLE IF EXISTS delivery_repository_bindings CASCADE`,
      `DROP TABLE IF EXISTS workspace_members CASCADE`,
      `DELETE FROM tasks WHERE delivery IS NULL`,
      `DROP INDEX IF EXISTS tasks_workspace_idx`,
      `DROP INDEX IF EXISTS tasks_issue_link_unique`,
      `DROP TABLE IF EXISTS workspaces CASCADE`,
      `ALTER TABLE tasks DROP COLUMN IF EXISTS linked_issue_number`,
      `ALTER TABLE tasks DROP COLUMN IF EXISTS linked_repo_external_id`,
    ],
  },
]

const renumberedSessionMigrations: Readonly<Record<string, string>> = {
  '0026_task_project_sessions': '0028_task_project_sessions',
  '0027_task_session_preparations': '0029_task_session_preparations',
}

export async function migrate(database: PluginDatabase): Promise<string[]> {
  if (database.dialect !== "postgres") return initializeCollaboration(database)
  await database.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
  const ran: string[] = []
  for (const migration of MIGRATIONS) {
    const applied = await database.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(72727201)')
      const renumbered = renumberedSessionMigrations[migration.version]
      if (renumbered) {
        await client.query('UPDATE schema_migrations SET version = $1 WHERE version = $2', [migration.version, renumbered])
      }
      const existing = await client.query<{ version: string }>('SELECT version FROM schema_migrations WHERE version = $1', [migration.version])
      if (existing.rowCount) return false
      for (const statement of migration.statements) await client.query(statement)
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version])
      return true
    })
    if (applied) ran.push(migration.version)
  }
  return ran
}
