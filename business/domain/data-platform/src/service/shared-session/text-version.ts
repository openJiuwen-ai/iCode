// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { params, tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabaseTransaction as Db } from '@icode-teams/plugin-sdk/host'
import { SharedSessionError, type ProjectSessionTextTurn, type ProjectSessionTextUpdate } from '@icode-teams/internal-session-ui/session-sharing'
import { redactSessionText } from './redact.js'
import { sessionStore } from './store.js'
import { SessionTextObjects, TEXT_BLOCK_MESSAGES, textDigest, type TextObject } from './text-objects.js'

export interface TextIndex {
  stream_id: string
  text_version: string | null
  text_revision: string | number | null
  synced_ms: string | number | null
  title: string
  cwd: string | null
  repo_identity: string | null
  adapter_id: string
  tool: string
  touched_files: string[]
  indexed_revision: string | number
  turn_count: number
  latest_preview: string
  meaningful: boolean
  updated_at: Date
}

interface Counts {
  user_count: number
  assistant_count: number
  progress_count: number
}

interface TextVersion extends Counts {
  version: string
  revision: string | number | null
  project_id: string | null
  writer_id: string
  base_version: string | null
  start_pos: number
  end_pos: number
  latest_preview: string
  redacted_count: number
  final_digest: string | null
}

export interface TextBlock extends TextObject, Counts {
  start_pos: number
  end_pos: number
  qa_positions: string
  qa_count: number
  first_turn: number
  last_turn: number
}

export function indexedVersion(index: TextIndex | undefined) {
  return index && Number(index.text_revision) > 0 ? index.text_version : null
}

export const activeBlocks = 'stream_id=$1 AND first_revision<=$2 AND (end_revision IS NULL OR end_revision>$2)'

export async function versionRow(db: Db, streamId: string, version: string) {
  return (await db.query<TextVersion>(...params(db, `SELECT * FROM ${tableName(db, 'ss_text_versions')} WHERE stream_id=$1 AND version=$2`, [streamId, version]))).rows[0]
}

export async function resolveTextVersion(db: Db, streamId: string, requested: string) {
  const row = await versionRow(db, streamId, requested)
  if (!row?.revision || Number(row.revision) <= 0) throw new SharedSessionError('revision-conflict', 'session text version is not published')
  if (!row.end_pos) throw new SharedSessionError('content-missing', 'session text is empty', 404)
  return { revision: Number(row.revision), count: row.end_pos }
}

function invalid(reason: string): never {
  throw new SharedSessionError('invalid-input', reason, 400)
}

function safeMessage(item: ProjectSessionTextUpdate['messages'][number]): ProjectSessionTextTurn {
  if (!item || !['user', 'assistant'].includes(item.role) || typeof item.turnId !== 'string' || !item.turnId || item.turnId.length > 256 ||
    item.turnId.includes('\0') || redactSessionText(item.turnId).redacted || !Number.isSafeInteger(item.turnNumber) ||
    item.turnNumber < 0 || item.turnNumber > 2147483647 || typeof item.content !== 'string' || !item.content.trim() ||
    typeof item.createdAt !== 'string' || Number.isNaN(Date.parse(item.createdAt))) invalid('invalid visible session message')
  const phase = item.phase ?? 'unknown'
  if (!['progress', 'final', 'unknown'].includes(phase) || item.role === 'user' && phase !== 'unknown') invalid('invalid session message phase')
  const safe = redactSessionText(item.content)
  let redacted = safe.redacted || item.redacted === true
  if (item.touchedFiles !== undefined && (!Array.isArray(item.touchedFiles) || item.touchedFiles.length > 200)) invalid('invalid session files')
  const touchedFiles = (item.touchedFiles ?? []).map(file => {
    if (typeof file !== 'string' || file.includes('\0') || !file.trim()) invalid('invalid session file')
    const result = redactSessionText(file)
    if (result.redacted) redacted = true
    return result.text.trim().slice(0, 512)
  })
  return {
    turnId: item.turnId, turnNumber: item.turnNumber, role: item.role, phase,
    content: safe.text, touchedFiles, redacted, createdAt: new Date(item.createdAt).toISOString(),
  }
}

export function checkTextUpdate(raw: unknown) {
  const update = raw as ProjectSessionTextUpdate
  if (!update || typeof update.version !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(update.version) ||
    update.baseVersion !== null && (typeof update.baseVersion !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(update.baseVersion)) ||
    update.version === update.baseVersion || !Number.isSafeInteger(update.offset) || update.offset < 0 || update.offset > 2147483519 ||
    typeof update.final !== 'boolean' || !Array.isArray(update.messages) || !update.messages.length && !update.final) invalid('invalid session text update')
  if (update.messages.length > 128 || Buffer.byteLength(JSON.stringify(update.messages)) > 512 * 1024) {
    throw new SharedSessionError('capacity-exceeded', 'session text update exceeds 128 messages or 512 KiB', 413)
  }
  const { version, baseVersion, offset, final } = update
  return { version, baseVersion, offset, final, messages: update.messages.map(safeMessage) }
}

