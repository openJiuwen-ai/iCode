// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const releaseMigration = {
  version: 'f_0001_release_versions',
  statements: [
    `CREATE TABLE release_versions (
      project_id text NOT NULL, version_id text NOT NULL, revision integer NOT NULL CHECK (revision > 0),
      body jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(project_id, version_id)
    )`,
    `CREATE TABLE release_operations (
      project_id text NOT NULL, actor_id text NOT NULL, operation_id text NOT NULL,
      request jsonb NOT NULL, result jsonb NOT NULL, at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(project_id, actor_id, operation_id)
    )`,
    `CREATE TABLE release_events (
      project_id text NOT NULL, version_id text NOT NULL, revision integer NOT NULL,
      action text NOT NULL, actor_id text NOT NULL, operation_id text NOT NULL,
      body jsonb NOT NULL, at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(project_id, version_id, revision),
      FOREIGN KEY(project_id, version_id) REFERENCES release_versions(project_id, version_id)
    )`,
  ],
} as const

export const releaseAssociationMigration = {
  version: 'f_0002_release_session_associations',
  statements: [
    `CREATE TABLE release_session_associations (
      project_id text NOT NULL, version_id text NOT NULL, association_id text NOT NULL, actor_id text NOT NULL,
      target jsonb NOT NULL, revision integer NOT NULL CHECK(revision > 0), attempt_count integer NOT NULL,
      body jsonb NOT NULL, updated_at timestamptz NOT NULL,
      PRIMARY KEY(project_id,version_id,association_id),
      FOREIGN KEY(project_id,version_id) REFERENCES release_versions(project_id,version_id)
    )`,
    `CREATE INDEX release_session_actor_version ON release_session_associations(project_id,version_id,actor_id,updated_at DESC)`,
    `CREATE TABLE release_session_requests (
      project_id text NOT NULL, actor_id text NOT NULL, request_id text NOT NULL, association_id text NOT NULL,
      PRIMARY KEY(project_id,actor_id,request_id)
    )`,
  ],
} as const
