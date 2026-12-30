// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'

export function initialTables(db: PluginDatabase) {
  const table = (name: string) => tableName(db, name)
  const mysql = db.dialect === 'mysql'
  const jsonLength = mysql ? 'json_length' : 'json_array_length'
  const defaultArray = mysql ? '(json_array())' : "'[]'"
  const tables = [
    `CREATE TABLE IF NOT EXISTS ${table('users')} (
     id char(36) PRIMARY KEY,
     username varchar(64) NOT NULL CHECK (${mysql ? "REGEXP_LIKE(username, '^[A-Za-z0-9_.-]{3,64}$', 'c')" : "length(username) BETWEEN 3 AND 64 AND username NOT GLOB '*[^A-Za-z0-9_.-]*'"}),
     password_salt char(32),
     password_hash char(64) CHECK (password_hash IS NULL OR length(password_hash) = 64),
     external_id varchar(128) UNIQUE CHECK (external_id IS NULL OR length(external_id) >= 3),
     created_at bigint NOT NULL,
     avatar json,
     profile json,
     profile_confirmed_at bigint,
     profile_name_source varchar(16) CHECK (profile_name_source IN ('enterprise','user')),
     username_lower varchar(64) GENERATED ALWAYS AS (lower(username)) STORED UNIQUE,
     CHECK ((password_salt IS NOT NULL AND password_hash IS NOT NULL AND external_id IS NULL)
       OR (password_salt IS NULL AND password_hash IS NULL AND external_id IS NOT NULL))
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('sessions')} (
     access_hash char(64) PRIMARY KEY,
     refresh_hash char(64) NOT NULL UNIQUE,
     user_id char(36) NOT NULL,
     access_expires_at bigint NOT NULL,
     refresh_expires_at bigint NOT NULL,
     FOREIGN KEY (user_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE
     ${mysql ? ', INDEX sessions_user (user_id)' : ''}
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('session_rotations')} (
     previous_refresh_hash char(64) PRIMARY KEY,
     operation_id char(36) NOT NULL UNIQUE,
     next_access_hash char(64) NOT NULL UNIQUE,
     expires_at bigint NOT NULL,
     FOREIGN KEY (next_access_hash) REFERENCES ${table('sessions')}(access_hash) ON DELETE CASCADE
     ${mysql ? ', INDEX session_rotations_expiry (expires_at)' : ''}
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('device_claims')} (
     user_id char(36) PRIMARY KEY,
     node_id char(36) NOT NULL,
     claim_hash char(64) NOT NULL,
     expires_at bigint NOT NULL,
     FOREIGN KEY (user_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE
     ${mysql ? ', INDEX device_claims_lookup (node_id, claim_hash)' : ''}
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('account_commits')} (
     id char(36) PRIMARY KEY,
     operation_id varchar(128) NOT NULL,
     action text NOT NULL CHECK (action IN ('register', 'login', 'refresh', 'logout', 'issue-device-claim', 'provision')),
     actor_id char(36) NOT NULL,
     node_id char(36),
     revision bigint NOT NULL UNIQUE,
     version varchar(128) NOT NULL,
     committed_at bigint NOT NULL,
     target_user_id char(36),
     CHECK ((action = 'issue-device-claim') = (node_id IS NOT NULL)),
     FOREIGN KEY (actor_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE,
     FOREIGN KEY (target_user_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('oauth_login_config')} (
     singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton=true),
     name varchar(64) NOT NULL,
     client_id varchar(256) NOT NULL,
     authorize_url text NOT NULL,
     exchange_url text NOT NULL,
     userinfo_url text NOT NULL,
     userinfo_method text NOT NULL CHECK (userinfo_method IN ('get', 'post')),
     callback_host text CHECK (callback_host IS NULL OR callback_host IN ('127.0.0.1', 'localhost')),
     scope text,
     subject_claims json NOT NULL CHECK (${jsonLength}(subject_claims) BETWEEN 1 AND 8),
     display_name_claims json NOT NULL CHECK (${jsonLength}(display_name_claims) <= 8),
     employee_number_claim text,
     department_claim text
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('api_tokens')} (
     id char(36) PRIMARY KEY,
     user_id char(36) NOT NULL,
     name varchar(128) NOT NULL,
     token_prefix varchar(16) NOT NULL,
     token_hash char(64) NOT NULL UNIQUE,
     project_id varchar(128) NOT NULL,
     scopes json NOT NULL CHECK (${jsonLength}(scopes) >= 1),
     expires_at bigint NOT NULL,
     revoked_at bigint,
     last_used_at bigint,
     created_at bigint NOT NULL,
     FOREIGN KEY (user_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE
     ${mysql ? ', INDEX api_tokens_user_project (user_id, project_id), INDEX api_tokens_project_created (project_id, created_at DESC, id DESC), INDEX api_tokens_expires_at (expires_at)' : ''}
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('enterprise_identity')} (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton=true), revision integer NOT NULL, config json, administrators json NOT NULL DEFAULT ${defaultArray}
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('enterprise_config_operations')} (actor_id char(36) NOT NULL, operation_id char(36) NOT NULL, request_hash text NOT NULL, revision integer NOT NULL, PRIMARY KEY(actor_id, operation_id)
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('employee_profiles')} (user_id char(36) PRIMARY KEY, enterprise_id varchar(255) NOT NULL, source_id varchar(128) NOT NULL, subject varchar(255) NOT NULL, employee_number varchar(255), display_name text, department text, authenticated_at bigint, UNIQUE(enterprise_id,source_id,subject), UNIQUE(enterprise_id,employee_number),
     FOREIGN KEY (user_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('profile_changes')} (
    id char(36) PRIMARY KEY,
    user_id char(36) NOT NULL,
    actor_id char(36) NOT NULL,
    source text NOT NULL CHECK (source IN ('first-confirm','user-edit','enterprise-sync')),
    changes json NOT NULL,
    changed_at bigint NOT NULL,
     FOREIGN KEY (user_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE,
     FOREIGN KEY (actor_id) REFERENCES ${table('users')}(id) ON DELETE CASCADE
     ${mysql ? ', INDEX profile_changes_user (user_id, changed_at)' : ''}
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
  ]
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('sessions_user')} ON ${table('sessions')} (user_id)`)
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('session_rotations_expiry')} ON ${table('session_rotations')} (expires_at)`)
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('device_claims_lookup')} ON ${table('device_claims')} (node_id, claim_hash)`)
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('api_tokens_user_project')} ON ${table('api_tokens')} (user_id, project_id)`)
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('api_tokens_project_created')} ON ${table('api_tokens')} (project_id, created_at DESC, id DESC)`)
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('api_tokens_expires_at')} ON ${table('api_tokens')} (expires_at)`)
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('profile_changes_user')} ON ${table('profile_changes')} (user_id, changed_at)`)
  tables.push(`INSERT INTO ${table('enterprise_identity')} (singleton, revision) VALUES(true,0) ${mysql ? 'ON DUPLICATE KEY UPDATE singleton=true' : 'ON CONFLICT(singleton) DO NOTHING'}`)
  return tables
}
