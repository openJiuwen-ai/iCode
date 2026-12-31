// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase, PluginDatabaseTransaction as Tx, PluginQueryResult } from '@icode-teams/plugin-sdk/host'
import { tableName, params, decodeJson } from '@icode-teams/plugin-sdk/host'

const documents = new Set('avatar profile scopes subject_claims display_name_claims administrators config'.split(' '))
const instants = new Set('created_at expires_at revoked_at last_used_at access_expires_at refresh_expires_at committed_at profile_confirmed_at'.split(' '))

async function read<Row>(tx: Tx, sql: string, values: unknown[] = [], options?: { signal?: AbortSignal }): Promise<PluginQueryResult<Row>> {
  const args = tx.dialect === 'postgres' ? values : values.map(value => Array.isArray(value) ? JSON.stringify(value) : value)
  const [text, bindings] = params(tx, sql, args)
  const result = await (tx as Pick<PluginDatabase, 'query'>).query<Row>(text, bindings, options)
  if (tx.dialect !== 'postgres') for (const item of result.rows) {
    const row = item as Record<string, unknown>
    for (const [key, value] of Object.entries(row)) {
      if (value === null) continue
      if (documents.has(key)) row[key] = decodeJson(tx, value)
      if (instants.has(key)) row[key] = new Date(Number(value))
    }
  }
  return result
}