export type TextUpdate = ReturnType<typeof checkTextUpdate>

function isMeaningful(state: TextVersion) {
  return state.end_pos > 1 || state.assistant_count > 0 || state.latest_preview.length >= 8
}

function accumulate(state: Counts & { latest_preview: string }, messages: ProjectSessionTextTurn[]) {
  for (const item of messages) {
    if (item.phase === 'progress') state.progress_count++
    else state.latest_preview = item.content.trim().slice(0, 320)
    if (item.role === 'user') state.user_count++
    if (item.role === 'assistant') state.assistant_count++
  }
}

async function stageBlock(objects: SessionTextObjects, streamId: string, version: string, start: number, messages: ProjectSessionTextTurn[], digest: string | null) {
  const saved = await objects.write(streamId, messages)
  const qa = messages.flatMap((item, i) => item.phase === 'progress' ? [] : [i])
  const turns = messages.map(item => item.turnNumber)
  const counts = { user_count: 0, assistant_count: 0, progress_count: 0, latest_preview: '' }
  accumulate(counts, messages)
  return (db: Db) => db.query(...params(db, `INSERT INTO ${tableName(db, 'ss_text_blocks')}
    (stream_id,version,start_pos,end_pos,first_turn,last_turn,qa_positions,qa_count,user_count,assistant_count,
    progress_count,sha256,change_tag,packed_bytes,raw_bytes,batch_digest)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
  [streamId, version, start, start + messages.length, Math.min(...turns), Math.max(...turns), JSON.stringify(qa), qa.length,
    counts.user_count, counts.assistant_count, counts.progress_count, saved.sha256, saved.change_tag, saved.packed_bytes, saved.raw_bytes, digest]))
}

type BlockInsert = Awaited<ReturnType<typeof stageBlock>>

async function retainedPrefix(db: Db, objects: SessionTextObjects, streamId: string, index: TextIndex | undefined, update: TextUpdate, inserts: BlockInsert[]) {
  const { offset, baseVersion } = update
  const empty = { user_count: 0, assistant_count: 0, progress_count: 0, latest_preview: '', start_pos: 0 }
  if (!offset) return empty
  if (!baseVersion || !Number(index?.text_revision) || !index || offset > index.turn_count) invalid('session text offset is outside the published version')
  if (offset === index.turn_count) {
    const base = await versionRow(db, streamId, baseVersion)
    if (!base || base.end_pos !== offset) throw new SharedSessionError('revision-conflict', 'session text prefix is unavailable')
    return {
      user_count: base.user_count, assistant_count: base.assistant_count, progress_count: base.progress_count,
      latest_preview: index.latest_preview, start_pos: offset,
    }
  }
  const blocks = tableName(db, 'ss_text_blocks')
  const values = [streamId, index.text_revision, offset]
  const partial = (await db.query<TextBlock>(...params(db, `SELECT * FROM ${blocks} WHERE ${activeBlocks} AND start_pos<$3 AND end_pos>$3 LIMIT 1`, values))).rows[0]
  const totals = (await db.query<Counts>(...params(db, `SELECT SUM(user_count) AS user_count,SUM(assistant_count) AS assistant_count,
    SUM(progress_count) AS progress_count FROM ${blocks} WHERE ${activeBlocks} AND end_pos<=$3`, values))).rows[0]!
  const prefix = { user_count: Number(totals.user_count), assistant_count: Number(totals.assistant_count), progress_count: Number(totals.progress_count),
    latest_preview: '', start_pos: partial?.start_pos ?? offset }
  if (partial) {
    const kept = (await objects.read(streamId, partial, AbortSignal.timeout(10000))).slice(0, offset - partial.start_pos)
    inserts.push(await stageBlock(objects, streamId, update.version, partial.start_pos, kept, null))
    accumulate(prefix, kept)
  }
  if (prefix.user_count + prefix.assistant_count !== offset) throw new SharedSessionError('digest-mismatch', 'session text prefix is incomplete')
  if (!prefix.latest_preview && prefix.progress_count < offset) {
    const previous = (await db.query<TextBlock>(...params(db, `SELECT * FROM ${blocks} WHERE ${activeBlocks} AND end_pos<=$3 AND qa_count>0 ORDER BY start_pos DESC LIMIT 1`, values))).rows[0]
    if (!previous) throw new SharedSessionError('digest-mismatch', 'session text preview is missing')
    const messages = await objects.read(streamId, previous, AbortSignal.timeout(10000))
    prefix.latest_preview = messages.findLast(m => m.phase !== 'progress')!.content.trim().slice(0, 320)
  }
  return prefix
}

export async function prepareSessionText(
  db: Db, objects: SessionTextObjects, streamId: string, index: TextIndex | undefined, update: TextUpdate, fresh: boolean,
) {
  const inserts: BlockInsert[] = []
  const prefix = fresh ? await retainedPrefix(db, objects, streamId, index, update, inserts) : undefined
  const { messages, offset, version } = update
  const digest = textDigest(JSON.stringify(update))
  for (let i = 0; i < messages.length; i += TEXT_BLOCK_MESSAGES) {
    inserts.push(await stageBlock(objects, streamId, version, offset + i, messages.slice(i, i + TEXT_BLOCK_MESSAGES), i === 0 ? digest : null))
  }
  return { streamId, prefix, inserts }
}

export type PreparedSessionText = Awaited<ReturnType<typeof prepareSessionText>>

export async function publishSessionText(
  db: Db, prepared: PreparedSessionText | undefined, streamId: string, projectId: string | undefined,
  index: TextIndex | undefined, update: TextUpdate, writerId: string,
) {
  const { version, baseVersion, offset, messages, final } = update
  const current = indexedVersion(index)
  const digest = textDigest(JSON.stringify(update))
  const versions = tableName(db, 'ss_text_versions')
  const blocks = tableName(db, 'ss_text_blocks')
  let state = await versionRow(db, streamId, version)
  if (state && (state.writer_id !== writerId || state.project_id !== (projectId ?? null) || state.base_version !== baseVersion)) {
    throw new SharedSessionError('revision-conflict', 'session text version belongs to a different update')
  }
  if (state && (state.revision !== null || offset < state.end_pos)) {
    const prior = final ? state.final_digest : (await db.query<{ batch_digest: string }>(...params(db,
      `SELECT batch_digest FROM ${blocks} WHERE stream_id=$1 AND version=$2 AND start_pos=$3`, [streamId, version, offset]))).rows[0]?.batch_digest
    if (digest !== prior || current !== (state.revision ? version : baseVersion)) {
      throw new SharedSessionError('revision-conflict', 'session text batch does not match the current version')
    }
    return { version, published: state.revision !== null, turnCount: state.end_pos, redactedTurns: state.redacted_count,
      latestPreview: state.revision ? index!.latest_preview : state.latest_preview, meaningful: state.revision ? index!.meaningful : isMeaningful(state), replay: true }
  }
  if (baseVersion !== current || state && offset !== state.end_pos) {
    throw new SharedSessionError('revision-conflict', 'session text base version or offset has changed')
  }
  if (prepared && prepared.streamId !== streamId) throw new SharedSessionError('revision-conflict', 'session text target has changed')
  if (!state) {
    if (baseVersion) {
      const base = await versionRow(db, streamId, baseVersion)
      if (!base || base.writer_id !== writerId) throw new SharedSessionError('revision-conflict', 'another device owns this session text stream')
    }
    if (!prepared) return { stage: true, fresh: true } as const
    if (!prepared.prefix) throw new SharedSessionError('revision-conflict', 'session text prefix is unavailable')
    await db.query(...params(db, `INSERT INTO ${versions}(stream_id,version,base_version,project_id,start_pos,end_pos,
      latest_preview,user_count,assistant_count,progress_count,redacted_count,writer_id) VALUES($1,$2,$3,$4,$5,$5,'',0,0,0,0,$6)`,
    [streamId, version, baseVersion, projectId ?? null, offset, writerId]))
    state = { ...prepared.prefix, version, writer_id: writerId, project_id: projectId ?? null, base_version: baseVersion, revision: null, end_pos: offset, redacted_count: 0, final_digest: null }
  }
  if (!prepared) return { stage: true, fresh: false } as const
  for (const insert of prepared.inserts) await insert(db)
  accumulate(state, messages)
  state.end_pos += messages.length
  state.redacted_count += messages.filter(item => item.redacted).length
  const revision = Number(index?.text_revision ?? 0) + 1
  await db.query(...params(db, `UPDATE ${versions} SET start_pos=$3,end_pos=$4,latest_preview=$5,user_count=$6,assistant_count=$7,
    progress_count=$8,redacted_count=$9,revision=$10,final_digest=$11 WHERE stream_id=$1 AND version=$2`,
  [streamId, version, state.start_pos, state.end_pos, final ? '' : state.latest_preview, state.user_count, state.assistant_count,
    state.progress_count, state.redacted_count, final ? revision : null, final ? digest : null]))
  if (final) {
    if (state.start_pos < (index?.turn_count ?? 0)) {
      await db.query(...params(db, `UPDATE ${blocks} SET end_revision=$3 WHERE stream_id=$1 AND start_pos>=$2 AND first_revision IS NOT NULL AND end_revision IS NULL`,
      [streamId, state.start_pos, revision]))
    }
    await db.query(...params(db, `UPDATE ${blocks} SET first_revision=$3 WHERE stream_id=$1 AND version=$2`, [streamId, version, revision]))
    await sessionStore(db).query('saveTextHead', [streamId, version, revision, Date.now()])
  }
  return { version, published: final, turnCount: state.end_pos, redactedTurns: state.redacted_count, latestPreview: state.latest_preview, meaningful: isMeaningful(state), replay: false }
}
