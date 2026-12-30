// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'

export async function initializeSessionText(db: PluginDatabaseTransaction): Promise<void> {
  const t = (name: string) => tableName(db, name)
  const index = (name: string) => db.dialect === 'postgres' ? name : t(name)
  const mysql = db.dialect === 'mysql'
  const engine = mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''
  const ddl = [
    `CREATE TABLE IF NOT EXISTS ${t('ss_text_heads')} (
      stream_id varchar(256) PRIMARY KEY REFERENCES ${t('ss_sources')}(stream_id),
      version varchar(80) NOT NULL,
      revision bigint NOT NULL,
      synced_ms bigint NOT NULL
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_text_versions')} (
      stream_id varchar(256) NOT NULL REFERENCES ${t('ss_sources')}(stream_id),
      version varchar(80) NOT NULL,
      base_version varchar(80),
      writer_id varchar(256) NOT NULL,
      project_id varchar(256),
      revision bigint,
      start_pos integer NOT NULL,
      end_pos integer NOT NULL,
      latest_preview text NOT NULL,
      user_count integer NOT NULL,
      assistant_count integer NOT NULL,
      progress_count integer NOT NULL,
      redacted_count integer NOT NULL,
      final_digest varchar(64),
      PRIMARY KEY(stream_id,version),
      UNIQUE(stream_id,revision)
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_text_blocks')} (
      stream_id varchar(256) NOT NULL,
      version varchar(80) NOT NULL,
      start_pos integer NOT NULL,
      end_pos integer NOT NULL,
      first_turn integer NOT NULL,
      last_turn integer NOT NULL,
      qa_positions text NOT NULL,
      qa_count integer NOT NULL,
      user_count integer NOT NULL,
      assistant_count integer NOT NULL,
      progress_count integer NOT NULL,
      sha256 varchar(64) NOT NULL,
      change_tag text NOT NULL,
      packed_bytes integer NOT NULL,
      raw_bytes integer NOT NULL,
      batch_digest varchar(64),
      first_revision bigint,
      end_revision bigint,
      PRIMARY KEY(stream_id,version,start_pos),
      FOREIGN KEY(stream_id,version) REFERENCES ${t('ss_text_versions')}(stream_id,version)${mysql ? `,
      INDEX ss_text_position(stream_id,start_pos,first_revision),
      INDEX ss_text_turn(stream_id,last_turn,start_pos),
      INDEX ss_text_visible(stream_id,qa_count,start_pos)` : ''}
    )${engine}`,
  ]
  if (!mysql) ddl.push(
    `CREATE INDEX IF NOT EXISTS ${index('ss_text_position')} ON ${t('ss_text_blocks')}(stream_id,start_pos,first_revision)`,
    `CREATE INDEX IF NOT EXISTS ${index('ss_text_turn')} ON ${t('ss_text_blocks')}(stream_id,last_turn,start_pos)`,
    `CREATE INDEX IF NOT EXISTS ${index('ss_text_visible')} ON ${t('ss_text_blocks')}(stream_id,start_pos) WHERE qa_count>0`,
  )
  for (const sql of ddl) await db.query(sql)
}
