// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const taskKernelMigration = {
  version: '0014_task_kernel',
  statements: [
    `CREATE TABLE task_kernel_tasks (
      id text PRIMARY KEY, project_id text NOT NULL, display_key text NOT NULL DEFAULT ('T-' || gen_random_uuid()::text), title text NOT NULL, owner_id text,
      purpose text NOT NULL DEFAULT 'ordinary' CHECK (purpose IN ('ordinary','template-trial')), type_key text NOT NULL DEFAULT 'default', template_ref jsonb,
      revision integer NOT NULL CHECK (revision > 0), requirement_revision integer NOT NULL,
      flow_revision integer NOT NULL, cycle integer NOT NULL CHECK (cycle > 0),
      status text NOT NULL CHECK (status IN ('not-started','in-progress','completed','cancelled')),
      started boolean NOT NULL, active_decision_id text, created_by text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(project_id,display_key), CHECK (purpose<>'template-trial' OR template_ref IS NOT NULL)
    )`,
    `CREATE INDEX task_kernel_project_page ON task_kernel_tasks(project_id, purpose, id)`,
    `CREATE TABLE task_kernel_versions (
      task_id text NOT NULL REFERENCES task_kernel_tasks(id), kind text NOT NULL CHECK (kind IN ('requirement','flow','policy','template')),
      revision integer NOT NULL CHECK (revision > 0), body jsonb NOT NULL, actor_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(task_id,kind,revision)
    )`,
    `CREATE TABLE task_kernel_nodes (
      task_id text NOT NULL REFERENCES task_kernel_tasks(id), node_id text NOT NULL, title text NOT NULL,
      owner_id text, required boolean NOT NULL, active boolean NOT NULL, revision integer NOT NULL,
      round_id text NOT NULL, PRIMARY KEY(task_id,node_id)
    )`,
    `CREATE TABLE task_kernel_rounds (
      task_id text NOT NULL, node_id text NOT NULL, round_id text NOT NULL, round_no integer NOT NULL,
      cycle integer NOT NULL, state text NOT NULL CHECK (state IN ('pending','in-progress','recheck','completed','not-applicable')),
      decision_id text, applicability_decision_id text, previous_state text CHECK (previous_state IN ('pending','in-progress','recheck')),
      reason text NOT NULL, PRIMARY KEY(task_id,node_id,round_id),
      UNIQUE(task_id,node_id,round_no), FOREIGN KEY(task_id,node_id) REFERENCES task_kernel_nodes(task_id,node_id)
    )`,
    `CREATE TABLE task_kernel_content (
      task_id text NOT NULL REFERENCES task_kernel_tasks(id), id text NOT NULL, kind text NOT NULL CHECK (kind IN ('progress','result')),
      node_id text NOT NULL, round_id text NOT NULL, body jsonb NOT NULL, actor_id text NOT NULL,
      requirement_revision integer NOT NULL, flow_revision integer NOT NULL, change_sequence bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(task_id,kind,id), FOREIGN KEY(task_id,node_id,round_id) REFERENCES task_kernel_rounds(task_id,node_id,round_id)
    )`,
    `CREATE INDEX task_kernel_content_page ON task_kernel_content(task_id,kind,change_sequence,id)`,
    `CREATE TABLE task_kernel_requests (
      task_id text NOT NULL REFERENCES task_kernel_tasks(id), id text NOT NULL, kind text NOT NULL,
      node_id text, round_id text, task_revision integer NOT NULL, node_revision integer,
      body jsonb NOT NULL, actor_id text NOT NULL, status text NOT NULL CHECK (status IN ('pending','accepted','rejected')),
      created_sequence bigint NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(task_id,id)
    )`,
    `CREATE TABLE task_kernel_decisions (
      task_id text NOT NULL REFERENCES task_kernel_tasks(id), id text NOT NULL, kind text NOT NULL,
      node_id text, round_id text, cycle integer NOT NULL, active boolean NOT NULL DEFAULT true,
      body jsonb NOT NULL, actor_id text NOT NULL, created_sequence bigint NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(task_id,id)
    )`,
    `CREATE INDEX task_kernel_requests_page ON task_kernel_requests(task_id,created_sequence,id)`,
    `CREATE INDEX task_kernel_decisions_page ON task_kernel_decisions(task_id,created_sequence,id)`,
    `CREATE UNIQUE INDEX task_kernel_one_active_completion ON task_kernel_decisions(task_id,node_id,round_id) WHERE kind='node-complete' AND active`,
    `CREATE UNIQUE INDEX task_kernel_one_active_applicability ON task_kernel_decisions(task_id,node_id,round_id) WHERE kind='node-applicability' AND active`,
    `CREATE UNIQUE INDEX task_kernel_one_task_completion ON task_kernel_decisions(task_id,cycle) WHERE kind='task-complete'`,
    `CREATE TABLE task_kernel_condition_declarations (
      task_id text NOT NULL REFERENCES task_kernel_tasks(id), source_decision_id text NOT NULL, output_name text NOT NULL,
      declared_value jsonb NOT NULL, actor_id text NOT NULL, PRIMARY KEY(task_id,source_decision_id,output_name)
    )`,
    `CREATE TABLE task_kernel_change_heads (task_id text PRIMARY KEY REFERENCES task_kernel_tasks(id), sequence bigint NOT NULL CHECK(sequence >= 0), public_sequence bigint NOT NULL DEFAULT 0 CHECK(public_sequence >= 0), cursor_secret text NOT NULL DEFAULT (gen_random_uuid()::text || gen_random_uuid()::text))`,
    `CREATE TABLE task_kernel_changes (
      task_id text NOT NULL REFERENCES task_kernel_tasks(id), sequence bigint NOT NULL, kind text NOT NULL,
      reference jsonb NOT NULL, actor_id text NOT NULL, visibility text NOT NULL CHECK (visibility IN ('public','member')), public_sequence bigint,
      PRIMARY KEY(task_id,sequence), CHECK ((visibility='public' AND public_sequence IS NOT NULL AND public_sequence>0 AND public_sequence<=sequence) OR (visibility='member' AND public_sequence IS NULL))
    )`,
    `CREATE UNIQUE INDEX task_kernel_public_changes_page ON task_kernel_changes(task_id,public_sequence) WHERE visibility='public'`,
    `CREATE INDEX task_kernel_public_changes_scan ON task_kernel_changes(task_id,sequence) WHERE visibility='public'`,
    `CREATE TABLE task_kernel_operations (
      actor_id text NOT NULL, operation_id text NOT NULL, project_id text NOT NULL, task_id text NOT NULL,
      request jsonb NOT NULL, receipt jsonb NOT NULL, PRIMARY KEY(actor_id,operation_id)
    )`,
  ],
} as const

