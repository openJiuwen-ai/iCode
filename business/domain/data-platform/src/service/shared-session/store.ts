// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseTransaction as Tx } from '@icode-teams/plugin-sdk/host'
import { tableName, params, decodeJson } from '@icode-teams/plugin-sdk/host'

function statements(tx: Tx) {
  const t = (name: string) => tableName(tx, name)
  const pg = tx.dialect === 'postgres', mysql = tx.dialect === 'mysql'
  const now = mysql ? 'CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS SIGNED)' : "CAST(unixepoch('subsec')*1000 AS INTEGER)"
  const list = (key: string) => mysql ? `SELECT item FROM JSON_TABLE(${key}, '$[*]' COLUMNS(item VARCHAR(256) COLLATE utf8mb4_0900_bin PATH '$')) AS items` : `SELECT value FROM json_each(${key})`
  const writeLock = mysql ? ' FOR UPDATE' : ''
  const textIndex = `SELECT ti.*,h.version AS text_version,h.revision AS text_revision,h.synced_ms FROM ${t('ss_text_index')} ti LEFT JOIN ${t('ss_text_heads')} h ON h.stream_id=ti.stream_id`
  const personalScopePredicate = pg ? "b.scope->>'kind'='personal-session'" : "b.scope->>'$.kind'='personal-session'"
  return {
    get ownedSnapshot() { return `SELECT snapshot FROM ${t('ss_snapshots')} WHERE binding_id=$1 AND scope_revision=$2 AND stream_id=$3 AND source_revision=$4` },
    get ownedBySnapshot() { return `SELECT b.scope,s.snapshot FROM ${t('ss_snapshots')} s JOIN ${t('ss_bindings')} b ON b.binding_id=s.binding_id WHERE s.snapshot_id=$1 AND b.owner_id=$2` },
    get snapshot() { return `SELECT snapshot FROM ${t('ss_snapshots')} WHERE snapshot_id=$1` },
    get tree() { return pg ? `WITH RECURSIVE reachable(sha256) AS (
      SELECT $2::text UNION SELECT r.child_sha FROM ${t('ss_object_refs')} r JOIN reachable p ON r.parent_sha=p.sha256 WHERE r.stream_id=$1
    ) SELECT sha256 FROM reachable LIMIT 1025`
      : `WITH RECURSIVE reachable(sha256) AS (
      SELECT CAST($2 AS CHAR(64))${mysql ? ' COLLATE utf8mb4_0900_bin' : ''} UNION SELECT r.child_sha FROM ${t('ss_object_refs')} r JOIN reachable p ON r.parent_sha=p.sha256 WHERE r.stream_id=$1
    ) SELECT sha256 FROM reachable LIMIT 1025` },
    get objects() { return pg ? `SELECT * FROM ${t('ss_objects')} WHERE stream_id=$1 AND sha256=ANY($2::text[])`
      : `SELECT * FROM ${t('ss_objects')} WHERE stream_id=$1 AND sha256 IN (${list('$2')})` },
    get binding() { return `SELECT * FROM ${t('ss_bindings')} WHERE binding_id=$1` },
    get bindingSnapshot() { return `SELECT snapshot FROM ${t('ss_snapshots')} WHERE snapshot_id=$1 AND binding_id=$2 AND scope_revision=$3` },
    get publication() { return `SELECT * FROM ${t('ss_publications')} WHERE publication_id=$1 AND binding_id=$2 AND scope_revision=$3` },
    get lock() { return pg ? `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`
      : `SELECT id FROM ${t('ss_write_lock')} WHERE id=1${writeLock}` },
    get receipt() { return `SELECT request_digest,result FROM ${t('ss_receipts')} WHERE owner_id=$1 AND owner_peer=$2 AND operation_id=$3` },
    get saveReceipt() { return pg ? `INSERT INTO ${t('ss_receipts')}(owner_id,owner_peer,operation_id,binding_id,scope,request_digest,result) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb)`
      : `INSERT INTO ${t('ss_receipts')}(owner_id,owner_peer,operation_id,binding_id,scope,request_digest,result) VALUES($1,$2,$3,$4,$5,$6,$7)` },
    get object() { return `SELECT * FROM ${t('ss_objects')} WHERE stream_id=$1 AND sha256=$2` },
    get objectRef() { return `SELECT 1 FROM ${t('ss_object_refs')} WHERE stream_id=$1 AND parent_sha=$2 AND child_sha=$3 LIMIT 1` },
    get verifiedObject() { return `SELECT * FROM ${t('ss_objects')} WHERE stream_id=$1 AND sha256=$2 AND verified=true` },
    get lockedBinding() { return pg ? `SELECT * FROM ${t('ss_bindings')} WHERE binding_id=$1 FOR UPDATE`
      : `SELECT * FROM ${t('ss_bindings')} WHERE binding_id=$1${writeLock}` },
    get continuation() { return `SELECT s.snapshot,s.stream_id,s.source_revision,src.owner_id FROM ${t('ss_snapshots')} s JOIN ${t('ss_sources')} src ON src.stream_id=s.stream_id WHERE snapshot_id=$1` },
    get register() { return pg ? `INSERT INTO ${t('ss_sources')}(stream_id,owner_id,owner_peer,identity,continued_from) VALUES($1,$2,$3,$4::jsonb,$5::jsonb) ON CONFLICT DO NOTHING`
      : `INSERT INTO ${t('ss_sources')}(stream_id,owner_id,owner_peer,identity,continued_from) VALUES($1,$2,$3,$4,$5) ${mysql ? 'ON DUPLICATE KEY UPDATE stream_id=stream_id' : 'ON CONFLICT DO NOTHING'}` },
    get source() { return pg ? `SELECT * FROM ${t('ss_sources')} WHERE stream_id=$1 FOR UPDATE`
      : `SELECT * FROM ${t('ss_sources')} WHERE stream_id=$1${writeLock}` },
    get setParent() { return pg ? `UPDATE ${t('ss_sources')} SET continued_from=$2::jsonb WHERE stream_id=$1 AND continued_from IS NULL`
      : `UPDATE ${t('ss_sources')} SET continued_from=$2 WHERE stream_id=$1 AND continued_from IS NULL` },
    get setTitle() { return `UPDATE ${t('ss_sources')} SET title=$2 WHERE stream_id=$1` },
    get ownedIdentity() { return `SELECT identity FROM ${t('ss_sources')} WHERE stream_id=$1 AND owner_id=$2` },
    get bind() { return pg ? `INSERT INTO ${t('ss_bindings')}(binding_id,owner_id,owner_peer,scope,scope_revision,stream_id,selection) VALUES($1,$2,$3,$4::jsonb,$5,$6,$7) ON CONFLICT DO NOTHING`
      : `INSERT INTO ${t('ss_bindings')}(binding_id,owner_id,owner_peer,scope,scope_revision,stream_id,selection) VALUES($1,$2,$3,$4,$5,$6,$7) ${mysql ? 'ON DUPLICATE KEY UPDATE binding_id=binding_id' : 'ON CONFLICT DO NOTHING'}` },
    get rebind() { return `UPDATE ${t('ss_bindings')} SET scope_revision=$2,pending_publication_id=NULL WHERE binding_id=$1` },
    get nativeFormat() { return pg ? `SELECT descriptor->'native'->>'format' AS format FROM ${t('ss_versions')} WHERE stream_id=$1 AND descriptor->'native'->>'format' IS NOT NULL LIMIT 1`
      : `SELECT descriptor->>'$.native.format' AS format FROM ${t('ss_versions')} WHERE stream_id=$1 AND descriptor->>'$.native.format' IS NOT NULL LIMIT 1` },
    get addVersion() { return pg ? `INSERT INTO ${t('ss_versions')}(stream_id,source_revision,root,descriptor) VALUES($1,$2,$3::jsonb,$4::jsonb) ON CONFLICT DO NOTHING`
      : `INSERT INTO ${t('ss_versions')}(stream_id,source_revision,root,descriptor) VALUES($1,$2,$3,$4) ${mysql ? 'ON DUPLICATE KEY UPDATE stream_id=stream_id' : 'ON CONFLICT DO NOTHING'}` },
    get version() { return `SELECT root,descriptor FROM ${t('ss_versions')} WHERE stream_id=$1 AND source_revision=$2` },
    get publish() { return pg ? `INSERT INTO ${t('ss_publications')}(publication_id,binding_id,scope_revision,stream_id,source_revision,root,descriptor) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) ON CONFLICT(binding_id,scope_revision,stream_id,source_revision) DO NOTHING`
      : `INSERT INTO ${t('ss_publications')}(publication_id,binding_id,scope_revision,stream_id,source_revision,root,descriptor) VALUES($1,$2,$3,$4,$5,$6,$7) ${mysql ? 'ON DUPLICATE KEY UPDATE publication_id=publication_id' : 'ON CONFLICT DO NOTHING'}` },
    get findPublication() { return `SELECT * FROM ${t('ss_publications')} WHERE binding_id=$1 AND scope_revision=$2 AND stream_id=$3 AND source_revision=$4` },
    get reserve() { return `UPDATE ${t('ss_bindings')} SET pending_publication_id=$2 WHERE binding_id=$1 AND ($3>latest_source_revision OR (SELECT scope_revision FROM ${t('ss_snapshots')} WHERE snapshot_id=latest_snapshot_id)<scope_revision) AND (pending_publication_id IS NULL OR $3>(SELECT source_revision FROM ${t('ss_publications')} WHERE publication_id=pending_publication_id))` },
    get registerObject() { return pg ? `INSERT INTO ${t('ss_objects')}(stream_id,sha256,size_bytes,kind,object_key)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT(stream_id,sha256) DO NOTHING`
      : `INSERT INTO ${t('ss_objects')}(stream_id,sha256,size_bytes,kind,object_key)
          VALUES($1,$2,$3,$4,$5) ${mysql ? 'ON DUPLICATE KEY UPDATE stream_id=stream_id' : 'ON CONFLICT DO NOTHING'}` },
    get edges() { return pg ? `INSERT INTO ${t('ss_object_refs')}(stream_id,parent_sha,child_sha,ordinal) SELECT $1,$2,child,ordinal-1 FROM unnest($3::text[]) WITH ORDINALITY AS children(child,ordinal) ON CONFLICT DO NOTHING`
      : `INSERT INTO ${t('ss_object_refs')}(stream_id,parent_sha,child_sha,ordinal) SELECT $1,$2,${mysql ? "child,ord-1 FROM JSON_TABLE($3,'$[*]' COLUMNS(child CHAR(64) PATH '$',ord FOR ORDINALITY)) AS children ON DUPLICATE KEY UPDATE ordinal=ordinal" : "value,key FROM json_each($3) WHERE true ON CONFLICT DO NOTHING"}` },
    get verify() { return pg ? `UPDATE ${t('ss_objects')} SET verified=true,change_tag=$3,page=$4::jsonb,level=$5 WHERE stream_id=$1 AND sha256=$2 AND object_key=$6`
      : `UPDATE ${t('ss_objects')} SET verified=true,change_tag=$3,page=$4,level=$5 WHERE stream_id=$1 AND sha256=$2 AND object_key=$6` },
    get snapshotCommit() { return pg ? `INSERT INTO ${t('ss_snapshots')}(snapshot_id,publication_id,binding_id,scope_revision,stream_id,source_revision,root_sha,snapshot) VALUES($1,$1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT DO NOTHING`
      : `INSERT INTO ${t('ss_snapshots')}(snapshot_id,publication_id,binding_id,scope_revision,stream_id,source_revision,root_sha,snapshot) VALUES($1,$1,$2,$3,$4,$5,$6,$7) ${mysql ? 'ON DUPLICATE KEY UPDATE snapshot_id=snapshot_id' : 'ON CONFLICT DO NOTHING'}` },
    get ready() { return `UPDATE ${t('ss_publications')} SET state='ready' WHERE publication_id=$1` },
    get advance() { return `UPDATE ${t('ss_bindings')} SET latest_snapshot_id=$2,latest_source_revision=$3 WHERE binding_id=$1 AND scope_revision=$4 AND (latest_source_revision<$3 OR (SELECT scope_revision FROM ${t('ss_snapshots')} WHERE snapshot_id=latest_snapshot_id)<$4)` },
    get clearReservation() { return `UPDATE ${t('ss_bindings')} SET pending_publication_id=NULL WHERE binding_id=$1 AND pending_publication_id=$2` },
    get sourceIdentity() { return `SELECT owner_id,identity FROM ${t('ss_sources')} WHERE stream_id=$1` },
    get operation() { return pg ? `SELECT result FROM ${t('ss_receipts')} WHERE owner_id=$1 AND owner_peer=$2 AND operation_id=$3 AND binding_id=$4 AND scope=$5::jsonb`
      : `SELECT result FROM ${t('ss_receipts')} WHERE owner_id=$1 AND owner_peer=$2 AND operation_id=$3 AND binding_id=$4 AND scope=$5` },
    get upsertTextIndex() { return pg ? `INSERT INTO ${t('ss_text_index')}(stream_id,indexed_revision,adapter_id,tool,title,cwd,repo_identity,touched_files,turn_count,latest_preview,meaningful,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,now()) ON CONFLICT(stream_id) DO UPDATE SET indexed_revision=GREATEST(${t('ss_text_index')}.indexed_revision,EXCLUDED.indexed_revision),adapter_id=EXCLUDED.adapter_id,tool=EXCLUDED.tool,title=EXCLUDED.title,cwd=COALESCE(EXCLUDED.cwd,${t('ss_text_index')}.cwd),repo_identity=COALESCE(EXCLUDED.repo_identity,${t('ss_text_index')}.repo_identity),touched_files=EXCLUDED.touched_files,turn_count=EXCLUDED.turn_count,latest_preview=EXCLUDED.latest_preview,meaningful=EXCLUDED.meaningful,updated_at=now()`
      : `INSERT INTO ${t('ss_text_index')}(stream_id,indexed_revision,adapter_id,tool,title,cwd,repo_identity,touched_files,turn_count,latest_preview,meaningful,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,${now}) ${mysql ? `ON DUPLICATE KEY UPDATE indexed_revision=GREATEST(${t('ss_text_index')}.indexed_revision,VALUES(indexed_revision)),adapter_id=VALUES(adapter_id),tool=VALUES(tool),title=VALUES(title),cwd=COALESCE(VALUES(cwd),${t('ss_text_index')}.cwd),repo_identity=COALESCE(VALUES(repo_identity),${t('ss_text_index')}.repo_identity),touched_files=VALUES(touched_files),turn_count=VALUES(turn_count),latest_preview=VALUES(latest_preview),meaningful=VALUES(meaningful),updated_at=${now}` : `ON CONFLICT(stream_id) DO UPDATE SET indexed_revision=MAX(${t('ss_text_index')}.indexed_revision,EXCLUDED.indexed_revision),adapter_id=EXCLUDED.adapter_id,tool=EXCLUDED.tool,title=EXCLUDED.title,cwd=COALESCE(EXCLUDED.cwd,${t('ss_text_index')}.cwd),repo_identity=COALESCE(EXCLUDED.repo_identity,${t('ss_text_index')}.repo_identity),touched_files=EXCLUDED.touched_files,turn_count=EXCLUDED.turn_count,latest_preview=EXCLUDED.latest_preview,meaningful=EXCLUDED.meaningful,updated_at=${now}`}` },
    get textIndex() { return `${textIndex} WHERE ti.stream_id=$1` },
    get saveTextHead() { return `INSERT INTO ${t('ss_text_heads')}(stream_id,version,revision,synced_ms) VALUES($1,$2,$3,$4)
      ${mysql ? 'ON DUPLICATE KEY UPDATE version=VALUES(version),revision=VALUES(revision),synced_ms=VALUES(synced_ms)'
        : 'ON CONFLICT(stream_id) DO UPDATE SET version=EXCLUDED.version,revision=EXCLUDED.revision,synced_ms=EXCLUDED.synced_ms'}` },
    get archiveSourceByStream() { return `SELECT s.stream_id,s.owner_id,s.owner_peer,s.identity,s.title AS source_title,s.created_at AS source_created_at,
      b.binding_id,b.scope,b.scope_revision,b.latest_snapshot_id,b.latest_source_revision,
      ti.stream_id AS ti_stream_id,ti.indexed_revision,ti.adapter_id AS ti_adapter_id,ti.tool AS ti_tool,ti.title AS ti_title,ti.cwd AS ti_cwd,ti.repo_identity AS ti_repo_identity,ti.touched_files AS ti_touched_files,ti.turn_count AS ti_turn_count,ti.latest_preview AS ti_latest_preview,ti.meaningful AS ti_meaningful,ti.updated_at AS ti_updated_at,
      h.version AS text_version,h.revision AS text_revision,h.synced_ms
      FROM ${t('ss_sources')} s
      LEFT JOIN ${t('ss_bindings')} b ON b.stream_id=s.stream_id AND b.owner_id=s.owner_id AND b.owner_peer=s.owner_peer AND ${personalScopePredicate}
      LEFT JOIN ${t('ss_text_index')} ti ON ti.stream_id=s.stream_id
      LEFT JOIN ${t('ss_text_heads')} h ON h.stream_id=s.stream_id
      WHERE s.stream_id=$1
      ORDER BY COALESCE(b.latest_source_revision,-1) DESC, COALESCE(b.scope_revision,-1) DESC, b.binding_id ASC
      LIMIT 1` },
    get personalSessionByIdOrNative() { return pg ? `SELECT s.stream_id,s.owner_id,s.owner_peer,s.identity,s.title AS source_title,s.created_at AS source_created_at,b.binding_id,b.scope,b.scope_revision,b.latest_snapshot_id,b.latest_source_revision,v.snapshot,v.created_at AS synced_at,ti.stream_id AS ti_stream_id,ti.indexed_revision,ti.adapter_id AS ti_adapter_id,ti.tool AS ti_tool,ti.title AS ti_title,ti.cwd AS ti_cwd,ti.repo_identity AS ti_repo_identity,ti.touched_files AS ti_touched_files,ti.turn_count AS ti_turn_count,ti.latest_preview AS ti_latest_preview,ti.meaningful AS ti_meaningful,ti.updated_at AS ti_updated_at,h.version AS text_version,h.revision AS text_revision,h.synced_ms FROM ${t('ss_sources')} s LEFT JOIN ${t('ss_bindings')} b ON b.stream_id=s.stream_id AND b.owner_id=s.owner_id AND b.owner_peer=$1 AND b.scope->>'kind'='personal-session' LEFT JOIN ${t('ss_snapshots')} v ON v.snapshot_id=b.latest_snapshot_id AND v.stream_id=b.stream_id LEFT JOIN ${t('ss_text_index')} ti ON ti.stream_id=s.stream_id LEFT JOIN ${t('ss_text_heads')} h ON h.stream_id=s.stream_id WHERE s.owner_id=$2 AND s.owner_peer=$1 AND (b.binding_id=$3 OR s.identity->>'nativeSessionId'=$3 OR s.stream_id=$3) ORDER BY CASE WHEN b.binding_id=$3 THEN 0 ELSE 1 END ASC, CASE WHEN v.snapshot IS NOT NULL THEN 0 ELSE 1 END ASC, CASE WHEN ti.stream_id IS NOT NULL THEN 0 ELSE 1 END ASC, COALESCE(v.created_at,ti.updated_at,s.created_at) DESC LIMIT 4`
      : `SELECT s.stream_id,s.owner_id,s.owner_peer,s.identity,s.title AS source_title,s.created_at AS source_created_at,b.binding_id,b.scope,b.scope_revision,b.latest_snapshot_id,b.latest_source_revision,v.snapshot,v.created_at AS synced_at,ti.stream_id AS ti_stream_id,ti.indexed_revision,ti.adapter_id AS ti_adapter_id,ti.tool AS ti_tool,ti.title AS ti_title,ti.cwd AS ti_cwd,ti.repo_identity AS ti_repo_identity,ti.touched_files AS ti_touched_files,ti.turn_count AS ti_turn_count,ti.latest_preview AS ti_latest_preview,ti.meaningful AS ti_meaningful,ti.updated_at AS ti_updated_at,h.version AS text_version,h.revision AS text_revision,h.synced_ms FROM ${t('ss_sources')} s LEFT JOIN ${t('ss_bindings')} b ON b.stream_id=s.stream_id AND b.owner_id=s.owner_id AND b.owner_peer=$1 AND b.scope->>'$.kind'='personal-session' LEFT JOIN ${t('ss_snapshots')} v ON v.snapshot_id=b.latest_snapshot_id AND v.stream_id=b.stream_id LEFT JOIN ${t('ss_text_index')} ti ON ti.stream_id=s.stream_id LEFT JOIN ${t('ss_text_heads')} h ON h.stream_id=s.stream_id WHERE s.owner_id=$2 AND s.owner_peer=$1 AND (b.binding_id=$3 OR s.identity->>'$.nativeSessionId'=$3 OR s.stream_id=$3) ORDER BY CASE WHEN b.binding_id=$3 THEN 0 ELSE 1 END ASC, CASE WHEN v.snapshot IS NOT NULL THEN 0 ELSE 1 END ASC, CASE WHEN ti.stream_id IS NOT NULL THEN 0 ELSE 1 END ASC, COALESCE(v.created_at,ti.updated_at,s.created_at) DESC LIMIT 4` },
    get archiveSnapshotById() { return `SELECT s.snapshot,src.owner_id,s.created_at FROM ${t('ss_snapshots')} s JOIN ${t('ss_sources')} src ON src.stream_id=s.stream_id WHERE s.snapshot_id=$1` },
    get archiveSnapshotByIdBinding() { return `SELECT s.snapshot,src.owner_id,s.created_at FROM ${t('ss_snapshots')} s JOIN ${t('ss_sources')} src ON src.stream_id=s.stream_id WHERE s.snapshot_id=$1 AND s.binding_id=$2 AND s.scope_revision=$3` },
    get archiveLatestSnapshotByStream() { return `SELECT s.snapshot,src.owner_id,s.created_at FROM ${t('ss_snapshots')} s JOIN ${t('ss_sources')} src ON src.stream_id=s.stream_id WHERE s.stream_id=$1 ORDER BY s.source_revision DESC,s.created_at DESC LIMIT 1` },
    get snapshotExistsForStream() { return `SELECT snapshot_id FROM ${t('ss_snapshots')} WHERE snapshot_id=$1 AND stream_id=$2` },
    get pruneTransferGrants() { return `DELETE FROM ${t('ss_transfer_grants')} WHERE expires_at<=$1` },
    get insertTransferGrant() { return `INSERT INTO ${t('ss_transfer_grants')}(grant_id,subject,stream_id,snapshot_id,expires_at) VALUES($1,$2,$3,$4,$5)` },
    get transferGrant() { return `SELECT grant_id,subject,stream_id,snapshot_id,expires_at FROM ${t('ss_transfer_grants')} WHERE grant_id=$1 AND subject=$2 AND snapshot_id=$3 AND expires_at>$4` },
  }
}

type Command = keyof ReturnType<typeof statements>
const jsonFields = new Set(['scope', 'snapshot', 'identity', 'continued_from', 'root', 'descriptor', 'page', 'result', 'touched_files', 'ti_touched_files'])
const boolFields = new Set(['verified', 'meaningful', 'ti_meaningful'])

export function sessionStore(tx: Tx) {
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
    const result = await tx.query<Row>(...params(tx, statement, args))
    if (command === 'lock' && result.rows.length !== 1) throw new Error('missing shared-session write fence')
    for (const item of result.rows) {
      const row = item as Record<string, unknown>
      for (const [name, value] of Object.entries(row)) {
        if (value == null) continue
        if (jsonFields.has(name)) row[name] = decodeJson(tx, value)
        if (name.endsWith('_at') && name !== 'expires_at') row[name] = new Date(Number(value))
        if (boolFields.has(name)) row[name] = Boolean(value)
      }
    }
    return result
  }
  return { query }
}
