// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseTransaction as Tx } from '@icode-teams/plugin-sdk/host'
import { decodeJson, params, tableName } from '@icode-teams/plugin-sdk/host'
import type { SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'

export function latestGrantedSnapshotJoin(tx: Tx, snapshotIdExpr = 'b.latest_snapshot_id') {
  const grants = tableName(tx, 'sm_snapshot_grants')
  return `LEFT JOIN ${grants} v
    ON v.binding_id=b.binding_id
   AND v.snapshot_id=${snapshotIdExpr}
   AND v.stream_id=b.stream_id
   AND v.snapshot IS NOT NULL
   AND v.capture_key=(
     SELECT MIN(g2.capture_key)
     FROM ${grants} g2
     WHERE g2.binding_id=b.binding_id
       AND g2.snapshot_id=${snapshotIdExpr}
       AND g2.stream_id=b.stream_id
       AND g2.snapshot IS NOT NULL
   )`
}

export function normalizeTimestampParam(tx: Tx, value: Date | string | number | null | undefined): string | number | null {
  if (value === null || value === undefined) return null
  const ms = value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : Date.parse(value)
  if (!Number.isFinite(ms)) return null
  return tx.dialect === 'postgres' ? new Date(ms).toISOString() : Math.trunc(ms)
}

function statements(tx: Tx) {
  const t = (name: string) => tableName(tx, name)
  const pg = tx.dialect === 'postgres', mysql = tx.dialect === 'mysql'
  const now = mysql ? 'CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS SIGNED)' : "CAST(unixepoch('subsec')*1000 AS INTEGER)"
  const list = (key: string) => mysql
    ? `SELECT item FROM JSON_TABLE(${key}, '$[*]' COLUMNS(item VARCHAR(256) COLLATE utf8mb4_0900_bin PATH '$')) AS items`
    : `SELECT value FROM json_each(${key})`
  const streamIndex = tx.dialect === 'sqlite' ? `INDEXED BY ${t('sm_bindings_stream')}` : ''
  const writeLock = mysql ? ' FOR UPDATE' : ''
  const latestGrant = latestGrantedSnapshotJoin(tx)
  const field = (alias: string, key: string) => pg ? `${alias}.identity->>'${key}'` : `${alias}.identity->>'$.${key}'`

  return {
    get lock() {
      return pg
        ? `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`
        : `SELECT id FROM ${t('sm_write_lock')} WHERE id=1${writeLock}`
    },
    get receipt() {
      return `SELECT request_digest,result FROM ${t('sm_receipts')} WHERE owner_id=$1 AND owner_peer=$2 AND operation_id=$3`
    },
    get saveReceipt() {
      return pg
        ? `INSERT INTO ${t('sm_receipts')}(owner_id,owner_peer,operation_id,binding_id,scope,request_digest,result) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb)`
        : `INSERT INTO ${t('sm_receipts')}(owner_id,owner_peer,operation_id,binding_id,scope,request_digest,result) VALUES($1,$2,$3,$4,$5,$6,$7)`
    },
    get operation() {
      return pg
        ? `SELECT result FROM ${t('sm_receipts')} WHERE owner_id=$1 AND owner_peer=$2 AND operation_id=$3 AND binding_id=$4 AND scope=$5::jsonb`
        : `SELECT result FROM ${t('sm_receipts')} WHERE owner_id=$1 AND owner_peer=$2 AND operation_id=$3 AND binding_id=$4 AND scope=$5`
    },
    get sessionIndex() {
      return `SELECT * FROM ${t('sm_session_index')} WHERE stream_id=$1`
    },
    get sessionIndexStreams() {
      return pg
        ? `SELECT * FROM ${t('sm_session_index')} WHERE stream_id=ANY($1::text[])`
        : `SELECT * FROM ${t('sm_session_index')} WHERE stream_id IN (${list('$1')})`
    },
    get ensureSessionIndex() {
      return pg
        ? `INSERT INTO ${t('sm_session_index')}(stream_id,owner_id,owner_peer,identity,source_title,source_created_at,text_version,text_revision,synced_ms)
           VALUES($1,$2,$3,$4::jsonb,$5,COALESCE($6::timestamptz,now()),$7,$8,$9)
           ON CONFLICT(stream_id) DO UPDATE SET
             source_title=COALESCE(${t('sm_session_index')}.source_title,EXCLUDED.source_title),
             text_version=COALESCE(${t('sm_session_index')}.text_version,EXCLUDED.text_version),
             text_revision=COALESCE(${t('sm_session_index')}.text_revision,EXCLUDED.text_revision),
             synced_ms=COALESCE(${t('sm_session_index')}.synced_ms,EXCLUDED.synced_ms)`
        : `INSERT INTO ${t('sm_session_index')}(stream_id,owner_id,owner_peer,identity,source_title,source_created_at,text_version,text_revision,synced_ms)
           VALUES($1,$2,$3,$4,$5,COALESCE($6,${now}),$7,$8,$9)
           ${mysql
             ? `ON DUPLICATE KEY UPDATE
                  source_title=COALESCE(${t('sm_session_index')}.source_title,VALUES(source_title)),
                  text_version=COALESCE(${t('sm_session_index')}.text_version,VALUES(text_version)),
                  text_revision=COALESCE(${t('sm_session_index')}.text_revision,VALUES(text_revision)),
                  synced_ms=COALESCE(${t('sm_session_index')}.synced_ms,VALUES(synced_ms))`
             : `ON CONFLICT(stream_id) DO UPDATE SET
                  source_title=COALESCE(${t('sm_session_index')}.source_title,EXCLUDED.source_title),
                  text_version=COALESCE(${t('sm_session_index')}.text_version,EXCLUDED.text_version),
                  text_revision=COALESCE(${t('sm_session_index')}.text_revision,EXCLUDED.text_revision),
                  synced_ms=COALESCE(${t('sm_session_index')}.synced_ms,EXCLUDED.synced_ms)`}`
    },
    get upsertSessionIndex() {
      return pg
        ? `INSERT INTO ${t('sm_session_index')}(
             stream_id,owner_id,owner_peer,identity,source_title,source_created_at,
             indexed_revision,adapter_id,tool,title,cwd,repo_identity,touched_files,
             turn_count,latest_preview,meaningful,text_version,text_revision,synced_ms,updated_at
           )
           VALUES($1,$2,$3,$4::jsonb,$5,COALESCE($6::timestamptz,now()),$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19,now())
           ON CONFLICT(stream_id) DO UPDATE SET
             source_title=COALESCE(EXCLUDED.source_title,${t('sm_session_index')}.source_title),
             indexed_revision=GREATEST(${t('sm_session_index')}.indexed_revision,EXCLUDED.indexed_revision),
             adapter_id=EXCLUDED.adapter_id,
             tool=EXCLUDED.tool,
             title=EXCLUDED.title,
             cwd=COALESCE(EXCLUDED.cwd,${t('sm_session_index')}.cwd),
             repo_identity=COALESCE(EXCLUDED.repo_identity,${t('sm_session_index')}.repo_identity),
             touched_files=EXCLUDED.touched_files,
             turn_count=EXCLUDED.turn_count,
             latest_preview=EXCLUDED.latest_preview,
             meaningful=EXCLUDED.meaningful,
             text_version=COALESCE(EXCLUDED.text_version,${t('sm_session_index')}.text_version),
             text_revision=COALESCE(EXCLUDED.text_revision,${t('sm_session_index')}.text_revision),
             synced_ms=COALESCE(EXCLUDED.synced_ms,${t('sm_session_index')}.synced_ms),
             updated_at=now()`
        : `INSERT INTO ${t('sm_session_index')}(
             stream_id,owner_id,owner_peer,identity,source_title,source_created_at,
             indexed_revision,adapter_id,tool,title,cwd,repo_identity,touched_files,
             turn_count,latest_preview,meaningful,text_version,text_revision,synced_ms,updated_at
           )
           VALUES($1,$2,$3,$4,$5,COALESCE($6,${now}),$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,${now})
           ${mysql
             ? `ON DUPLICATE KEY UPDATE
                  source_title=COALESCE(VALUES(source_title),${t('sm_session_index')}.source_title),
                  indexed_revision=GREATEST(${t('sm_session_index')}.indexed_revision,VALUES(indexed_revision)),
                  adapter_id=VALUES(adapter_id),
                  tool=VALUES(tool),
                  title=VALUES(title),
                  cwd=COALESCE(VALUES(cwd),${t('sm_session_index')}.cwd),
                  repo_identity=COALESCE(VALUES(repo_identity),${t('sm_session_index')}.repo_identity),
                  touched_files=VALUES(touched_files),
                  turn_count=VALUES(turn_count),
                  latest_preview=VALUES(latest_preview),
                  meaningful=VALUES(meaningful),
                  text_version=COALESCE(VALUES(text_version),${t('sm_session_index')}.text_version),
                  text_revision=COALESCE(VALUES(text_revision),${t('sm_session_index')}.text_revision),
                  synced_ms=COALESCE(VALUES(synced_ms),${t('sm_session_index')}.synced_ms),
                  updated_at=${now}`
             : `ON CONFLICT(stream_id) DO UPDATE SET
                  source_title=COALESCE(EXCLUDED.source_title,${t('sm_session_index')}.source_title),
                  indexed_revision=MAX(${t('sm_session_index')}.indexed_revision,EXCLUDED.indexed_revision),
                  adapter_id=EXCLUDED.adapter_id,
                  tool=EXCLUDED.tool,
                  title=EXCLUDED.title,
                  cwd=COALESCE(EXCLUDED.cwd,${t('sm_session_index')}.cwd),
                  repo_identity=COALESCE(EXCLUDED.repo_identity,${t('sm_session_index')}.repo_identity),
                  touched_files=EXCLUDED.touched_files,
                  turn_count=EXCLUDED.turn_count,
                  latest_preview=EXCLUDED.latest_preview,
                  meaningful=EXCLUDED.meaningful,
                  text_version=COALESCE(EXCLUDED.text_version,${t('sm_session_index')}.text_version),
                  text_revision=COALESCE(EXCLUDED.text_revision,${t('sm_session_index')}.text_revision),
                  synced_ms=COALESCE(EXCLUDED.synced_ms,${t('sm_session_index')}.synced_ms),
                  updated_at=${now}`}`
    },
    get identity() {
      return `SELECT identity FROM ${t('sm_session_index')} WHERE stream_id=$1`
    },
    get title() {
      return `SELECT COALESCE(NULLIF(title,''),source_title) AS title FROM ${t('sm_session_index')} WHERE stream_id=$1`
    },
    get binding() {
      return `SELECT * FROM ${t('sm_bindings')} WHERE binding_id=$1`
    },
    get lockedBinding() {
      return pg
        ? `SELECT * FROM ${t('sm_bindings')} WHERE binding_id=$1 FOR UPDATE`
        : `SELECT * FROM ${t('sm_bindings')} WHERE binding_id=$1${writeLock}`
    },
    get active() {
      return pg
        ? `SELECT * FROM ${t('sm_bindings')} WHERE binding_id=$1 AND owner_peer=$2 AND scope=$3::jsonb AND revoked_at IS NULL`
        : `SELECT * FROM ${t('sm_bindings')} WHERE binding_id=$1 AND owner_peer=$2 AND scope=$3 AND revoked_at IS NULL`
    },
    get claims() {
      return pg
        ? `SELECT * FROM ${t('sm_bindings')} WHERE stream_id=$1 AND owner_peer=$2 AND revoked_at IS NULL AND scope->>'kind'='project-session'`
        : `SELECT * FROM ${t('sm_bindings')} WHERE stream_id=$1 AND owner_peer=$2 AND revoked_at IS NULL AND scope->>'$.kind'='project-session'`
    },
    get claim() {
      return pg
        ? `INSERT INTO ${t('sm_bindings')}(binding_id,owner_id,owner_peer,scope,scope_revision,stream_id,selection,claimed_at,latest_snapshot_id,latest_source_revision)
           VALUES($1,$2,$3,$4::jsonb,1,$5,'entire-session',now(),$6,$7)
           ON CONFLICT(binding_id) DO UPDATE SET
             owner_id=$2,owner_peer=$3,scope=$4::jsonb,scope_revision=1,stream_id=$5,selection='entire-session',
             revoked_at=NULL,revoked_by=NULL,
             claimed_at=CASE WHEN ${t('sm_bindings')}.revoked_at IS NOT NULL THEN GREATEST(now(), ${t('sm_bindings')}.revoked_at + interval '1 millisecond') ELSE COALESCE(${t('sm_bindings')}.claimed_at,now()) END,
             latest_snapshot_id=$6,latest_source_revision=$7`
        : `INSERT INTO ${t('sm_bindings')}(binding_id,owner_id,owner_peer,scope,scope_revision,stream_id,selection,claimed_at,latest_snapshot_id,latest_source_revision)
           VALUES($1,$2,$3,$4,1,$5,'entire-session',${now},$6,$7)
           ${mysql
             ? `ON DUPLICATE KEY UPDATE
                  owner_id=$2,owner_peer=$3,scope=$4,scope_revision=1,stream_id=$5,selection='entire-session',
                  claimed_at=CASE WHEN ${t('sm_bindings')}.revoked_at IS NOT NULL THEN GREATEST(${now}, ${t('sm_bindings')}.revoked_at + 1) ELSE COALESCE(${t('sm_bindings')}.claimed_at,${now}) END,
                  latest_snapshot_id=$6,latest_source_revision=$7,revoked_at=NULL,revoked_by=NULL`
             : `ON CONFLICT(binding_id) DO UPDATE SET
                  owner_id=$2,owner_peer=$3,scope=$4,scope_revision=1,stream_id=$5,selection='entire-session',
                  revoked_at=NULL,revoked_by=NULL,
                  claimed_at=CASE WHEN ${t('sm_bindings')}.revoked_at IS NOT NULL THEN MAX(${now}, ${t('sm_bindings')}.revoked_at + 1) ELSE COALESCE(${t('sm_bindings')}.claimed_at,${now}) END,
                  latest_snapshot_id=$6,latest_source_revision=$7`}`
    },
    get revoke() {
      return pg
        ? `UPDATE ${t('sm_bindings')}
           SET revoked_at=GREATEST(now(), COALESCE(claimed_at, now()) + interval '1 millisecond'),
               revoked_by=$2
           WHERE binding_id=$1 AND revoked_at IS NULL
           RETURNING revoked_at`
        : `UPDATE ${t('sm_bindings')}
           SET revoked_at=${mysql ? 'GREATEST' : 'MAX'}(${now}, COALESCE(claimed_at, ${now}) + 1),
               revoked_by=$2
           WHERE binding_id=$1 AND revoked_at IS NULL`
    },
    get setBindingDomain() {
      return pg
        ? `UPDATE ${t('sm_bindings')} SET domain_key=$2,related_domain_keys=$3::jsonb,attribution_source=$4,base_domain_key=$5,base_attribution_source=$6 WHERE binding_id=$1`
        : `UPDATE ${t('sm_bindings')} SET domain_key=$2,related_domain_keys=$3,attribution_source=$4,base_domain_key=$5,base_attribution_source=$6 WHERE binding_id=$1`
    },
    get setBindingGrantOrigin() {
      return `UPDATE ${t('sm_bindings')} SET grant_origin=$2 WHERE binding_id=$1`
    },
    get advance() {
      return `UPDATE ${t('sm_bindings')} SET latest_snapshot_id=$2,latest_source_revision=$3 WHERE binding_id=$1 AND scope_revision=$4 AND (latest_snapshot_id IS NULL OR latest_source_revision<$3)`
    },
    get reserveGrant() {
      return `INSERT INTO ${t('sm_snapshot_grants')}(stream_id,capture_key) VALUES($1,$2) ${mysql ? 'ON DUPLICATE KEY UPDATE stream_id=stream_id' : 'ON CONFLICT DO NOTHING'}`
    },
    get approveCapture() {
      return `UPDATE ${t('sm_snapshot_grants')} SET binding_id=$3 WHERE stream_id=$1 AND capture_key=$2 AND binding_id IS NULL`
    },
    get attachSnapshot() {
      return pg
        ? `UPDATE ${t('sm_snapshot_grants')} SET snapshot_id=$3,source_revision=$4,root_sha=$5,snapshot=$6::jsonb,created_at=COALESCE($7::timestamptz,created_at) WHERE stream_id=$1 AND capture_key=$2 AND snapshot_id IS NULL`
        : `UPDATE ${t('sm_snapshot_grants')} SET snapshot_id=$3,source_revision=$4,root_sha=$5,snapshot=$6,created_at=COALESCE($7,created_at) WHERE stream_id=$1 AND capture_key=$2 AND snapshot_id IS NULL`
    },
    get confirmedSnapshot() {
      return `SELECT g.binding_id,g.snapshot_id,g.source_revision FROM ${t('sm_snapshot_grants')} g JOIN ${t('sm_bindings')} b ON b.binding_id=g.binding_id AND b.stream_id=g.stream_id WHERE g.stream_id=$1 AND g.capture_key=$2 AND g.snapshot_id IS NOT NULL AND g.source_revision IS NOT NULL AND b.revoked_at IS NULL`
    },
    get clearGrants() {
      return `DELETE FROM ${t('sm_snapshot_grants')} WHERE binding_id=$1`
    },
    get projectSnapshot() {
      return `SELECT snapshot,source_revision,root_sha FROM ${t('sm_snapshot_grants')} WHERE snapshot_id=$1 AND stream_id=$2 AND binding_id=$3 AND snapshot IS NOT NULL LIMIT 1`
    },
    get snapshotStreamById() {
      return `SELECT stream_id,source_revision FROM ${t('sm_snapshot_grants')} WHERE snapshot_id=$1 AND snapshot IS NOT NULL LIMIT 1`
    },
    get versions() {
      return `SELECT s.snapshot,s.created_at FROM ${t('sm_snapshot_grants')} s
        WHERE s.stream_id=$1 AND s.binding_id=$4 AND s.snapshot_id IS NOT NULL AND s.snapshot IS NOT NULL AND s.source_revision<$2
          AND s.capture_key=(
            SELECT MIN(g2.capture_key) FROM ${t('sm_snapshot_grants')} g2
            WHERE g2.stream_id=s.stream_id AND g2.binding_id=s.binding_id AND g2.snapshot_id=s.snapshot_id AND g2.snapshot IS NOT NULL
          )
        ORDER BY s.source_revision DESC LIMIT $3`
    },
    get projects() {
      return pg
        ? `SELECT b.*,s.identity,s.source_title,s.title,s.cwd,s.touched_files,s.turn_count,s.latest_preview,s.meaningful,s.text_version,s.text_revision,s.synced_ms,s.updated_at,v.snapshot,v.created_at AS synced_at,to_char(COALESCE(v.created_at,b.claimed_at,'1970-01-01T00:00:00Z'::timestamptz) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_ts_iso
           FROM ${t('sm_bindings')} b
           JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id
           ${latestGrant}
           WHERE b.owner_peer=$1 AND b.scope=$2::jsonb AND b.revoked_at IS NULL
             AND ($3::text IS NULL OR b.binding_id=$3)
             AND ($4::timestamptz IS NULL OR (COALESCE(v.created_at,b.claimed_at,'1970-01-01T00:00:00Z'::timestamptz),b.binding_id) < ($4::timestamptz,$5::text))
           ORDER BY COALESCE(v.created_at,b.claimed_at,'1970-01-01T00:00:00Z'::timestamptz) DESC, b.binding_id DESC LIMIT $6`
        : `SELECT b.*,s.identity,s.source_title,s.title,s.cwd,s.touched_files,s.turn_count,s.latest_preview,s.meaningful,s.text_version,s.text_revision,s.synced_ms,s.updated_at,v.snapshot,v.created_at AS synced_at,COALESCE(v.created_at,b.claimed_at,0) AS sort_ts_iso
           FROM ${t('sm_bindings')} b
           JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id
           ${latestGrant}
           WHERE b.owner_peer=$1 AND b.scope=$2 AND b.revoked_at IS NULL
             AND ($3 IS NULL OR b.binding_id=$3)
             AND ($4 IS NULL OR (COALESCE(v.created_at,b.claimed_at,0),b.binding_id) < ($4,$5))
           ORDER BY COALESCE(v.created_at,b.claimed_at,0) DESC, b.binding_id DESC LIMIT $6`
    },
    get projectBindingByIdOrNative() {
      return pg
        ? `SELECT b.*,s.identity,s.source_title,s.source_created_at,s.indexed_revision,s.adapter_id,s.tool,s.title,s.cwd,s.repo_identity,s.touched_files,s.turn_count,s.latest_preview,s.meaningful,s.updated_at,s.text_version,s.text_revision,s.synced_ms,v.source_revision AS native_revision,v.created_at AS synced_at
           FROM ${t('sm_bindings')} b
           JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id
           ${latestGrant}
           WHERE b.owner_peer=$1 AND b.scope=$2::jsonb AND b.revoked_at IS NULL
             AND (b.binding_id=$3 OR s.identity->>'nativeSessionId'=$3)
           ORDER BY CASE WHEN b.binding_id=$3 THEN 0 ELSE 1 END LIMIT 2`
        : `SELECT b.*,s.identity,s.source_title,s.source_created_at,s.indexed_revision,s.adapter_id,s.tool,s.title,s.cwd,s.repo_identity,s.touched_files,s.turn_count,s.latest_preview,s.meaningful,s.updated_at,s.text_version,s.text_revision,s.synced_ms,v.source_revision AS native_revision,v.created_at AS synced_at
           FROM ${t('sm_bindings')} b
           JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id
           ${latestGrant}
           WHERE b.owner_peer=$1 AND b.scope=$2 AND b.revoked_at IS NULL
             AND (b.binding_id=$3 OR s.identity->>'$.nativeSessionId'=$3)
           ORDER BY CASE WHEN b.binding_id=$3 THEN 0 ELSE 1 END LIMIT 2`
    },
    get findBindingByNative() {
      return pg
        ? `SELECT b.*,s.identity FROM ${t('sm_bindings')} b JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id WHERE b.owner_id=$1 AND b.owner_peer=$2 AND b.scope=$3::jsonb AND b.revoked_at IS NULL AND (lower(COALESCE(s.identity->>'adapterId',''))=$4 OR lower(COALESCE(s.identity->>'adapterId',''))='agent-adapter-' || $4) AND s.identity->>'nativeSessionId'=$5 LIMIT 1`
        : `SELECT b.*,s.identity FROM ${t('sm_bindings')} b JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id WHERE b.owner_id=$1 AND b.owner_peer=$2 AND b.scope=$3 AND b.revoked_at IS NULL AND (lower(COALESCE(s.identity->>'$.adapterId',''))=$4 OR lower(COALESCE(s.identity->>'$.adapterId',''))=${mysql ? "CONCAT('agent-adapter-', $4)" : "'agent-adapter-' || $4"}) AND s.identity->>'$.nativeSessionId'=$5 LIMIT 1`
    },
    get findAnyBindingByNative() {
      return pg
        ? `SELECT b.*,s.identity FROM ${t('sm_bindings')} b JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id WHERE b.owner_id=$1 AND b.owner_peer=$2 AND b.scope=$3::jsonb AND (lower(COALESCE(s.identity->>'adapterId',''))=$4 OR lower(COALESCE(s.identity->>'adapterId',''))='agent-adapter-' || $4) AND s.identity->>'nativeSessionId'=$5 ORDER BY (b.revoked_at IS NULL) DESC, b.claimed_at DESC LIMIT 1`
        : `SELECT b.*,s.identity FROM ${t('sm_bindings')} b JOIN ${t('sm_session_index')} s ON s.stream_id=b.stream_id WHERE b.owner_id=$1 AND b.owner_peer=$2 AND b.scope=$3 AND (lower(COALESCE(s.identity->>'$.adapterId',''))=$4 OR lower(COALESCE(s.identity->>'$.adapterId',''))=${mysql ? "CONCAT('agent-adapter-', $4)" : "'agent-adapter-' || $4"}) AND s.identity->>'$.nativeSessionId'=$5 ORDER BY CASE WHEN b.revoked_at IS NULL THEN 0 ELSE 1 END ASC, b.claimed_at DESC LIMIT 1`
    },
    get addNode() {
      return pg
        ? `INSERT INTO ${t('sm_session_nodes')}(node_id,owner_id,owner_peer,adapter_id,instance_id,native_session_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`
        : `INSERT INTO ${t('sm_session_nodes')}(node_id,owner_id,owner_peer,adapter_id,instance_id,native_session_id) VALUES($1,$2,$3,$4,$5,$6) ${mysql ? 'ON DUPLICATE KEY UPDATE node_id=node_id' : 'ON CONFLICT DO NOTHING'}`
    },
    get node() {
      return `SELECT * FROM ${t('sm_session_nodes')} WHERE owner_id=$1 AND owner_peer=$2 AND adapter_id=$3 AND instance_id=$4 AND native_session_id=$5`
    },
    get derive() {
      return pg
        ? `INSERT INTO ${t('sm_derivations')}(derivation_id,owner_id,owner_peer,parent_snapshot_id,parent_stream_id,parent_source_revision,child_node_id,request_id,origin,scope,binding_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11) ON CONFLICT DO NOTHING`
        : `INSERT INTO ${t('sm_derivations')}(derivation_id,owner_id,owner_peer,parent_snapshot_id,parent_stream_id,parent_source_revision,child_node_id,request_id,origin,scope,binding_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ${mysql ? 'ON DUPLICATE KEY UPDATE derivation_id=derivation_id' : 'ON CONFLICT DO NOTHING'}`
    },
    get derivation() {
      return `SELECT * FROM ${t('sm_derivations')} WHERE child_node_id=$1`
    },
    get dependentSessions() {
      return pg
        ? `SELECT b.binding_id AS session_id,b.owner_id,COALESCE(NULLIF(s0.title,''),s0.source_title) AS title,d.created_at FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id JOIN ${t('sm_session_index')} s0 ON s0.owner_id=n.owner_id AND s0.owner_peer=n.owner_peer AND s0.identity->>'adapterId'=n.adapter_id AND s0.identity->>'instanceId'=n.instance_id AND s0.identity->>'nativeSessionId'=n.native_session_id JOIN ${t('sm_bindings')} b ON b.stream_id=s0.stream_id AND b.scope=$2::jsonb AND b.revoked_at IS NULL WHERE d.parent_stream_id=$1 AND d.owner_peer=$3 ORDER BY d.created_at`
        : `SELECT b.binding_id AS session_id,b.owner_id,COALESCE(NULLIF(s0.title,''),s0.source_title) AS title,d.created_at FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id JOIN ${t('sm_session_index')} s0 ON s0.owner_id=n.owner_id AND s0.owner_peer=n.owner_peer AND s0.identity->>'$.adapterId'=n.adapter_id AND s0.identity->>'$.instanceId'=n.instance_id AND s0.identity->>'$.nativeSessionId'=n.native_session_id JOIN ${t('sm_bindings')} b ON b.stream_id=s0.stream_id AND b.scope=$2 AND b.revoked_at IS NULL WHERE d.parent_stream_id=$1 AND d.owner_peer=$3 ORDER BY d.created_at`
    },
    get children() {
      return pg
        ? `SELECT d.*,n.adapter_id,n.instance_id,n.native_session_id,(SELECT b.binding_id FROM ${t('sm_session_index')} src JOIN ${t('sm_bindings')} b ON b.stream_id=src.stream_id AND b.revoked_at IS NULL WHERE src.owner_id=n.owner_id AND src.owner_peer=n.owner_peer AND src.identity->>'adapterId'=n.adapter_id AND src.identity->>'instanceId'=n.instance_id AND src.identity->>'nativeSessionId'=n.native_session_id AND b.scope=$3::jsonb LIMIT 1) AS session_id FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id WHERE d.parent_stream_id=$1 AND d.owner_peer=$2 AND d.derivation_id>$4 ORDER BY d.derivation_id LIMIT $5`
        : `SELECT d.*,n.adapter_id,n.instance_id,n.native_session_id,(SELECT b.binding_id FROM ${t('sm_session_index')} src JOIN ${t('sm_bindings')} b ON b.stream_id=src.stream_id AND b.revoked_at IS NULL WHERE src.owner_id=n.owner_id AND src.owner_peer=n.owner_peer AND src.identity->>'$.adapterId'=n.adapter_id AND src.identity->>'$.instanceId'=n.instance_id AND src.identity->>'$.nativeSessionId'=n.native_session_id AND b.scope=$3 LIMIT 1) AS session_id FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id WHERE d.parent_stream_id=$1 AND d.owner_peer=$2 AND d.derivation_id>$4 ORDER BY d.derivation_id LIMIT $5`
    },
    get snapshotChildren() {
      return pg
        ? `SELECT d.*,n.adapter_id,n.instance_id,n.native_session_id,(SELECT b.binding_id FROM ${t('sm_session_index')} src JOIN ${t('sm_bindings')} b ON b.stream_id=src.stream_id AND b.revoked_at IS NULL WHERE src.owner_id=n.owner_id AND src.owner_peer=n.owner_peer AND src.identity->>'adapterId'=n.adapter_id AND src.identity->>'instanceId'=n.instance_id AND src.identity->>'nativeSessionId'=n.native_session_id AND b.scope=$4::jsonb LIMIT 1) AS session_id FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id WHERE d.parent_snapshot_id=$1 AND d.parent_stream_id=$2 AND d.owner_peer=$3 AND d.derivation_id>$5 ORDER BY d.derivation_id LIMIT $6`
        : `SELECT d.*,n.adapter_id,n.instance_id,n.native_session_id,(SELECT b.binding_id FROM ${t('sm_session_index')} src JOIN ${t('sm_bindings')} b ON b.stream_id=src.stream_id AND b.revoked_at IS NULL WHERE src.owner_id=n.owner_id AND src.owner_peer=n.owner_peer AND src.identity->>'$.adapterId'=n.adapter_id AND src.identity->>'$.instanceId'=n.instance_id AND src.identity->>'$.nativeSessionId'=n.native_session_id AND b.scope=$4 LIMIT 1) AS session_id FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id WHERE d.parent_snapshot_id=$1 AND d.parent_stream_id=$2 AND d.owner_peer=$3 AND d.derivation_id>$5 ORDER BY d.derivation_id LIMIT $6`
    },
    get personalDerivations() {
      return `SELECT n.native_session_id,MAX(d.created_at) AS recorded_at FROM ${t('sm_derivations')} d
        JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id
        WHERE d.owner_id=$1 AND n.owner_id=$1 AND d.owner_peer=$2 AND n.owner_peer=$2
          AND ${pg ? "d.scope->>'kind'" : "d.scope->>'$.kind'"}='personal-session'
          AND ${pg ? 'n.native_session_id=ANY($3::text[])' : `n.native_session_id IN (${list('$3')})`}
        GROUP BY n.native_session_id`
    },
    get parentEdge() {
      return pg
        ? `SELECT d.* FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id
           WHERE d.owner_peer=$1 AND n.adapter_id=$2 AND n.instance_id=$3 AND n.native_session_id=$4
             AND (($5::text IS NOT NULL AND d.owner_id=$5) OR ($6::jsonb IS NOT NULL AND d.scope=$6::jsonb))`
        : `SELECT d.* FROM ${t('sm_derivations')} d JOIN ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id
           WHERE d.owner_peer=$1 AND n.adapter_id=$2 AND n.instance_id=$3 AND n.native_session_id=$4
             AND (($5 IS NOT NULL AND d.owner_id=$5) OR ($6 IS NOT NULL AND d.scope=$6))`
    },
    get parentClaim() {
      return pg
        ? `SELECT binding_id FROM ${t('sm_bindings')} WHERE stream_id=$2 AND scope=$1::jsonb AND revoked_at IS NULL`
        : `SELECT binding_id FROM ${t('sm_bindings')} WHERE stream_id=$2 AND scope=$1 AND revoked_at IS NULL`
    },
    get childCounts() {
      const join = tx.dialect === 'sqlite' ? 'CROSS JOIN' : 'JOIN'
      const native = tx.dialect === 'sqlite' ? `CAST(${field('src', 'nativeSessionId')} AS TEXT)` : field('src', 'nativeSessionId')
      return `SELECT d.parent_stream_id,COUNT(*) AS cnt
        FROM ${t('sm_derivations')} d
        ${join} ${t('sm_session_nodes')} n ON n.node_id=d.child_node_id
        ${join} ${t('sm_session_index')} src ON src.owner_id=n.owner_id AND src.owner_peer=n.owner_peer
          AND ${field('src', 'adapterId')}=n.adapter_id AND ${field('src', 'instanceId')}=n.instance_id AND ${native}=n.native_session_id
          ${mysql ? `AND CAST(${native} AS CHAR(256)) COLLATE utf8mb4_0900_bin=n.native_session_id` : ''}
        ${join} ${t('sm_bindings')} cb ${streamIndex} ON cb.stream_id=src.stream_id
          AND cb.scope=${pg ? '$2::jsonb' : '$2'} AND cb.revoked_at IS NULL
        WHERE ${pg ? 'd.parent_stream_id=ANY($1::text[])' : `d.parent_stream_id IN (${list('$1')})`}
          AND d.owner_peer=$3 GROUP BY d.parent_stream_id`
    },
    get projectParents() {
      const scope = pg ? '$2::jsonb' : '$2'
      return `SELECT src.stream_id,d.parent_source_revision,pb.binding_id AS parent_session_id,
          pb.owner_id AS parent_owner_id,COALESCE(NULLIF(ps.title,''),ps.source_title) AS parent_title
        FROM ${t('sm_session_index')} src
        JOIN ${t('sm_session_nodes')} n ON n.owner_id=src.owner_id AND n.owner_peer=src.owner_peer
          AND n.adapter_id=${field('src', 'adapterId')} AND n.instance_id=${field('src', 'instanceId')} AND n.native_session_id=${field('src', 'nativeSessionId')}
          ${mysql ? `AND n.identity_digest=UNHEX(SHA2(CONCAT_WS(CHAR(0),src.owner_id,src.owner_peer,${field('src', 'adapterId')},${field('src', 'instanceId')},${field('src', 'nativeSessionId')}),256))` : ''}
        JOIN ${t('sm_derivations')} d ON d.child_node_id=n.node_id AND d.owner_peer=$1 AND d.scope=${scope}
        LEFT JOIN ${t('sm_bindings')} pb ${streamIndex} ON pb.stream_id=d.parent_stream_id AND pb.owner_peer=d.owner_peer AND pb.scope=${scope} AND pb.revoked_at IS NULL
        LEFT JOIN ${t('sm_session_index')} ps ON ps.stream_id=pb.stream_id
        WHERE src.owner_peer=$1 AND ${pg ? 'src.stream_id=ANY($3::text[])' : `src.stream_id IN (${list('$3')})`}`
    },
    get references() {
      return `SELECT label,task_id,node_id,link_id,created_by,created_at FROM ${t('sm_references')} WHERE project_id=$1 AND session_id=$2 AND removed_at IS NULL ORDER BY created_at`
    },
    get reference() {
      return pg
        ? `SELECT created_at,removed_at FROM ${t('sm_references')} WHERE reference_id=$1 FOR UPDATE`
        : `SELECT created_at,removed_at FROM ${t('sm_references')} WHERE reference_id=$1${writeLock}`
    },
    get referenceByLinkId() {
      return pg
        ? `SELECT reference_id,project_id,session_id,task_id,node_id,round_id,link_id,created_by,created_at,removed_at FROM ${t('sm_references')} WHERE link_id=$1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`
        : `SELECT reference_id,project_id,session_id,task_id,node_id,round_id,link_id,created_by,created_at,removed_at FROM ${t('sm_references')} WHERE link_id=$1 ORDER BY created_at DESC LIMIT 1${writeLock}`
    },
    get link() {
      return pg
        ? `INSERT INTO ${t('sm_references')}(reference_id,project_id,session_id,kind,label,task_id,node_id,round_id,link_id,created_by,task_title,display_key,node_title,primary_domain,related_domains) VALUES($1,$2,$3,'task-link',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb) ON CONFLICT(reference_id) DO UPDATE SET removed_at=NULL,label=EXCLUDED.label,task_id=COALESCE(EXCLUDED.task_id,${t('sm_references')}.task_id),node_id=COALESCE(EXCLUDED.node_id,${t('sm_references')}.node_id),round_id=COALESCE(EXCLUDED.round_id,${t('sm_references')}.round_id),link_id=COALESCE(EXCLUDED.link_id,${t('sm_references')}.link_id),task_title=COALESCE(EXCLUDED.task_title,${t('sm_references')}.task_title),display_key=COALESCE(EXCLUDED.display_key,${t('sm_references')}.display_key),node_title=COALESCE(EXCLUDED.node_title,${t('sm_references')}.node_title),primary_domain=COALESCE(EXCLUDED.primary_domain,${t('sm_references')}.primary_domain),related_domains=CASE WHEN jsonb_array_length(EXCLUDED.related_domains)>0 THEN EXCLUDED.related_domains ELSE ${t('sm_references')}.related_domains END`
        : `INSERT INTO ${t('sm_references')}(reference_id,project_id,session_id,kind,label,task_id,node_id,round_id,link_id,created_by,task_title,display_key,node_title,primary_domain,related_domains) VALUES($1,$2,$3,'task-link',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ${mysql
          ? `ON DUPLICATE KEY UPDATE removed_at=NULL,label=VALUES(label),task_id=COALESCE(VALUES(task_id),${t('sm_references')}.task_id),node_id=COALESCE(VALUES(node_id),${t('sm_references')}.node_id),round_id=COALESCE(VALUES(round_id),${t('sm_references')}.round_id),link_id=COALESCE(VALUES(link_id),${t('sm_references')}.link_id),task_title=COALESCE(VALUES(task_title),${t('sm_references')}.task_title),display_key=COALESCE(VALUES(display_key),${t('sm_references')}.display_key),node_title=COALESCE(VALUES(node_title),${t('sm_references')}.node_title),primary_domain=COALESCE(VALUES(primary_domain),${t('sm_references')}.primary_domain),related_domains=VALUES(related_domains)`
          : `ON CONFLICT(reference_id) DO UPDATE SET removed_at=NULL,label=EXCLUDED.label,task_id=COALESCE(EXCLUDED.task_id,${t('sm_references')}.task_id),node_id=COALESCE(EXCLUDED.node_id,${t('sm_references')}.node_id),round_id=COALESCE(EXCLUDED.round_id,${t('sm_references')}.round_id),link_id=COALESCE(EXCLUDED.link_id,${t('sm_references')}.link_id),task_title=COALESCE(EXCLUDED.task_title,${t('sm_references')}.task_title),display_key=COALESCE(EXCLUDED.display_key,${t('sm_references')}.display_key),node_title=COALESCE(EXCLUDED.node_title,${t('sm_references')}.node_title),primary_domain=COALESCE(EXCLUDED.primary_domain,${t('sm_references')}.primary_domain),related_domains=CASE WHEN EXCLUDED.related_domains<>'[]' THEN EXCLUDED.related_domains ELSE ${t('sm_references')}.related_domains END`}`
    },
    get unlink() {
      return pg
        ? `UPDATE ${t('sm_references')} SET removed_at=now() WHERE reference_id=$1 AND project_id=$2 AND removed_at IS NULL`
        : `UPDATE ${t('sm_references')} SET removed_at=${now} WHERE reference_id=$1 AND project_id=$2 AND removed_at IS NULL`
    },
    get referenceSession() {
      return `SELECT session_id FROM ${t('sm_references')} WHERE reference_id=$1 AND project_id=$2`
    },
    get activeReferenceForScope() {
      return `SELECT reference_id,link_id FROM ${t('sm_references')} WHERE project_id=$1 AND session_id=$2 AND task_id=$3 AND node_id ${mysql ? '<=>' : 'IS NOT DISTINCT FROM'} $4 AND removed_at IS NULL ORDER BY created_at ASC LIMIT 1`
    },
    get updateTaskMeta() {
      return pg
        ? `UPDATE ${t('sm_references')} SET task_title=COALESCE($3,task_title),display_key=COALESCE($4,display_key),node_title=COALESCE($5,node_title),primary_domain=$6,related_domains=$7::jsonb WHERE project_id=$1 AND task_id=$2 AND removed_at IS NULL RETURNING session_id`
        : `UPDATE ${t('sm_references')} SET task_title=COALESCE($3,task_title),display_key=COALESCE($4,display_key),node_title=COALESCE($5,node_title),primary_domain=$6,related_domains=$7 WHERE project_id=$1 AND task_id=$2 AND removed_at IS NULL`
    },
    get updatePendingTaskMeta() {
      return pg
        ? `UPDATE ${t('sm_pending_task_links')} SET task_title=COALESCE($3,task_title),display_key=COALESCE($4,display_key),node_title=COALESCE($5,node_title),primary_domain=$6,related_domains=$7::jsonb WHERE project_id=$1 AND task_id=$2`
        : `UPDATE ${t('sm_pending_task_links')} SET task_title=COALESCE($3,task_title),display_key=COALESCE($4,display_key),node_title=COALESCE($5,node_title),primary_domain=$6,related_domains=$7 WHERE project_id=$1 AND task_id=$2`
    },
    get sessionsForTask() {
      return `SELECT DISTINCT session_id FROM ${t('sm_references')} WHERE project_id=$1 AND task_id=$2 AND removed_at IS NULL`
    },
    get referencesForTask() {
      return `SELECT reference_id,session_id,task_id,node_id,round_id,link_id,created_by,created_at FROM ${t('sm_references')} WHERE project_id=$1 AND task_id=$2 AND removed_at IS NULL ORDER BY created_at ASC`
    },
    get links() {
      return pg
        ? `SELECT reference_id,session_id,task_id,node_id,link_id,label,task_title,display_key,node_title,primary_domain,related_domains,created_by,created_at FROM ${t('sm_references')} WHERE project_id=$1 AND session_id=ANY($2::text[]) AND removed_at IS NULL ORDER BY created_at ASC,reference_id ASC`
        : `SELECT reference_id,session_id,task_id,node_id,link_id,label,task_title,display_key,node_title,primary_domain,related_domains,created_by,created_at FROM ${t('sm_references')} WHERE project_id=$1 AND session_id IN (${list('$2')}) AND removed_at IS NULL ORDER BY created_at ASC,reference_id ASC`
    },
    get linksForSession() {
      return `SELECT reference_id,session_id,task_id,node_id,link_id,label,task_title,display_key,node_title,primary_domain,related_domains,created_by,created_at FROM ${t('sm_references')} WHERE project_id=$1 AND session_id=$2 AND removed_at IS NULL ORDER BY created_at ASC`
    },
    get pendingTaskLinkForScope() {
      return `SELECT link_id FROM ${t('sm_pending_task_links')} WHERE owner_id=$1 AND adapter_id=$2 AND native_session_id=$3 AND project_id=$4 AND task_id=$5 AND node_id ${mysql ? '<=>' : 'IS NOT DISTINCT FROM'} $6 ORDER BY created_at ASC LIMIT 1`
    },
    get upsertPendingTaskLink() {
      return pg
        ? `INSERT INTO ${t('sm_pending_task_links')}(owner_id,adapter_id,native_session_id,project_id,task_id,node_id,round_id,link_id,label,task_title,display_key,node_title,primary_domain,related_domains) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb) ON CONFLICT(owner_id,adapter_id,native_session_id,project_id,task_id,link_id) DO UPDATE SET node_id=COALESCE(EXCLUDED.node_id,${t('sm_pending_task_links')}.node_id),round_id=COALESCE(EXCLUDED.round_id,${t('sm_pending_task_links')}.round_id),label=EXCLUDED.label,task_title=COALESCE(EXCLUDED.task_title,${t('sm_pending_task_links')}.task_title),display_key=COALESCE(EXCLUDED.display_key,${t('sm_pending_task_links')}.display_key),node_title=COALESCE(EXCLUDED.node_title,${t('sm_pending_task_links')}.node_title),primary_domain=COALESCE(EXCLUDED.primary_domain,${t('sm_pending_task_links')}.primary_domain),related_domains=EXCLUDED.related_domains`
        : `INSERT INTO ${t('sm_pending_task_links')}(owner_id,adapter_id,native_session_id,project_id,task_id,node_id,round_id,link_id,label,task_title,display_key,node_title,primary_domain,related_domains) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ${mysql
          ? `ON DUPLICATE KEY UPDATE node_id=COALESCE(VALUES(node_id),${t('sm_pending_task_links')}.node_id),round_id=COALESCE(VALUES(round_id),${t('sm_pending_task_links')}.round_id),label=VALUES(label),task_title=COALESCE(VALUES(task_title),${t('sm_pending_task_links')}.task_title),display_key=COALESCE(VALUES(display_key),${t('sm_pending_task_links')}.display_key),node_title=COALESCE(VALUES(node_title),${t('sm_pending_task_links')}.node_title),primary_domain=COALESCE(VALUES(primary_domain),${t('sm_pending_task_links')}.primary_domain),related_domains=VALUES(related_domains)`
          : `ON CONFLICT(owner_id,adapter_id,native_session_id,project_id,task_id,link_id) DO UPDATE SET node_id=COALESCE(EXCLUDED.node_id,${t('sm_pending_task_links')}.node_id),round_id=COALESCE(EXCLUDED.round_id,${t('sm_pending_task_links')}.round_id),label=EXCLUDED.label,task_title=COALESCE(EXCLUDED.task_title,${t('sm_pending_task_links')}.task_title),display_key=COALESCE(EXCLUDED.display_key,${t('sm_pending_task_links')}.display_key),node_title=COALESCE(EXCLUDED.node_title,${t('sm_pending_task_links')}.node_title),primary_domain=COALESCE(EXCLUDED.primary_domain,${t('sm_pending_task_links')}.primary_domain),related_domains=EXCLUDED.related_domains`}`
    },
    get pendingTaskLinksForSession() {
      return `SELECT * FROM ${t('sm_pending_task_links')} WHERE owner_id=$1 AND adapter_id=$2 AND native_session_id=$3 AND project_id=$4 ORDER BY created_at ASC`
    },
    get deletePendingTaskLinksForSession() {
      return `DELETE FROM ${t('sm_pending_task_links')} WHERE owner_id=$1 AND adapter_id=$2 AND native_session_id=$3 AND project_id=$4`
    },
    get counts() {
      return `SELECT
        (SELECT COUNT(*) FROM ${t('sm_session_index')}) AS sessions,
        (SELECT COUNT(*) FROM ${t('sm_bindings')} WHERE revoked_at IS NULL) AS active_bindings,
        (SELECT COUNT(*) FROM ${t('sm_snapshot_grants')} WHERE binding_id IS NOT NULL AND snapshot_id IS NOT NULL) AS granted_snapshots,
        (SELECT COUNT(*) FROM ${t('sm_references')} WHERE removed_at IS NULL) AS active_references,
        (SELECT COUNT(*) FROM ${t('sm_pending_task_links')}) AS pending_task_links,
        (SELECT COUNT(*) FROM ${t('sm_derivations')}) AS derivations`
    },
  }
}

type Command = keyof ReturnType<typeof statements>
const jsonFields = new Set(['scope', 'snapshot', 'identity', 'result', 'related_domain_keys', 'related_domains', 'touched_files'])
const boolFields = new Set(['meaningful'])

export function sessionManagementStore(tx: Tx) {
  const sql = statements(tx)
  async function query<Row = Record<string, unknown>>(command: Command | { sql: string; values: unknown[] }, values: unknown[] = []) {
    const statement = typeof command === 'string' ? sql[command] : command.sql
    if (typeof command !== 'string') values = command.values
    if (tx.dialect === 'postgres') return tx.query<Row>(statement, values)
    const args = values.map(value => {
      if (Array.isArray(value)) return JSON.stringify(value)
      if (typeof value === 'boolean') return value ? 1 : 0
      return value
    })
    if (command === 'projects' && typeof args[3] === 'string') args[3] = Date.parse(args[3])
    let result = await tx.query<Row>(...params(tx, statement, args))
    if (command === 'lock' && result.rows.length !== 1) throw new Error('missing session-management write fence')
    if (command === 'revoke' && result.rowCount === 1) {
      result = await tx.query<Row>(`SELECT revoked_at FROM ${tableName(tx, 'sm_bindings')} WHERE binding_id=?`, [args[0]])
    }
    for (const item of result.rows) {
      const row = item as Record<string, unknown>
      for (const [name, value] of Object.entries(row)) {
        if (value == null) continue
        if (jsonFields.has(name)) row[name] = decodeJson(tx, value)
        if (name.endsWith('_at')) row[name] = new Date(Number(value))
        if (name === 'sort_ts_iso') row[name] = new Date(Number(value)).toISOString()
        if (boolFields.has(name)) row[name] = Boolean(value)
      }
    }
    return result
  }
  return { query }
}

export async function recordSnapshotGrant(
  tx: Tx,
  streamId: string,
  key: string,
  grant: {
    bindingId?: string
    snapshotId?: string
    sourceRevision?: number
    rootSha?: string
    snapshot?: SharedSnapshotRef
    createdAt?: Date | string | number | null
  },
): Promise<{ binding_id: string; snapshot_id: string; source_revision: string | number } | undefined> {
  const store = sessionManagementStore(tx)
  await store.query('reserveGrant', [streamId, key])
  if (grant.bindingId) await store.query('approveCapture', [streamId, key, grant.bindingId])
  if (grant.snapshotId && grant.snapshot && grant.sourceRevision !== undefined && grant.rootSha) {
    await store.query('attachSnapshot', [
      streamId,
      key,
      grant.snapshotId,
      grant.sourceRevision,
      grant.rootSha,
      JSON.stringify(grant.snapshot),
      normalizeTimestampParam(tx, grant.createdAt),
    ])
  }
  const confirmed = (await store.query<{ binding_id: string; snapshot_id: string; source_revision: string | number }>('confirmedSnapshot', [streamId, key])).rows[0]
  if (confirmed) await store.query('advance', [confirmed.binding_id, confirmed.snapshot_id, confirmed.source_revision, 1])
  return confirmed
}
