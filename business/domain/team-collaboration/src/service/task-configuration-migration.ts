// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const taskConfigurationMigration = {
  version: '0023_task_configuration',
  statements: [
    `ALTER TABLE task_kernel_tasks ADD COLUMN type_name text NOT NULL DEFAULT '普通任务'`,
    `UPDATE task_kernel_tasks SET type_name = CASE type_key WHEN 'default' THEN '普通任务' WHEN 'feature' THEN '功能开发' WHEN 'analysis' THEN '需求分析' WHEN 'bug' THEN '问题修复' ELSE type_key END`,
    `CREATE TABLE task_configuration_types (
      id text PRIMARY KEY, owner_id text NOT NULL, revision integer NOT NULL CHECK (revision > 0),
      created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE TABLE task_configuration_type_versions (
      type_id text NOT NULL REFERENCES task_configuration_types(id), revision integer NOT NULL CHECK (revision > 0),
      name text NOT NULL, description text NOT NULL, template_ref jsonb NOT NULL,
      actor_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(type_id,revision)
    )`,
    `CREATE TABLE task_configuration_applications (
      scope_kind text NOT NULL CHECK (scope_kind IN ('team','project')), scope_id text NOT NULL,
      revision integer NOT NULL CHECK (revision > 0), inherited boolean NOT NULL DEFAULT false,
      actor_id text NOT NULL, CHECK (scope_kind = 'project' OR NOT inherited),
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(scope_kind,scope_id)
    )`,
    `CREATE TABLE task_configuration_application_entries (
      scope_kind text NOT NULL, scope_id text NOT NULL, type_id text NOT NULL, type_revision integer NOT NULL,
      template_ref jsonb NOT NULL, PRIMARY KEY(scope_kind,scope_id,type_id),
      FOREIGN KEY(scope_kind,scope_id) REFERENCES task_configuration_applications(scope_kind,scope_id),
      FOREIGN KEY(type_id,type_revision) REFERENCES task_configuration_type_versions(type_id,revision)
    )`,
    `CREATE TABLE task_configuration_operations (
      actor_id text NOT NULL, operation_id text NOT NULL, request jsonb NOT NULL, receipt jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(actor_id,operation_id)
    )`,
  ],
} as const

export const projectTemplateAdoptionMigration = {
  version: '0031_project_template_adoption',
  statements: [
    `CREATE TABLE task_configuration_project_adoptions (project_id text PRIMARY KEY, legacy_revision integer NOT NULL, catalog_digest text NOT NULL, actor_id text NOT NULL, operation_id text NOT NULL, adopted_at timestamptz NOT NULL DEFAULT now())`,
  ],
} as const
