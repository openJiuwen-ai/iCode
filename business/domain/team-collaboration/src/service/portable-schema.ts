// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { tableName } from '@icode-teams/plugin-sdk/host'

export async function initializeCollaboration(db: PluginDatabase): Promise<string[]> {
  const mysql = db.dialect === 'mysql'
  const table = (name: string) => tableName(db,name)
  const id = mysql ? 'varchar(180)' : 'text'
  const text = mysql ? 'longtext' : 'text'
  const json = mysql ? 'json' : 'text'
  const clock = mysql ? "CONCAT(LEFT(DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')" : "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
  const options = mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''
  const ledger = table('schema_migrations')
  await db.query(`CREATE TABLE IF NOT EXISTS ${ledger} (version ${id} PRIMARY KEY,applied_at varchar(32) NOT NULL DEFAULT (${clock}))${options}`)
  const version = 'portable_0001'
  const { rows } = await db.query(`SELECT version FROM ${ledger} WHERE version=?`,[version])
  if (rows.length) return []
  const ddl = [
    ...(mysql ? [`CREATE TABLE IF NOT EXISTS ${table('collaboration_mutex')} (id integer PRIMARY KEY) ENGINE=InnoDB`,
      `INSERT INTO ${table('collaboration_mutex')}(id) VALUES(1) ON DUPLICATE KEY UPDATE id=1`] : []),
    `CREATE TABLE IF NOT EXISTS ${table('tasks')} (
      id varchar(36) NOT NULL,
      workspace_id varchar(36),
      title ${text} NOT NULL,
      status ${id} NOT NULL,
      biz_owner_user_id ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      updated_at varchar(32) NOT NULL DEFAULT (${clock}),
      project_id ${id},
      delivery ${json},
      CHECK ((((delivery IS NULL) AND (workspace_id IS NOT NULL) AND (project_id IS NULL)) OR ((delivery IS NOT NULL) AND (workspace_id IS NULL) AND (project_id IS NOT NULL)))),
      PRIMARY KEY (id),
      CHECK ((status IN ('draft', 'running', 'blocked', 'done', 'cancelled'))),
      CHECK (((${mysql ? 'char_length' : 'length'}(title) >= 1) AND (${mysql ? 'char_length' : 'length'}(title) <= 240)))
      ${mysql ? ',INDEX idx_0 (project_id, created_at, id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('tasks_i0')} ON ${table('tasks')}(project_id, created_at, id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('release_operations')} (
      project_id ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      request ${json} NOT NULL,
      result ${json} NOT NULL,
      at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (project_id, actor_id, operation_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('release_versions')} (
      project_id ${id} NOT NULL,
      version_id ${id} NOT NULL,
      revision integer NOT NULL,
      body ${json} NOT NULL,
      updated_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (project_id, version_id),
      CHECK ((revision > 0))
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('release_session_requests')} (
      project_id ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      request_id ${id} NOT NULL,
      association_id ${id} NOT NULL,
      PRIMARY KEY (project_id, actor_id, request_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('missions')} (
      id varchar(36) NOT NULL,
      project_id ${id} NOT NULL,
      revision integer NOT NULL,
      mission ${json} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (id),
      CHECK ((revision > 0))
      ${mysql ? ',INDEX idx_0 (project_id, id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('missions_i0')} ON ${table('missions')}(project_id, id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('mission_types')} (
      project_id ${id} NOT NULL,
      kind ${id} NOT NULL,
      id ${id} NOT NULL,
      version ${id} NOT NULL,
      digest ${id} NOT NULL,
      definition ${json} NOT NULL,
      PRIMARY KEY (project_id, kind, id, version)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('mission_operations')} (
      actor_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      digest ${id} NOT NULL,
      result ${json} NOT NULL,
      PRIMARY KEY (actor_id, project_id, operation_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('project_works')} (
      project_id ${id} NOT NULL,
      id varchar(36) NOT NULL,
      actor_id ${id} NOT NULL,
      data ${json} NOT NULL,
      PRIMARY KEY (project_id, id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('project_work_operations')} (
      project_id ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      digest ${id} NOT NULL,
      result ${json} NOT NULL,
      PRIMARY KEY (project_id, actor_id, operation_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('project_work_requests')} (
      actor_id ${id} NOT NULL,
      binding_digest ${id} NOT NULL,
      node_id varchar(128) NOT NULL,
      request_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      work_id varchar(36) NOT NULL,
      PRIMARY KEY (actor_id, binding_digest, node_id, request_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_tasks')} (
      id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      display_key ${id},
      title ${text} NOT NULL,
      owner_id ${id},
      purpose ${id} NOT NULL DEFAULT 'ordinary',
      type_key ${id} NOT NULL DEFAULT 'default',
      template_ref ${json},
      revision integer NOT NULL,
      requirement_revision integer NOT NULL,
      flow_revision integer NOT NULL,
      cycle integer NOT NULL,
      status ${id} NOT NULL,
      started boolean NOT NULL,
      active_decision_id ${id},
      created_by ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      updated_at varchar(32) NOT NULL DEFAULT (${clock}),
      source_history boolean NOT NULL DEFAULT false,
      source_sync boolean NOT NULL DEFAULT false,
      type_name ${text} NOT NULL DEFAULT ('普通任务'),
      policy_revision integer NOT NULL DEFAULT 1,
      adopted_template_revision integer NOT NULL DEFAULT 1,
      priority ${id},
      delivery_date ${id},
      labels ${json} NOT NULL DEFAULT ('[]'),
      external_source ${json},
      primary_domain ${id},
      related_domains ${json} NOT NULL DEFAULT ('[]'),
      CHECK ((adopted_template_revision > 0)),
      CHECK (((purpose <> 'template-trial') OR (template_ref IS NOT NULL))),
      CHECK ((cycle > 0)),
      CHECK (${mysql ? "delivery_date REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'" : "delivery_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'"}),
      PRIMARY KEY (id),
      CHECK ((policy_revision > 0)),
      CHECK ((priority IN ('p0', 'p1', 'p2', 'p3'))),
      UNIQUE (project_id, display_key),
      CHECK ((purpose IN ('ordinary', 'template-trial'))),
      CHECK ((revision > 0)),
      CHECK ((status IN ('not-started', 'in-progress', 'completed', 'cancelled')))
      ${mysql ? ",source_identity varchar(512) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(external_source,'$.identityKey'))) STORED, UNIQUE(project_id,source_identity)" : ''}
      ${mysql ? ',INDEX idx_0 (project_id, purpose, id)' : ''}
      ${mysql ? ',INDEX idx_3 (project_id, purpose, primary_domain)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_tasks_i0')} ON ${table('task_kernel_tasks')}(project_id, purpose, id)`]),
    ...(mysql ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS ${table('task_kernel_tasks_i2')} ON ${table('task_kernel_tasks')}(project_id,json_extract(external_source,'$.identityKey')) WHERE (external_source IS NOT NULL)`]),
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_tasks_i3')} ON ${table('task_kernel_tasks')}(project_id, purpose, primary_domain)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_operations')} (
      actor_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      task_id ${id} NOT NULL,
      request ${json} NOT NULL,
      receipt ${json} NOT NULL,
      PRIMARY KEY (actor_id, operation_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_sync_jobs')} (
      job_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      subject ${id} NOT NULL,
      connection_id ${id} NOT NULL,
      connection_revision integer NOT NULL,
      repository_id ${text} NOT NULL,
      repository_binding ${json} NOT NULL,
      instance ${id} NOT NULL,
      page integer NOT NULL DEFAULT 1,
      item_index integer NOT NULL DEFAULT 0,
      items ${json},
      next_page integer,
      state ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (job_id),
      CHECK ((state IN ('running', 'complete', 'cancelled')))
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_continuation_plans')} (
      actor_id ${id} NOT NULL,
      request_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      task_id ${id} NOT NULL,
      node_id varchar(128),
      link_id ${id} NOT NULL,
      request ${json} NOT NULL,
      plan ${json} NOT NULL,
      context_basis ${json},
      PRIMARY KEY (actor_id, request_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_configuration_types')} (
      id ${id} NOT NULL,
      owner_id ${id} NOT NULL,
      revision integer NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (id),
      CHECK ((revision > 0))
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_configuration_applications')} (
      scope_kind ${id} NOT NULL,
      scope_id ${id} NOT NULL,
      revision integer NOT NULL,
      inherited boolean NOT NULL DEFAULT false,
      actor_id ${id} NOT NULL,
      updated_at varchar(32) NOT NULL DEFAULT (${clock}),
      CHECK (((scope_kind = 'project') OR (NOT inherited))),
      PRIMARY KEY (scope_kind, scope_id),
      CHECK ((revision > 0)),
      CHECK ((scope_kind IN ('team', 'project')))
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_configuration_operations')} (
      actor_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      request ${json} NOT NULL,
      receipt ${json} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (actor_id, operation_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_project_forks')} (
      actor_id ${id} NOT NULL,
      request_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      request ${json} NOT NULL,
      PRIMARY KEY (actor_id, request_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_configuration_project_adoptions')} (
      project_id ${id} NOT NULL,
      legacy_revision integer NOT NULL,
      catalog_digest ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      adopted_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (project_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_session_index_backfill')} (
      project_id ${id} NOT NULL,
      completed_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (project_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_session_index_outbox')} (
      project_id ${id} NOT NULL,
      project_session_id ${id} NOT NULL,
      last_error ${text},
      last_status integer,
      attempts integer NOT NULL DEFAULT 1,
      updated_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (project_id, project_session_id)
      ${mysql ? ',INDEX idx_0 (project_id, updated_at)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_session_index_outbox_i0')} ON ${table('task_session_index_outbox')}(project_id, updated_at)`]),
    `CREATE TABLE IF NOT EXISTS ${table('delivery_origins')} (
      provider ${id} NOT NULL,
      kind ${id} NOT NULL,
      origin_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      task_id varchar(36) NOT NULL,
      operation_id ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      snapshot_digest ${id} NOT NULL,
      snapshot ${json} NOT NULL,
      PRIMARY KEY (provider, project_id, kind, origin_id),
      CONSTRAINT ${table('fk_01')} FOREIGN KEY (task_id) REFERENCES ${table('tasks')}(id),
      UNIQUE (task_id)
      ${mysql ? ",constraint_12 int GENERATED ALWAYS AS (IF((kind = 'legacy-task'),1,NULL)) STORED, UNIQUE (provider, origin_id,constraint_12)" : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS ${table('delivery_origins_i0')} ON ${table('delivery_origins')}(provider, origin_id) WHERE (kind = 'legacy-task')`]),
    `CREATE TABLE IF NOT EXISTS ${table('delivery_operations')} (
      actor_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      task_id varchar(36),
      request_digest ${id} NOT NULL,
      receipt ${json} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (actor_id, project_id, operation_id),
      CONSTRAINT ${table('fk_02')} FOREIGN KEY (task_id) REFERENCES ${table('tasks')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('release_events')} (
      project_id ${id} NOT NULL,
      version_id ${id} NOT NULL,
      revision integer NOT NULL,
      action ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      operation_id ${id} NOT NULL,
      body ${json} NOT NULL,
      at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (project_id, version_id, revision),
      CONSTRAINT ${table('fk_03')} FOREIGN KEY (project_id, version_id) REFERENCES ${table('release_versions')}(project_id, version_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('release_session_associations')} (
      project_id ${id} NOT NULL,
      version_id ${id} NOT NULL,
      association_id ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      target ${json} NOT NULL,
      revision integer NOT NULL,
      attempt_count integer NOT NULL,
      body ${json} NOT NULL,
      updated_at varchar(32) NOT NULL,
      PRIMARY KEY (project_id, version_id, association_id),
      CONSTRAINT ${table('fk_04')} FOREIGN KEY (project_id, version_id) REFERENCES ${table('release_versions')}(project_id, version_id),
      CHECK ((revision > 0))
      ${mysql ? ',INDEX idx_0 (project_id, version_id, actor_id, updated_at DESC)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('release_session_associations_i0')} ON ${table('release_session_associations')}(project_id, version_id, actor_id, updated_at DESC)`]),
    `CREATE TABLE IF NOT EXISTS ${table('mission_work')} (
      work_id varchar(36) NOT NULL,
      mission_id varchar(36) NOT NULL,
      actor_id ${id} NOT NULL,
      revision integer NOT NULL,
      body ${json} NOT NULL,
      CONSTRAINT ${table('fk_05')} FOREIGN KEY (mission_id) REFERENCES ${table('missions')}(id),
      PRIMARY KEY (work_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('mission_origins')} (
      project_id ${id} NOT NULL,
      provider ${id} NOT NULL,
      kind ${id} NOT NULL,
      source_id ${id} NOT NULL,
      mission_id varchar(36) NOT NULL,
      revision integer NOT NULL,
      digest ${id} NOT NULL,
      snapshot ${json} NOT NULL,
      CONSTRAINT ${table('fk_06')} FOREIGN KEY (mission_id) REFERENCES ${table('missions')}(id),
      PRIMARY KEY (project_id, provider, kind, source_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('mission_origin_versions')} (
      mission_id varchar(36) NOT NULL,
      provider ${id} NOT NULL,
      kind ${id} NOT NULL,
      source_id ${id} NOT NULL,
      revision integer NOT NULL,
      digest ${id} NOT NULL,
      snapshot ${json} NOT NULL,
      CONSTRAINT ${table('fk_07')} FOREIGN KEY (mission_id) REFERENCES ${table('missions')}(id),
      PRIMARY KEY (mission_id, provider, kind, source_id, revision)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('mission_resources')} (
      id varchar(36) NOT NULL,
      mission_id varchar(36) NOT NULL,
      revision integer NOT NULL,
      resource ${json} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      CONSTRAINT ${table('fk_08')} FOREIGN KEY (mission_id) REFERENCES ${table('missions')}(id),
      PRIMARY KEY (id)
      ${mysql ? ',INDEX idx_0 (mission_id, id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('mission_resources_i0')} ON ${table('mission_resources')}(mission_id, id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('mission_changes')} (
      seq ${mysql ? 'bigint AUTO_INCREMENT PRIMARY KEY' : 'integer PRIMARY KEY AUTOINCREMENT'},
      mission_id varchar(36) NOT NULL,
      kind ${id} NOT NULL,
      reference ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      CONSTRAINT ${table('fk_09')} FOREIGN KEY (mission_id) REFERENCES ${table('missions')}(id)
      ${mysql ? ',INDEX idx_0 (mission_id, seq)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('mission_changes_i0')} ON ${table('mission_changes')}(mission_id, seq)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_versions')} (
      task_id ${id} NOT NULL,
      kind ${id} NOT NULL,
      revision integer NOT NULL,
      body ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      CHECK ((kind IN ('requirement', 'flow', 'policy', 'template'))),
      PRIMARY KEY (task_id, kind, revision),
      CHECK ((revision > 0)),
      CONSTRAINT ${table('fk_10')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_nodes')} (
      task_id ${id} NOT NULL,
      node_id varchar(128) NOT NULL,
      title ${text} NOT NULL,
      owner_id ${id},
      required boolean NOT NULL,
      active boolean NOT NULL,
      revision integer NOT NULL,
      round_id varchar(128) NOT NULL,
      PRIMARY KEY (task_id, node_id),
      CONSTRAINT ${table('fk_11')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_requests')} (
      task_id ${id} NOT NULL,
      id ${id} NOT NULL,
      kind ${id} NOT NULL,
      node_id varchar(128),
      round_id varchar(128),
      task_revision integer NOT NULL,
      node_revision integer,
      body ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      status ${id} NOT NULL,
      created_sequence bigint NOT NULL DEFAULT 0,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (task_id, id),
      CHECK ((status IN ('pending', 'accepted', 'rejected'))),
      CONSTRAINT ${table('fk_12')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
      ${mysql ? ',INDEX idx_0 (task_id, created_sequence, id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_requests_i0')} ON ${table('task_kernel_requests')}(task_id, created_sequence, id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_decisions')} (
      task_id ${id} NOT NULL,
      id ${id} NOT NULL,
      kind ${id} NOT NULL,
      node_id varchar(128),
      round_id varchar(128),
      cycle integer NOT NULL,
      active boolean NOT NULL DEFAULT true,
      body ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      created_sequence bigint NOT NULL DEFAULT 0,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (task_id, id),
      CONSTRAINT ${table('fk_13')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
      ${mysql ? ",constraint_13 int GENERATED ALWAYS AS (IF(((kind = 'node-complete') AND active),1,NULL)) STORED, UNIQUE (task_id, node_id, round_id,constraint_13)" : ''}
      ${mysql ? ",constraint_14 int GENERATED ALWAYS AS (IF(((kind = 'node-applicability') AND active),1,NULL)) STORED, UNIQUE (task_id, node_id, round_id,constraint_14)" : ''}
      ${mysql ? ",constraint_15 int GENERATED ALWAYS AS (IF((kind = 'task-complete'),1,NULL)) STORED, UNIQUE (task_id, cycle,constraint_15)" : ''}
      ${mysql ? ',INDEX idx_0 (task_id, created_sequence, id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_decisions_i0')} ON ${table('task_kernel_decisions')}(task_id, created_sequence, id)`]),
    ...(mysql ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS ${table('task_kernel_decisions_i1')} ON ${table('task_kernel_decisions')}(task_id, node_id, round_id) WHERE ((kind = 'node-complete') AND active)`]),
    ...(mysql ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS ${table('task_kernel_decisions_i2')} ON ${table('task_kernel_decisions')}(task_id, node_id, round_id) WHERE ((kind = 'node-applicability') AND active)`]),
    ...(mysql ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS ${table('task_kernel_decisions_i3')} ON ${table('task_kernel_decisions')}(task_id, cycle) WHERE (kind = 'task-complete')`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_condition_declarations')} (
      task_id ${id} NOT NULL,
      source_decision_id ${id} NOT NULL,
      output_name ${id} NOT NULL,
      declared_value ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      PRIMARY KEY (task_id, source_decision_id, output_name),
      CONSTRAINT ${table('fk_14')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_change_heads')} (
      task_id ${id} NOT NULL,
      sequence bigint NOT NULL,
      public_sequence bigint NOT NULL DEFAULT 0,
      cursor_secret ${id} NOT NULL,
      PRIMARY KEY (task_id),
      CHECK ((public_sequence >= 0)),
      CHECK ((sequence >= 0)),
      CONSTRAINT ${table('fk_15')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_changes')} (
      task_id ${id} NOT NULL,
      sequence bigint NOT NULL,
      kind ${id} NOT NULL,
      reference ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      visibility ${id} NOT NULL,
      public_sequence bigint,
      CHECK ((((visibility = 'public') AND (public_sequence IS NOT NULL) AND (public_sequence > 0) AND (public_sequence <= sequence)) OR ((visibility = 'member') AND (public_sequence IS NULL)))),
      PRIMARY KEY (task_id, sequence),
      CONSTRAINT ${table('fk_16')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id),
      CHECK ((visibility IN ('public', 'member')))
      ${mysql ? ",constraint_11 int GENERATED ALWAYS AS (IF((visibility = 'public'),1,NULL)) STORED, UNIQUE (task_id, public_sequence,constraint_11)" : ''}
      ${mysql ? ',INDEX idx_1 (task_id, sequence)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS ${table('task_kernel_changes_i0')} ON ${table('task_kernel_changes')}(task_id, public_sequence) WHERE (visibility = 'public')`]),
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_changes_i1')} ON ${table('task_kernel_changes')}(task_id, sequence)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_relations')} (
      project_id ${id} NOT NULL,
      left_task_id ${id} NOT NULL,
      right_task_id ${id} NOT NULL,
      created_by ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      CHECK (((left_task_id) < (right_task_id))),
      CONSTRAINT ${table('fk_17')} FOREIGN KEY (left_task_id) REFERENCES ${table('task_kernel_tasks')}(id),
      PRIMARY KEY (project_id, left_task_id, right_task_id),
      CONSTRAINT ${table('fk_18')} FOREIGN KEY (right_task_id) REFERENCES ${table('task_kernel_tasks')}(id)
      ${mysql ? ',INDEX idx_0 (project_id, right_task_id, left_task_id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_relations_i0')} ON ${table('task_kernel_relations')}(project_id, right_task_id, left_task_id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_source_links')} (
      project_id ${id} NOT NULL,
      task_id ${id} NOT NULL,
      link_id ${id} NOT NULL,
      document ${json} NOT NULL,
      PRIMARY KEY (task_id, link_id),
      CONSTRAINT ${table('fk_19')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
      ${mysql ? ',INDEX idx_0 (project_id, task_id, link_id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_source_links_i0')} ON ${table('task_kernel_source_links')}(project_id, task_id, link_id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_sync_origins')} (
      project_id ${id} NOT NULL,
      source_key ${id} NOT NULL,
      task_id ${id} NOT NULL,
      latest_digest ${id} NOT NULL,
      latest_external_version ${text} NOT NULL,
      historical boolean NOT NULL,
      PRIMARY KEY (project_id, source_key),
      CONSTRAINT ${table('fk_20')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id),
      UNIQUE (task_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_material_versions')} (
      task_id ${id} NOT NULL,
      material_id varchar(128) NOT NULL,
      version integer NOT NULL,
      body ${json} NOT NULL,
      state ${id} NOT NULL,
      object_key ${text},
      change_tag ${text},
      created_by ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      published_at varchar(32),
      removed_at varchar(32),
      removed_by ${id},
      PRIMARY KEY (task_id, material_id, version),
      CHECK ((state IN ('upload-pending', 'ready', 'published'))),
      CONSTRAINT ${table('fk_21')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id),
      CHECK ((version > 0))
      ${mysql ? ',INDEX idx_0 (task_id, material_id, version)' : ''}
      ${mysql ? ',INDEX idx_1 (task_id, material_id, version)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_material_versions_i0')} ON ${table('task_kernel_material_versions')}(task_id, material_id, version)`]),
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_material_versions_i1')} ON ${table('task_kernel_material_versions')}(task_id, material_id, version)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_sync_job_items')} (
      job_id ${id} NOT NULL,
      source_key ${id} NOT NULL,
      task_id ${id} NOT NULL,
      effect ${id} NOT NULL,
      CHECK ((effect IN ('created', 'updated', 'unchanged'))),
      CONSTRAINT ${table('fk_22')} FOREIGN KEY (job_id) REFERENCES ${table('task_sync_jobs')}(job_id),
      PRIMARY KEY (job_id, source_key),
      CONSTRAINT ${table('fk_23')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_sync_item_leases')} (
      project_id ${id} NOT NULL,
      source_key ${id} NOT NULL,
      job_id ${id} NOT NULL,
      lease_id ${id} NOT NULL,
      expires_at varchar(32) NOT NULL,
      CONSTRAINT ${table('fk_24')} FOREIGN KEY (job_id) REFERENCES ${table('task_sync_jobs')}(job_id),
      PRIMARY KEY (project_id, source_key)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_configuration_type_versions')} (
      type_id ${id} NOT NULL,
      revision integer NOT NULL,
      name ${text} NOT NULL,
      description ${text} NOT NULL,
      template_ref ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (type_id, revision),
      CHECK ((revision > 0)),
      CONSTRAINT ${table('fk_25')} FOREIGN KEY (type_id) REFERENCES ${table('task_configuration_types')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('mission_work_requests')} (
      project_id ${id} NOT NULL,
      actor_id ${id} NOT NULL,
      request_id ${id} NOT NULL,
      work_id varchar(36) NOT NULL,
      PRIMARY KEY (project_id, actor_id, request_id),
      CONSTRAINT ${table('fk_26')} FOREIGN KEY (work_id) REFERENCES ${table('mission_work')}(work_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('mission_resource_versions')} (
      resource_id varchar(36) NOT NULL,
      version integer NOT NULL,
      digest ${id} NOT NULL,
      body ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      PRIMARY KEY (resource_id, version),
      CONSTRAINT ${table('fk_27')} FOREIGN KEY (resource_id) REFERENCES ${table('mission_resources')}(id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_rounds')} (
      task_id ${id} NOT NULL,
      node_id varchar(128) NOT NULL,
      round_id varchar(128) NOT NULL,
      round_no integer NOT NULL,
      cycle integer NOT NULL,
      state ${id} NOT NULL,
      decision_id ${id},
      applicability_decision_id ${id},
      previous_state ${id},
      reason ${text} NOT NULL,
      PRIMARY KEY (task_id, node_id, round_id),
      CHECK ((previous_state IN ('pending', 'in-progress', 'recheck'))),
      CHECK ((state IN ('pending', 'in-progress', 'recheck', 'completed', 'not-applicable'))),
      CONSTRAINT ${table('fk_28')} FOREIGN KEY (task_id, node_id) REFERENCES ${table('task_kernel_nodes')}(task_id, node_id),
      UNIQUE (task_id, node_id, round_no)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_sync_versions')} (
      project_id ${id} NOT NULL,
      source_key ${id} NOT NULL,
      digest ${id} NOT NULL,
      observation ${json} NOT NULL,
      PRIMARY KEY (project_id, source_key, digest),
      CONSTRAINT ${table('fk_29')} FOREIGN KEY (project_id, source_key) REFERENCES ${table('task_kernel_sync_origins')}(project_id, source_key)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_configuration_application_entries')} (
      scope_kind ${id} NOT NULL,
      scope_id ${id} NOT NULL,
      type_id ${id} NOT NULL,
      type_revision integer NOT NULL,
      template_ref ${json} NOT NULL,
      CONSTRAINT ${table('fk_30')} FOREIGN KEY (type_id, type_revision) REFERENCES ${table('task_configuration_type_versions')}(type_id, revision),
      PRIMARY KEY (scope_kind, scope_id, type_id),
      CONSTRAINT ${table('fk_31')} FOREIGN KEY (scope_kind, scope_id) REFERENCES ${table('task_configuration_applications')}(scope_kind, scope_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_content')} (
      task_id ${id} NOT NULL,
      id ${id} NOT NULL,
      kind ${id} NOT NULL,
      node_id varchar(128),
      round_id varchar(128),
      body ${json} NOT NULL,
      actor_id ${id} NOT NULL,
      requirement_revision integer,
      flow_revision integer,
      change_sequence bigint NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      CHECK ((kind IN ('progress', 'result'))),
      PRIMARY KEY (task_id, kind, id),
      CHECK ((((kind = 'progress') AND (node_id IS NULL) AND (round_id IS NULL) AND (requirement_revision IS NULL) AND (flow_revision IS NULL)) OR ((node_id IS NOT NULL) AND (round_id IS NOT NULL) AND (requirement_revision IS NOT NULL) AND (flow_revision IS NOT NULL)))),
      CONSTRAINT ${table('fk_32')} FOREIGN KEY (task_id) REFERENCES ${table('task_kernel_tasks')}(id),
      CONSTRAINT ${table('fk_33')} FOREIGN KEY (task_id, node_id, round_id) REFERENCES ${table('task_kernel_rounds')}(task_id, node_id, round_id)
      ${mysql ? ',INDEX idx_0 (task_id, kind, change_sequence, id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_content_i0')} ON ${table('task_kernel_content')}(task_id, kind, change_sequence, id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_session_links')} (
      link_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      task_id ${id} NOT NULL,
      node_id varchar(128),
      round_id varchar(128),
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      detached_at varchar(32),
      project_session_id ${id} NOT NULL,
      PRIMARY KEY (link_id),
      CONSTRAINT ${table('fk_34')} FOREIGN KEY (task_id, node_id, round_id) REFERENCES ${table('task_kernel_rounds')}(task_id, node_id, round_id),
      CHECK (((node_id IS NULL) = (round_id IS NULL)))
      ${mysql ? ',INDEX idx_0 (project_id, task_id, node_id, link_id)' : ''}
      ${mysql ? ',INDEX idx_1 (project_id, project_session_id)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_session_links_i0')} ON ${table('task_session_links')}(project_id, task_id, node_id, link_id)`]),
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_session_links_i1')} ON ${table('task_session_links')}(project_id, project_session_id)`]),
    `CREATE TABLE IF NOT EXISTS ${table('task_session_preparations')} (
      actor_id ${id} NOT NULL,
      request_id ${id} NOT NULL,
      project_id ${id} NOT NULL,
      task_id ${id} NOT NULL,
      node_id varchar(128),
      round_id varchar(128),
      link_id ${id} NOT NULL,
      request ${json} NOT NULL,
      CHECK (((node_id IS NULL) = (round_id IS NULL))),
      PRIMARY KEY (actor_id, request_id),
      CONSTRAINT ${table('fk_35')} FOREIGN KEY (task_id, node_id, round_id) REFERENCES ${table('task_kernel_rounds')}(task_id, node_id, round_id)
    )${options}`,
    `CREATE TABLE IF NOT EXISTS ${table('task_kernel_material_links')} (
      task_id ${id} NOT NULL,
      link_id ${id} NOT NULL,
      material_id varchar(128) NOT NULL,
      version integer NOT NULL,
      node_id varchar(128) NOT NULL,
      round_id varchar(128) NOT NULL,
      result_id varchar(128),
      created_by ${id} NOT NULL,
      created_at varchar(32) NOT NULL DEFAULT (${clock}),
      deliverable_key varchar(128),
      is_current boolean NOT NULL DEFAULT false,
      PRIMARY KEY (task_id, link_id),
      CONSTRAINT ${table('fk_36')} FOREIGN KEY (task_id, material_id, version) REFERENCES ${table('task_kernel_material_versions')}(task_id, material_id, version),
      CONSTRAINT ${table('fk_37')} FOREIGN KEY (task_id, node_id, round_id) REFERENCES ${table('task_kernel_rounds')}(task_id, node_id, round_id)
      ${mysql ? ",current_identity binary(32) GENERATED ALWAYS AS (IF(is_current,UNHEX(SHA2(CAST(JSON_ARRAY(task_id,node_id,round_id,result_id,deliverable_key,material_id) AS CHAR),256)),NULL)) STORED, UNIQUE(current_identity)" : ''}
      ${mysql ? ',INDEX idx_0 (task_id, node_id, material_id, version)' : ''}
      ${mysql ? ',INDEX idx_1 (task_id, node_id, round_id, deliverable_key)' : ''}
    )${options}`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_material_links_i0')} ON ${table('task_kernel_material_links')}(task_id, node_id, material_id, version)`]),
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${table('task_kernel_material_links_i1')} ON ${table('task_kernel_material_links')}(task_id, node_id, round_id, deliverable_key)`]),
    ...(mysql ? [] : [`CREATE UNIQUE INDEX IF NOT EXISTS ${table('task_kernel_material_links_i2')} ON ${table('task_kernel_material_links')}(task_id,COALESCE(node_id,''),COALESCE(round_id,''),COALESCE(result_id,''),COALESCE(deliverable_key,''),material_id) WHERE is_current`]),
  ]
  for (const sql of ddl) await db.query(sql)
  await db.query(`INSERT INTO ${ledger}(version) VALUES (?)`,[version])
  return [version]
}
