// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { PluginDatabase, PluginDatabaseTransaction as Tx, PluginQueryResult } from '@icode-teams/plugin-sdk/host'
import { tableName, params, decodeJson } from '@icode-teams/plugin-sdk/host'

const documents = new Set('document members receipt request capabilities protected_members'.split(' '))
const instants = new Set('created_at committed_at'.split(' '))
const booleans = new Set(['discoverable'])

async function read<Row>(tx: Tx, sql: string, values: unknown[] = [], options?: { signal?: AbortSignal }): Promise<PluginQueryResult<Row>> {
  const args = tx.dialect === 'postgres' ? values : values.map(value => Array.isArray(value) ? JSON.stringify(value) : value)
  const [text, bindings] = params(tx, sql, args)
  const result = await (tx as Pick<PluginDatabase, 'query'>).query<Row>(text, bindings, options)
  if (tx.dialect !== 'postgres') for (const item of result.rows) {
    const row = item as Record<string, unknown>
    for (const [key, value] of Object.entries(row)) {
      if (value === null) continue
      if (documents.has(key)) row[key] = decodeJson(tx, value)
      if (key === 'members' && Array.isArray(row[key])) row[key].sort((left, right) => String(left.userId ?? left).localeCompare(String(right.userId ?? right)))
      if (instants.has(key)) row[key] = new Date(Number(value))
      if (booleans.has(key) && (value === 0 || value === 1)) row[key] = value === 1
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
    get groups() { return `SELECT id, name, description, owner_user_id, capabilities, color, join_policy, discoverable, created_at FROM ${t('groups')} ORDER BY created_at, id` },
    get members() { return `SELECT group_id, user_id, role, created_at FROM ${t('members')} ORDER BY created_at, group_id, user_id` },
    get pending() { return `SELECT group_id, user_id, direction, actor_id, created_at FROM ${t('pending_members')} ORDER BY created_at, group_id, user_id` },
    get commits() { return `SELECT id, operation_id, action, detail_action, actor_id, group_id, member_id, revision, version, committed_at FROM ${t('commits')} ORDER BY revision` },
    get lockDirectory() { return pg ? `SELECT pg_advisory_xact_lock(hashtext('team-groups-directory'))`
      : `SELECT id FROM ${t('directory_lock')} WHERE id=1${writeLock}` },
    get clearInvitations() { return `DELETE FROM ${t('pending_members')} WHERE direction = 'invite'` },
    get administrator() { return `SELECT user_id FROM ${t('administrators')} WHERE user_id = $1` },
    get lockAdministrators() { return pg ? `LOCK TABLE ${t('administrators')} IN EXCLUSIVE MODE`
      : `SELECT id FROM ${t('directory_lock')} WHERE id=1${writeLock}` },
    get clearAdministrators() { return `DELETE FROM ${t('administrators')}` },
    get addAdministrators() { return pg ? `INSERT INTO ${t('administrators')} (user_id) SELECT unnest($1::uuid[])`
      : `INSERT INTO ${t('administrators')} (user_id) ${array('$1')}` },
    get receipt() { return pg ? `SELECT group_id, request->>'action' AS action, request->>'userId' AS target_user_id, receipt, request=$3::jsonb AS same FROM ${t('cli_operations')} WHERE actor_id=$1 AND operation_id=$2`
      : `SELECT group_id, request, receipt FROM ${t('cli_operations')} WHERE actor_id=$1 AND operation_id=$2` },
    get directory() { return pg ? `SELECT g.owner_user_id,
            (SELECT m.role FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id = $2::uuid) AS caller_role,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('userId', m.user_id::text, 'role', m.role) ORDER BY m.user_id)
              FROM ${t('members')} m WHERE m.group_id = g.id), '[]'::jsonb) AS members,
            (SELECT COALESCE(max(revision), 0) FROM ${t('commits')} WHERE group_id = g.id) AS revision
            FROM ${t('groups')} g WHERE g.id = $1::uuid`
      : `SELECT g.owner_user_id,
            (SELECT m.role FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id = $2) AS caller_role,
            COALESCE((SELECT ${mysql ? 'json_arrayagg' : 'json_group_array'}(json_object('userId',m.user_id,'role',m.role))
             FROM ${t('members')} m WHERE m.group_id=g.id), '[]') AS members,
            (SELECT COALESCE(max(revision), 0) FROM ${t('commits')} WHERE group_id = g.id) AS revision
            FROM ${t('groups')} g WHERE g.id = $1` },
    get membership() { return pg ? `SELECT g.owner_user_id,
            (SELECT m.role FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id = $2::uuid) AS caller_role,
            ARRAY(SELECT m.user_id::text FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id = ANY($3::uuid[])) AS members,
            (SELECT COALESCE(max(revision), 0) FROM ${t('commits')} WHERE group_id = g.id) AS revision
            FROM ${t('groups')} g WHERE g.id = $1::uuid`
      : `SELECT g.owner_user_id,
            (SELECT m.role FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id = $2) AS caller_role,
            COALESCE((SELECT ${mysql ? 'json_arrayagg' : 'json_group_array'}(m.user_id) FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id IN (${array('$3')})), '[]') AS members,
            (SELECT COALESCE(max(revision), 0) FROM ${t('commits')} WHERE group_id = g.id) AS revision
            FROM ${t('groups')} g WHERE g.id = $1` },
    get visible() { return pg ? `SELECT g.id, g.name, g.owner_user_id, g.capabilities,
            ARRAY(SELECT m.user_id::text FROM ${t('members')} m WHERE m.group_id = g.id ORDER BY m.user_id) AS members
            FROM ${t('groups')} g
            WHERE g.owner_user_id = $1 OR EXISTS (SELECT 1 FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id = $1)
              OR g.id = ANY($2::uuid[])
            ORDER BY g.id`
      : `SELECT g.id, g.name, g.owner_user_id, g.capabilities,
            COALESCE((SELECT ${mysql ? 'json_arrayagg' : 'json_group_array'}(m.user_id) FROM ${t('members')} m WHERE m.group_id = g.id), '[]') AS members
            FROM ${t('groups')} g
            WHERE g.owner_user_id = $1 OR EXISTS (SELECT 1 FROM ${t('members')} m WHERE m.group_id = g.id AND m.user_id = $1)
              OR g.id IN (${array('$2')})
            ORDER BY g.id` },
    get roster() { return `SELECT user_id FROM ${t('administrators')} ORDER BY user_id` },
    setAdministrator: (grant: boolean) => grant ? `INSERT INTO ${t('administrators')} (user_id) VALUES ($1)` : `DELETE FROM ${t('administrators')} WHERE user_id=$1`,
    get recordAdministrator() { return `INSERT INTO ${t('administrator_commits')} (id, operation_id, action, actor_id, target_user_id, committed_at) VALUES ($1, $2, $3, $4, $5, $6)` },
    get recordOperation() { return pg ? `INSERT INTO ${t('cli_operations')}(actor_id,operation_id,request,receipt,group_id) VALUES($1,$2,$3::jsonb,$4::jsonb,$5)`
      : `INSERT INTO ${t('cli_operations')}(actor_id,operation_id,request,receipt,group_id) VALUES($1,$2,$3,$4,$5)` },
    get createGroup() { return `INSERT INTO ${t('groups')} (id, name, description, owner_user_id, color, join_policy, discoverable, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)` },
    get setCapabilities() { return `UPDATE ${t('groups')} SET capabilities = $1 WHERE id = $2` },
    get rename() { return `UPDATE ${t('groups')} SET name = $1, description = $2, color = $3, join_policy = $4, discoverable = $5 WHERE id = $6` },
    get deleteGroup() { return `DELETE FROM ${t('groups')} WHERE id = $1` },
    get removeMember() { return `DELETE FROM ${t('members')} WHERE group_id = $1 AND user_id = $2` },
    get changeRole() { return `UPDATE ${t('members')} SET role = $1 WHERE group_id = $2 AND user_id = $3` },
    get addMember() { return `INSERT INTO ${t('members')} (group_id, user_id, role, created_at) VALUES ($1, $2, $3, $4)` },
    get clearPending() { return `DELETE FROM ${t('pending_members')} WHERE group_id = $1 AND user_id = $2` },
    get requestJoin() { return `INSERT INTO ${t('pending_members')} (group_id, user_id, direction, actor_id, created_at) VALUES ($1, $2, $3, $4, $5)` },
    get shareAdministrators() { return pg ? `LOCK TABLE ${t('administrators')} IN SHARE MODE`
      : `SELECT id FROM ${t('directory_lock')} WHERE id=1${shareLock}` },
    get appendCommit() { return pg ? `INSERT INTO ${t('commits')} (id, operation_id, action, detail_action, actor_id, group_id, member_id, revision, version, committed_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT COALESCE(MAX(revision), 0) + 1 FROM ${t('commits')}), $8, $9) RETURNING revision`
      : `INSERT INTO ${t('commits')} (id, operation_id, action, detail_action, actor_id, group_id, member_id, revision, version, committed_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $10, $8, $9)` },
    get providerReady() { return `SELECT ready FROM ${t('resource_providers')} WHERE id=$1` },
    get resourceMembers() { return pg ? `SELECT g.owner_user_id,
      ARRAY(SELECT m.user_id::text FROM ${t('members')} m WHERE m.group_id=g.id) AS members
      FROM ${t('groups')} g WHERE g.id=$1`
      : `SELECT g.owner_user_id,
      COALESCE((SELECT ${mysql ? 'json_arrayagg' : 'json_group_array'}(m.user_id) FROM ${t('members')} m WHERE m.group_id=g.id), '[]') AS members
      FROM ${t('groups')} g WHERE g.id=$1` },
    get priorReference() { return `SELECT group_id, protected_members FROM ${t('resource_references')} WHERE provider_id=$1 AND resource_id=$2` },
    get protect() { return pg ? `INSERT INTO ${t('resource_references')}(provider_id,resource_id,group_id,document,protected_members,fence,pending)
      VALUES($1,$2,$3,$4::jsonb,$5::uuid[],$6,true) ON CONFLICT(provider_id,resource_id) DO UPDATE
      SET document=EXCLUDED.document, protected_members=ARRAY(SELECT DISTINCT unnest(${t('resource_references')}.protected_members || EXCLUDED.protected_members)), fence=EXCLUDED.fence, pending=true`
      : `INSERT INTO ${t('resource_references')}(provider_id,resource_id,group_id,document,protected_members,fence,pending)
      VALUES($1,$2,$3,$4,$5,$6,true) ${mysql ? `ON DUPLICATE KEY UPDATE document=VALUES(document), protected_members=VALUES(protected_members), fence=VALUES(fence), pending=true` : `ON CONFLICT(provider_id,resource_id) DO UPDATE
      SET document=EXCLUDED.document, protected_members=EXCLUDED.protected_members, fence=EXCLUDED.fence, pending=true`}` },
    get readDirectory() { return pg ? `SELECT pg_advisory_xact_lock_shared(hashtext('team-groups-directory'))`
      : `SELECT id FROM ${t('directory_lock')} WHERE id=1${shareLock}` },
    get expect() { return pg ? `INSERT INTO ${t('resource_providers')}(id,ready,token,expected_count,expected_digest) VALUES($1,false,$2,0,$3)
          ON CONFLICT(id) DO UPDATE SET ready=CASE WHEN $4 THEN false ELSE ${t('resource_providers')}.ready END`
      : `INSERT INTO ${t('resource_providers')}(id,ready,token,expected_count,expected_digest) VALUES($1,false,$2,0,$3)
          ${mysql ? `ON DUPLICATE KEY UPDATE ready=CASE WHEN $4 THEN false ELSE ${t('resource_providers')}.ready END` : `ON CONFLICT(id) DO UPDATE SET ready=CASE WHEN $4 THEN false ELSE ${t('resource_providers')}.ready END`}` },
    get lockProvider() { return pg ? `SELECT pg_advisory_xact_lock(hashtext('team-resources:' || $1))`
      : `SELECT id FROM ${t('resource_providers')} WHERE id=$1${writeLock}` },
    get confirm() { return pg ? `UPDATE ${t('resource_references')} SET protected_members=$4::uuid[],pending=false,confirmed=true
          WHERE provider_id=$1 AND resource_id=$2 AND fence=$3 AND document=$5::jsonb RETURNING resource_id`
      : `UPDATE ${t('resource_references')} SET protected_members=$4,pending=false,confirmed=true
          WHERE provider_id=$1 AND resource_id=$2 AND fence=$3 AND document=${mysql ? 'CAST($5 AS JSON)' : '$5'}` },
    get declare() { return pg ? `INSERT INTO ${t('resource_providers')}(id,ready,token,expected_count,expected_digest) VALUES($1,false,$2,$3,$4)
            ON CONFLICT(id) DO UPDATE SET ready=false,token=EXCLUDED.token,expected_count=EXCLUDED.expected_count,expected_digest=EXCLUDED.expected_digest`
      : `INSERT INTO ${t('resource_providers')}(id,ready,token,expected_count,expected_digest) VALUES($1,false,$2,$3,$4)
            ${mysql ? `ON DUPLICATE KEY UPDATE ready=false,token=VALUES(token),expected_count=VALUES(expected_count),expected_digest=VALUES(expected_digest)` : `ON CONFLICT(id) DO UPDATE SET ready=false,token=EXCLUDED.token,expected_count=EXCLUDED.expected_count,expected_digest=EXCLUDED.expected_digest`}` },
    get clearCatalogue() { return `DELETE FROM ${t('resource_catalogue')} WHERE provider_id=$1` },
    get declaration() { return `SELECT token,expected_count,expected_digest FROM ${t('resource_providers')} WHERE id=$1` },
    get saveCatalogue() { return pg ? `INSERT INTO ${t('resource_catalogue')}(provider_id,resource_id,document) VALUES($1,$2,$3::jsonb)
              ON CONFLICT(provider_id,resource_id) DO UPDATE SET document=EXCLUDED.document`
      : `INSERT INTO ${t('resource_catalogue')}(provider_id,resource_id,document) VALUES($1,$2,$3)
              ${mysql ? `ON DUPLICATE KEY UPDATE document=VALUES(document)` : `ON CONFLICT(provider_id,resource_id) DO UPDATE SET document=EXCLUDED.document`}` },
    get catalogue() { return `SELECT document FROM ${t('resource_catalogue')} WHERE provider_id=$1 ORDER BY resource_id` },
    get obsolete() { return `SELECT r.resource_id FROM ${t('resource_references')} r WHERE r.provider_id=$1
          AND r.confirmed AND NOT EXISTS(SELECT 1 FROM ${t('resource_catalogue')} c WHERE c.provider_id=r.provider_id AND c.resource_id=r.resource_id) LIMIT 1` },
    get discard() { return pg ? `DELETE FROM ${t('resource_references')} r WHERE r.provider_id=$1 AND NOT r.confirmed
          AND NOT EXISTS(SELECT 1 FROM ${t('resource_catalogue')} c WHERE c.provider_id=r.provider_id AND c.resource_id=r.resource_id)`
      : `DELETE FROM ${t('resource_references')} AS r WHERE r.provider_id=$1 AND NOT r.confirmed
          AND NOT EXISTS(SELECT 1 FROM ${t('resource_catalogue')} c WHERE c.provider_id=r.provider_id AND c.resource_id=r.resource_id)` },
    get synchronize() { return pg ? `UPDATE ${t('resource_references')} SET protected_members=ARRAY(SELECT jsonb_array_elements_text(document->'requiredMemberIds')::uuid),pending=false,confirmed=true WHERE provider_id=$1`
      : `UPDATE ${t('resource_references')} SET protected_members=json_extract(document,'$.requiredMemberIds'),pending=false,confirmed=true WHERE provider_id=$1` },
    get activate() { return `UPDATE ${t('resource_providers')} SET ready=true WHERE id=$1` },
    get unready() { return `SELECT id FROM ${t('resource_providers')} WHERE NOT ready LIMIT 1` },
    get protectedResources() { return pg ? `SELECT document,pending FROM ${t('resource_references')}
        WHERE group_id=$1 AND ($2::uuid IS NULL OR $2::uuid=ANY(protected_members)) ORDER BY provider_id,resource_id LIMIT 6`
      : `SELECT document,pending FROM ${t('resource_references')}
        WHERE group_id=$1 AND ($2 IS NULL OR $2 IN (${array('protected_members')})) ORDER BY provider_id,resource_id LIMIT 6` },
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
      const current = await read<{ revision: number }>(tx, `SELECT COALESCE(MAX(revision),0) AS revision FROM ${table('commits')}`)
      const revision = Number(current.rows[0].revision) + 1
      if (!Number.isSafeInteger(revision)) throw new Error('invalid commit revision')
      await read(tx, sql.appendCommit, [...values, revision])
      return { rows: [{ revision } as Row], rowCount: 1 }
    }

    if (command === 'receipt') {
      const result = await read<{ request: Record<string, unknown> }>(tx, sql.receipt, values)
      const rows = result.rows.map(row => ({
        ...row, action: row.request.action, target_user_id: row.request.userId,
        same: isDeepStrictEqual(row.request, JSON.parse(String(values[2]))),
      }))
      return { rows: rows as Row[], rowCount: result.rowCount }
    }

    return read<Row>(tx, sql[command], values, options)
  }
  return { query, setAdministrator: (grant: boolean, id: string) => read(tx, sql.setAdministrator(grant), [id]) }
}