export const taskProgressMigration = {
  version: '0021_task_progress_scope',
  statements: [
    `ALTER TABLE task_kernel_content ALTER COLUMN node_id DROP NOT NULL`,
    `ALTER TABLE task_kernel_content ALTER COLUMN round_id DROP NOT NULL`,
    `ALTER TABLE task_kernel_content ALTER COLUMN requirement_revision DROP NOT NULL`,
    `ALTER TABLE task_kernel_content ALTER COLUMN flow_revision DROP NOT NULL`,
    `ALTER TABLE task_kernel_content ADD CONSTRAINT task_kernel_content_scope CHECK (
      (kind = 'progress' AND node_id IS NULL AND round_id IS NULL AND requirement_revision IS NULL AND flow_revision IS NULL) OR
      (node_id IS NOT NULL AND round_id IS NOT NULL AND requirement_revision IS NOT NULL AND flow_revision IS NOT NULL))`,
  ],
} as const

export const taskTypeChangeMigration = {
  version: '0024_task_type_change',
  statements: [
    'ALTER TABLE task_kernel_tasks ADD COLUMN policy_revision integer NOT NULL DEFAULT 1 CHECK (policy_revision > 0)',
    'ALTER TABLE task_kernel_tasks ADD COLUMN adopted_template_revision integer NOT NULL DEFAULT 1 CHECK (adopted_template_revision > 0)',
  ],
} as const

export const taskManagementV1Migration = {
  version: '0033_task_management_v1',
  statements: [
    `ALTER TABLE task_kernel_tasks ADD COLUMN priority text CHECK (priority IN ('p0','p1','p2','p3'))`,
    `ALTER TABLE task_kernel_tasks ADD COLUMN delivery_date text CHECK (delivery_date ~ '^\\d{4}-\\d{2}-\\d{2}$')`,
    `ALTER TABLE task_kernel_tasks ADD COLUMN labels text[] NOT NULL DEFAULT '{}'`,
    `ALTER TABLE task_kernel_tasks ADD COLUMN external_source jsonb`,
    `CREATE INDEX task_kernel_tasks_labels_gin ON task_kernel_tasks USING GIN (labels)`,
    `CREATE INDEX task_kernel_tasks_source_provider ON task_kernel_tasks(project_id, purpose, (external_source->>'providerId')) WHERE external_source IS NOT NULL`,
    `CREATE UNIQUE INDEX task_kernel_tasks_source_identity ON task_kernel_tasks(project_id, (external_source->>'identityKey')) WHERE external_source IS NOT NULL`,
    `CREATE INDEX task_kernel_tasks_source_facets_gin ON task_kernel_tasks USING GIN ((external_source->'facets')) WHERE external_source IS NOT NULL`,
  ],
} as const

export const taskDomainBindingMigration = {
  version: '0034_task_domain_binding',
  statements: [
    `ALTER TABLE task_kernel_tasks ADD COLUMN IF NOT EXISTS primary_domain text`,
    `ALTER TABLE task_kernel_tasks ADD COLUMN IF NOT EXISTS related_domains jsonb NOT NULL DEFAULT '[]'::jsonb`,
    `CREATE INDEX IF NOT EXISTS task_kernel_tasks_primary_domain ON task_kernel_tasks(project_id, purpose, primary_domain) WHERE primary_domain IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS task_kernel_tasks_related_domains_gin ON task_kernel_tasks USING GIN (related_domains)`,
  ],
} as const

export const taskIdDisplayKeyMigration = {
  version: '0037_task_id_unified_display_key',
  statements: [
    `UPDATE task_kernel_tasks SET display_key = id WHERE display_key IS DISTINCT FROM id`,
    `ALTER TABLE task_kernel_tasks ALTER COLUMN display_key DROP DEFAULT`,
    `ALTER TABLE task_kernel_tasks ALTER COLUMN display_key DROP NOT NULL`,
  ],
} as const
