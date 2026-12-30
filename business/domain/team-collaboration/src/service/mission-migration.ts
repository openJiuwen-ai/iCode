// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const missionMigration = {
  version: '0012_mission_resources',
  statements: [
    `CREATE TABLE missions (
      id uuid PRIMARY KEY, project_id text NOT NULL, revision integer NOT NULL CHECK(revision>0),
      mission jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX missions_project_page ON missions(project_id, id)`,
    `CREATE TABLE mission_work (
      work_id uuid PRIMARY KEY, mission_id uuid NOT NULL REFERENCES missions(id), actor_id text NOT NULL,
      revision integer NOT NULL, body jsonb NOT NULL
    )`,
    `CREATE TABLE mission_work_requests (
      project_id text NOT NULL,actor_id text NOT NULL,request_id text NOT NULL,work_id uuid NOT NULL REFERENCES mission_work(work_id),
      PRIMARY KEY(project_id,actor_id,request_id)
    )`,
    `CREATE TABLE mission_origins (
      project_id text NOT NULL, provider text NOT NULL, kind text NOT NULL, source_id text NOT NULL,
      mission_id uuid NOT NULL REFERENCES missions(id), revision integer NOT NULL, digest text NOT NULL, snapshot jsonb NOT NULL,
      PRIMARY KEY(project_id,provider,kind,source_id)
    )`,
    `CREATE TABLE mission_origin_versions (
      mission_id uuid NOT NULL REFERENCES missions(id), provider text NOT NULL, kind text NOT NULL, source_id text NOT NULL,
      revision integer NOT NULL,digest text NOT NULL,snapshot jsonb NOT NULL,
      PRIMARY KEY(mission_id,provider,kind,source_id,revision)
    )`,
    `CREATE TABLE mission_types (
      project_id text NOT NULL, kind text NOT NULL, id text NOT NULL, version text NOT NULL,
      digest text NOT NULL, definition jsonb NOT NULL, PRIMARY KEY(project_id,kind,id,version)
    )`,
    `CREATE TABLE mission_resources (
      id uuid PRIMARY KEY, mission_id uuid NOT NULL REFERENCES missions(id), revision integer NOT NULL,
      resource jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX mission_resources_page ON mission_resources(mission_id,id)`,
    `CREATE TABLE mission_resource_versions (
      resource_id uuid NOT NULL REFERENCES mission_resources(id), version integer NOT NULL,
      digest text NOT NULL, body jsonb NOT NULL, actor_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(resource_id,version)
    )`,
    `CREATE TABLE mission_changes (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, mission_id uuid NOT NULL REFERENCES missions(id),
      kind text NOT NULL, reference jsonb NOT NULL, actor_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX mission_changes_page ON mission_changes(mission_id,seq)`,
    `CREATE TABLE mission_operations (
      actor_id text NOT NULL, project_id text NOT NULL, operation_id text NOT NULL,
      digest text NOT NULL, result jsonb NOT NULL, PRIMARY KEY(actor_id,project_id,operation_id)
    )`,
  ],
}

export const projectWorkMigration={version:'0013_project_stage_work',statements:[
  `CREATE TABLE project_works(project_id text NOT NULL,id uuid NOT NULL,actor_id text NOT NULL,data jsonb NOT NULL,PRIMARY KEY(project_id,id))`,
  `CREATE TABLE project_work_operations(project_id text NOT NULL,actor_id text NOT NULL,operation_id text NOT NULL,digest text NOT NULL,result jsonb NOT NULL,PRIMARY KEY(project_id,actor_id,operation_id))`,
  `CREATE TABLE project_work_requests(actor_id text NOT NULL,binding_digest text NOT NULL,node_id text NOT NULL,request_id text NOT NULL,project_id text NOT NULL,work_id uuid NOT NULL,PRIMARY KEY(actor_id,binding_digest,node_id,request_id))`,
]}