function statements(tx: Tx) {
  const pg = tx.dialect === 'postgres', mysql = tx.dialect === 'mysql'
  const t = (name: string) => tableName(tx, name)
  const writeLock = tx.dialect === 'sqlite' ? '' : ' FOR UPDATE'
  const shareLock = tx.dialect === 'sqlite' ? '' : ' FOR SHARE'
  const now = pg ? 'now()' : mysql ? 'CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS SIGNED)' : "CAST(unixepoch('subsec')*1000 AS INTEGER)"
  const array = (param: string) => mysql ? `SELECT v FROM JSON_TABLE(${param}, '$[*]' COLUMNS(v VARCHAR(128) COLLATE utf8mb4_0900_bin PATH '$')) AS items` : `SELECT value FROM json_each(${param})`
  return {
    get tokenByDigest() { return `SELECT id, user_id, project_id, scopes, expires_at, revoked_at, last_used_at
     FROM ${t('api_tokens')}
     WHERE token_hash = $1` },
    get touchToken() { return pg ? `UPDATE ${t('api_tokens')}
         SET last_used_at = now()
         WHERE id = $1
           AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')`
      : `UPDATE ${t('api_tokens')}
         SET last_used_at = ${now}
         WHERE id = $1
           AND (last_used_at IS NULL OR last_used_at < ${now} - 60000)` },
    get personalTokens() { return pg ? `SELECT t.id, t.user_id, u.username AS created_by_username,
              u.profile->>'displayName' AS created_by_display_name,
              t.name, t.token_prefix, t.project_id, t.scopes,
              t.expires_at, t.revoked_at, t.last_used_at, t.created_at
       FROM ${t('api_tokens')} t
       JOIN ${t('users')} u ON u.id = t.user_id
       WHERE t.user_id = $1
         AND ($2::text IS NULL OR t.project_id = $2)
       ORDER BY t.created_at DESC, t.id DESC`
      : `SELECT t.id, t.user_id, u.username AS created_by_username,
              u.profile->>'$.displayName' AS created_by_display_name,
              t.name, t.token_prefix, t.project_id, t.scopes,
              t.expires_at, t.revoked_at, t.last_used_at, t.created_at
       FROM ${t('api_tokens')} t
       JOIN ${t('users')} u ON u.id = t.user_id
       WHERE t.user_id = $1
         AND ($2 IS NULL OR t.project_id = $2)
       ORDER BY t.created_at DESC, t.id DESC` },
    get revokePersonalToken() { return pg ? `UPDATE ${t('api_tokens')} t
       SET revoked_at = COALESCE(t.revoked_at, now())
       FROM ${t('users')} u
       WHERE t.id = $1 AND t.user_id = $2 AND u.id = t.user_id
       RETURNING t.id, t.user_id, u.username AS created_by_username,
                 u.profile->>'displayName' AS created_by_display_name,
                 t.name, t.token_prefix, t.project_id, t.scopes,
                 t.expires_at, t.revoked_at, t.last_used_at, t.created_at`
      : `UPDATE ${t('api_tokens')} SET revoked_at=COALESCE(revoked_at, ${now}) WHERE id=$1 AND user_id=$2` },
    get projectTokens() { return pg ? `SELECT t.id, t.user_id, u.username AS created_by_username,
              u.profile->>'displayName' AS created_by_display_name,
              t.name, t.token_prefix, t.project_id, t.scopes,
              t.expires_at, t.revoked_at, t.last_used_at, t.created_at
       FROM ${t('api_tokens')} t
       JOIN ${t('users')} u ON u.id = t.user_id
       WHERE t.project_id = $1
       ORDER BY t.created_at DESC, t.id DESC`
      : `SELECT t.id, t.user_id, u.username AS created_by_username,
              u.profile->>'$.displayName' AS created_by_display_name,
              t.name, t.token_prefix, t.project_id, t.scopes,
              t.expires_at, t.revoked_at, t.last_used_at, t.created_at
       FROM ${t('api_tokens')} t
       JOIN ${t('users')} u ON u.id = t.user_id
       WHERE t.project_id = $1
       ORDER BY t.created_at DESC, t.id DESC` },
    get revokeProjectToken() { return pg ? `UPDATE ${t('api_tokens')} t
       SET revoked_at = COALESCE(t.revoked_at, now())
       FROM ${t('users')} u
       WHERE t.id = $1 AND t.project_id = $2 AND u.id = t.user_id
       RETURNING t.id, t.user_id, u.username AS created_by_username,
                 u.profile->>'displayName' AS created_by_display_name,
                 t.name, t.token_prefix, t.project_id, t.scopes,
                 t.expires_at, t.revoked_at, t.last_used_at, t.created_at`
      : `UPDATE ${t('api_tokens')} SET revoked_at=COALESCE(revoked_at, ${now}) WHERE id=$1 AND project_id=$2` },
    get creator() { return pg ? `SELECT id, username, profile->>'displayName' AS display_name
       FROM ${t('users')}
       WHERE id = $1`
      : `SELECT id, username, profile->>'$.displayName' AS display_name
       FROM ${t('users')}
       WHERE id = $1` },
    get countActiveTokens() { return pg ? `SELECT count(*)::int AS total
       FROM ${t('api_tokens')}
       WHERE project_id = $1 AND revoked_at IS NULL AND expires_at > now()`
      : `SELECT count(*) AS total
       FROM ${t('api_tokens')}
       WHERE project_id = $1 AND revoked_at IS NULL AND expires_at > ${now}` },
    get createToken() { return pg ? `INSERT INTO ${t('api_tokens')} (
         id, user_id, name, token_prefix, token_hash, project_id, scopes, expires_at, revoked_at, last_used_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, NULL, NULL, $9)
       RETURNING id, user_id, name, token_prefix, project_id, scopes, expires_at, revoked_at, last_used_at, created_at`
      : `INSERT INTO ${t('api_tokens')} (
         id, user_id, name, token_prefix, token_hash, project_id, scopes, expires_at, revoked_at, last_used_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9)` },
    get clearLogin() { return `DELETE FROM ${t('oauth_login_config')}` },
    get saveLogin() { return pg ? `INSERT INTO ${t('oauth_login_config')} (singleton,name,client_id,authorize_url,exchange_url,userinfo_url,userinfo_method,callback_host,scope,subject_claims,display_name_claims,employee_number_claim,department_claim)
    VALUES(true,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(singleton) DO UPDATE SET name=EXCLUDED.name,client_id=EXCLUDED.client_id,authorize_url=EXCLUDED.authorize_url,exchange_url=EXCLUDED.exchange_url,userinfo_url=EXCLUDED.userinfo_url,userinfo_method=EXCLUDED.userinfo_method,callback_host=EXCLUDED.callback_host,scope=EXCLUDED.scope,subject_claims=EXCLUDED.subject_claims,display_name_claims=EXCLUDED.display_name_claims,employee_number_claim=EXCLUDED.employee_number_claim,department_claim=EXCLUDED.department_claim`
      : `INSERT INTO ${t('oauth_login_config')} (singleton,name,client_id,authorize_url,exchange_url,userinfo_url,userinfo_method,callback_host,scope,subject_claims,display_name_claims,employee_number_claim,department_claim)
    VALUES(true,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ${mysql ? `ON DUPLICATE KEY UPDATE name=VALUES(name),client_id=VALUES(client_id),authorize_url=VALUES(authorize_url),exchange_url=VALUES(exchange_url),userinfo_url=VALUES(userinfo_url),userinfo_method=VALUES(userinfo_method),callback_host=VALUES(callback_host),scope=VALUES(scope),subject_claims=VALUES(subject_claims),display_name_claims=VALUES(display_name_claims),employee_number_claim=VALUES(employee_number_claim),department_claim=VALUES(department_claim)` : `ON CONFLICT(singleton) DO UPDATE SET name=EXCLUDED.name,client_id=EXCLUDED.client_id,authorize_url=EXCLUDED.authorize_url,exchange_url=EXCLUDED.exchange_url,userinfo_url=EXCLUDED.userinfo_url,userinfo_method=EXCLUDED.userinfo_method,callback_host=EXCLUDED.callback_host,scope=EXCLUDED.scope,subject_claims=EXCLUDED.subject_claims,display_name_claims=EXCLUDED.display_name_claims,employee_number_claim=EXCLUDED.employee_number_claim,department_claim=EXCLUDED.department_claim`}` },
    get identity() { return `SELECT revision,config,administrators FROM ${t('enterprise_identity')} WHERE singleton=true` },
    get setAdministrators() { return pg ? `UPDATE ${t('enterprise_identity')} SET administrators=$1::uuid[] WHERE singleton=true`
      : `UPDATE ${t('enterprise_identity')} SET administrators=$1 WHERE singleton=true` },
    get lockUsers() { return pg ? `LOCK TABLE ${t('users')} IN SHARE MODE`
      : `SELECT revision FROM ${t('enterprise_identity')} WHERE singleton=true${writeLock}` },
    get lockIdentity() { return pg ? `SELECT revision FROM ${t('enterprise_identity')} WHERE singleton=true FOR UPDATE`
      : `SELECT revision FROM ${t('enterprise_identity')} WHERE singleton=true${writeLock}` },
    get anyExternal() { return `SELECT id FROM ${t('users')} WHERE external_id IS NOT NULL LIMIT 1` },
    get setIdentity() { return pg ? `UPDATE ${t('enterprise_identity')} SET revision=$1,config=$2::jsonb WHERE singleton=true`
      : `UPDATE ${t('enterprise_identity')} SET revision=$1,config=$2 WHERE singleton=true` },
    get configOperation() { return `SELECT request_hash,revision FROM ${t('enterprise_config_operations')} WHERE actor_id=$1 AND operation_id=$2` },
    get recordConfigOperation() { return `INSERT INTO ${t('enterprise_config_operations')}(actor_id,operation_id,request_hash,revision) VALUES($1,$2,$3,$4)` },
    get externalUser() { return `SELECT id,username FROM ${t('users')} WHERE external_id=$1` },
    get shareIdentity() { return pg ? `SELECT revision FROM ${t('enterprise_identity')} WHERE singleton=true FOR SHARE`
      : `SELECT revision FROM ${t('enterprise_identity')} WHERE singleton=true${shareLock}` },
    get profile() { return `SELECT enterprise_id,source_id,subject,employee_number FROM ${t('employee_profiles')} WHERE user_id=$1` },
    get collision() { return `SELECT user_id FROM ${t('employee_profiles')} WHERE enterprise_id=$1 AND user_id<>$2 AND (employee_number=$3 OR (source_id=$4 AND subject=$5))` },
    get saveProfile() { return pg ? `INSERT INTO ${t('employee_profiles')}(user_id,enterprise_id,source_id,subject,employee_number,display_name,department,authenticated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(user_id) DO UPDATE SET employee_number=COALESCE(EXCLUDED.employee_number,${t('employee_profiles')}.employee_number),display_name=COALESCE(EXCLUDED.display_name,${t('employee_profiles')}.display_name),department=COALESCE(EXCLUDED.department,${t('employee_profiles')}.department),authenticated_at=COALESCE(EXCLUDED.authenticated_at,${t('employee_profiles')}.authenticated_at)`
      : `INSERT INTO ${t('employee_profiles')}(user_id,enterprise_id,source_id,subject,employee_number,display_name,department,authenticated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)` },
    get updateProfile() { return pg ? this.saveProfile : `UPDATE ${t('employee_profiles')} SET employee_number=COALESCE($5,employee_number),display_name=COALESCE($6,display_name),department=COALESCE($7,department),authenticated_at=COALESCE($8,authenticated_at) WHERE user_id=$1` },
    get profiles() { return pg ? `SELECT user_id,subject,employee_number,display_name,department FROM ${t('employee_profiles')} WHERE user_id=ANY($1::uuid[])`
      : `SELECT user_id,subject,employee_number,display_name,department FROM ${t('employee_profiles')} WHERE user_id IN (${array('$1')})` },
    get recordChanges() { return pg ? `INSERT INTO ${t('profile_changes')} (id, user_id, actor_id, source, changes, changed_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`
      : `INSERT INTO ${t('profile_changes')} (id, user_id, actor_id, source, changes, changed_at) VALUES ($1, $2, $3, $4, $5, $6)` },
    get users() { return `SELECT id, username, password_salt, password_hash, external_id, avatar, profile, profile_confirmed_at, profile_name_source FROM ${t('users')} ORDER BY created_at, id` },
    get sessions() { return `SELECT access_hash, refresh_hash, user_id, access_expires_at, refresh_expires_at FROM ${t('sessions')}` },
    get claims() { return `SELECT user_id, node_id, claim_hash, expires_at FROM ${t('device_claims')}` },
    get commits() { return `SELECT id, operation_id, action, actor_id, node_id, target_user_id, revision, version, committed_at FROM ${t('account_commits')} ORDER BY revision` },
    get loginConfig() { return `SELECT name, client_id, authorize_url, exchange_url, userinfo_url, userinfo_method, callback_host, scope, subject_claims, display_name_claims, employee_number_claim, department_claim FROM ${t('oauth_login_config')}` },
    get lockAccounts() { return pg ? `LOCK TABLE ${t('users')}, ${t('sessions')}, ${t('device_claims')}, ${t('account_commits')}, ${t('session_rotations')} IN SHARE ROW EXCLUSIVE MODE`
      : `SELECT revision FROM ${t('enterprise_identity')} WHERE singleton=true${writeLock}` },
    get appendCommit() { return pg ? `INSERT INTO ${t('account_commits')} (id, operation_id, action, actor_id, node_id, revision, version, committed_at, target_user_id)
            VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(revision), 0) + 1 FROM ${t('account_commits')}), $6, $7, $8) RETURNING revision`
      : `INSERT INTO ${t('account_commits')} (id, operation_id, action, actor_id, node_id, revision, version, committed_at, target_user_id)
            VALUES ($1, $2, $3, $4, $5, $9, $6, $7, $8)` },
    get createExternalUser() { return `INSERT INTO ${t('users')}(id,username,password_salt,password_hash,external_id,created_at) VALUES($1,$2,NULL,NULL,$3,$4)` },
    get authorize() { return pg ? `SELECT user_id FROM ${t('sessions')}
        WHERE access_hash = $1 AND access_expires_at > now()`
      : `SELECT user_id FROM ${t('sessions')}
        WHERE access_hash = $1 AND access_expires_at > ${now}` },
    get purgeSessions() { return pg ? `DELETE FROM ${t('sessions')} WHERE refresh_expires_at <= now()`
      : `DELETE FROM ${t('sessions')} WHERE refresh_expires_at <= ${now}` },
    get issueSession() { return `INSERT INTO ${t('sessions')} (access_hash, refresh_hash, user_id, access_expires_at, refresh_expires_at) VALUES ($1, $2, $3, $4, $5)` },
    get saveAvatar() { return pg ? `UPDATE ${t('users')} SET avatar = $2::jsonb WHERE id = $1`
      : `UPDATE ${t('users')} SET avatar = $2 WHERE id = $1` },
    get purgeClaims() { return pg ? `DELETE FROM ${t('device_claims')} WHERE expires_at <= now()`
      : `DELETE FROM ${t('device_claims')} WHERE expires_at <= ${now}` },
    get saveClaim() { return pg ? `INSERT INTO ${t('device_claims')} (user_id, node_id, claim_hash, expires_at) VALUES ($1, $2, $3, $4)
              ON CONFLICT (user_id) DO UPDATE SET node_id = EXCLUDED.node_id, claim_hash = EXCLUDED.claim_hash, expires_at = EXCLUDED.expires_at`
      : `INSERT INTO ${t('device_claims')} (user_id, node_id, claim_hash, expires_at) VALUES ($1, $2, $3, $4)
              ${mysql ? `ON DUPLICATE KEY UPDATE node_id = VALUES(node_id), claim_hash = VALUES(claim_hash), expires_at = VALUES(expires_at)` : `ON CONFLICT (user_id) DO UPDATE SET node_id = EXCLUDED.node_id, claim_hash = EXCLUDED.claim_hash, expires_at = EXCLUDED.expires_at`}` },
    get register() { return `INSERT INTO ${t('users')} (id, username, password_salt, password_hash, external_id, created_at) VALUES ($1, $2, $3, $4, NULL, $5)` },
    get logout() { return `DELETE FROM ${t('sessions')} WHERE refresh_hash = $1` },
    get confirmProfile() { return pg ? `UPDATE ${t('users')} SET profile = $2::jsonb, profile_confirmed_at = $3, profile_name_source = $4 WHERE id = $1`
      : `UPDATE ${t('users')} SET profile = $2, profile_confirmed_at = $3, profile_name_source = $4 WHERE id = $1` },
    get syncProfile() { return pg ? `UPDATE ${t('users')} SET profile = $2::jsonb, profile_name_source = $3 WHERE id = $1`
      : `UPDATE ${t('users')} SET profile = $2, profile_name_source = $3 WHERE id = $1` },
    get rotation() { return pg ? `SELECT s.user_id, s.access_expires_at FROM ${t('session_rotations')} r
            JOIN ${t('sessions')} s ON s.access_hash = r.next_access_hash
            WHERE r.previous_refresh_hash = $1 AND r.operation_id = $2 AND s.access_hash = $3 AND s.refresh_hash = $4
              AND r.expires_at > clock_timestamp() AND s.refresh_expires_at > clock_timestamp()`
      : `SELECT s.user_id, s.access_expires_at FROM ${t('session_rotations')} r
            JOIN ${t('sessions')} s ON s.access_hash = r.next_access_hash
            WHERE r.previous_refresh_hash = $1 AND r.operation_id = $2 AND s.access_hash = $3 AND s.refresh_hash = $4
              AND r.expires_at > ${now} AND s.refresh_expires_at > ${now}` },
    get rotationByOperation() { return `SELECT operation_id FROM ${t('session_rotations')} WHERE operation_id = $1` },
    get purgeRotations() { return pg ? `DELETE FROM ${t('session_rotations')} WHERE expires_at <= now()`
      : `DELETE FROM ${t('session_rotations')} WHERE expires_at <= ${now}` },
    get consumeRefresh() { return pg ? `DELETE FROM ${t('sessions')} WHERE refresh_hash = $1 AND refresh_expires_at > now()`
      : `DELETE FROM ${t('sessions')} WHERE refresh_hash = $1 AND refresh_expires_at > ${now}` },
    get rotate() { return `INSERT INTO ${t('session_rotations')}(previous_refresh_hash, operation_id, next_access_hash, expires_at) VALUES ($1, $2, $3, $4)` },
  }
}

type Statements = ReturnType<typeof statements>
export type Command = { [K in keyof Statements]: Statements[K] extends string ? K : never }[keyof Statements]

export function store(tx: Tx) {
  const sql = statements(tx)
  const pg = tx.dialect === 'postgres'
  const table = (name: string) => tableName(tx, name)
  async function query<Row = Record<string, unknown>>(command: Command, values: unknown[] = [], options?: { signal?: AbortSignal }): Promise<PluginQueryResult<Row>> {
    if (pg) return read<Row>(tx, sql[command], values, options)

    if (command === 'appendCommit') {
      const current = await read<{ revision: number }>(tx, `SELECT COALESCE(MAX(revision),0) AS revision FROM ${table('account_commits')}`)
      const revision = Number(current.rows[0].revision) + 1
      if (!Number.isSafeInteger(revision)) throw new Error('invalid commit revision')
      await read(tx, sql.appendCommit, [...values, revision])
      return { rows: [{ revision } as Row], rowCount: 1 }
    }

    if (command === 'revokePersonalToken' || command === 'revokeProjectToken') {
      const db = tx as PluginDatabase
      return db.transaction(async client => {
        await read(client, sql[command], values)
        const owner = command === 'revokePersonalToken' ? 'user_id' : 'project_id'
        return read<Row>(client, `SELECT t.*, u.username AS created_by_username, u.profile->>'$.displayName' AS created_by_display_name
          FROM ${table('api_tokens')} t JOIN ${table('users')} u ON t.user_id=u.id
          WHERE t.id=$1 AND t.${owner}=$2`, values)
      })
    }
    if (command === 'createToken') {
      await read(tx, sql.createToken, values)
      return read<Row>(tx, `SELECT * FROM ${table('api_tokens')} WHERE id=$1`, [values[0]])
    }

    return read<Row>(tx, sql[command], values, options)
  }
  return { query }
}
