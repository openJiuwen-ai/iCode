// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { params, tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabaseTransaction as Db } from '@icode-teams/plugin-sdk/host'
import { SharedSessionError, type ProjectSessionTextPage, type ProjectSessionTextTurn as Turn } from '@icode-teams/internal-session-ui/session-sharing'
import { SessionTextObjects, TEXT_BLOCK_MESSAGES, textDigest } from './text-objects.js'
import { activeBlocks, resolveTextVersion, type TextBlock } from './text-version.js'

const MAX_MESSAGES = 256
const MAX_BYTES = 1024 * 1024
const MAX_BLOCKS = 32
const READ_BUDGET = 4 * 1024 * 1024
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))

type View = 'qa' | 'progress' | 'all'
interface Range {
  version: string
  view: View
  tail: boolean
  start: number
  stop: number
  limit: number
  from: number
}
interface Candidate {
  turn: Turn
  next?: Range
}

function badRequest(reason: string): never {
  throw new SharedSessionError('invalid-input', reason, 400)
}

function count(input: unknown, min: number, max = 2147483647) {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) badRequest('invalid session text range')
  return input
}

function encode(range: Range, scope: string) {
  const payload = Buffer.from(JSON.stringify([range.version, range.view, range.tail, range.start, range.stop, range.limit, range.from, ''])).toString('base64url')
  return payload + '.' + textDigest(scope + payload).slice(0, 24)
}

function decode(raw: unknown, scope: string): Range {
  if (typeof raw !== 'string' || raw.length > 4096 || !/^[a-zA-Z0-9_-]+\.[a-f0-9]{24}$/.test(raw)) badRequest('invalid session text cursor')
  const payload = raw.split('.')[0]!
  if (textDigest(scope + payload).slice(0, 24) !== raw.slice(-24)) badRequest('cursor does not belong to this session')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString())
  } catch {
    badRequest('malformed session text cursor')
  }
  if (!Array.isArray(parsed) || parsed.length !== 8) badRequest('malformed session text cursor')
  const [version, view, tail, start, stop, limit, from, reserved] = parsed
  if (typeof version !== 'string' || !['qa', 'progress', 'all'].includes(view) || typeof tail !== 'boolean' ||
    reserved !== '' || count(start, 0) >= count(stop, 1)) badRequest('invalid session text cursor position')
  return { version, view, tail, start, stop, limit: count(limit, 1, MAX_MESSAGES), from: count(from, 0) }
}

function initialRange(input: Record<string, unknown>, current: string) {
  if (input.view !== undefined && input.view !== 'qa') badRequest('unsupported session text view')
  const view: View = input.view === 'qa' ? 'qa' : 'all'
  const version = input.version === undefined ? current : input.version
  if (typeof version !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(version)) badRequest('invalid session text version')
  const from = input.fromTurn === undefined ? 0 : count(input.fromTurn, 0)
  const tail = input.fromTurn === undefined && (view === 'qa' || input.lastTurns !== undefined)
  const limit = input.lastTurns === undefined || !tail ? (view === 'qa' ? 8 : MAX_MESSAGES) : Math.min(MAX_MESSAGES, count(input.lastTurns, 1))
  return { version, view, tail, start: 0, stop: 0, limit, from }
}

function compact(turn: Turn): Turn {
  return {
    turnId: turn.turnId, turnNumber: turn.turnNumber, role: turn.role, content: turn.content, phase: turn.phase,
    ...(turn.redacted ? { redacted: true } : {}),
  }
}

function progress(scope: string, range: Range, start: number, stop: number) {
  if (stop <= start) return {}
  return {
    progressCount: stop - start,
    progressCursor: encode({ ...range, view: 'progress', tail: false, start, stop, from: 0, limit: 32 }, scope),
  }
}

async function *blockCandidates(db: Db, objects: SessionTextObjects, streamId: string, revision: number, request: Range, scope: string): AsyncGenerator<Candidate> {
  const table = tableName(db, 'ss_text_blocks')
  const range = { ...request }
  const signal = AbortSignal.timeout(12000)
  const qa = range.view === 'qa'
  const order = range.tail ? 'DESC' : 'ASC'
  let loaded: { block: TextBlock; turns: Turn[] } | undefined
  let read = 0
  let budget = READ_BUDGET
  const load = async (block: TextBlock) => {
    if (loaded?.block.start_pos === block.start_pos) return loaded.turns
    const turns = await objects.read(streamId, block, signal)
    if (turns.length !== block.end_pos - block.start_pos) throw new SharedSessionError('digest-mismatch', 'session text directory mismatch')
    loaded = { block, turns }
    budget -= block.raw_bytes
    return turns
  }
  if (range.from > 0 && range.start === 0) {
    const first = (await db.query<TextBlock>(...params(db, `SELECT * FROM ${table} WHERE ${activeBlocks} AND last_turn>=$3 ORDER BY start_pos LIMIT 1`,
    [streamId, revision, range.from]))).rows[0]
    if (!first) return
    range.start = first.start_pos
    if (first.first_turn < range.from) {
      const messages = await load(first)
      const relative = messages.findIndex(t => t.turnNumber >= range.from)
      if (relative < 0) throw new SharedSessionError('digest-mismatch', 'session text turn range mismatch')
      range.start += relative
    }
  }
  const blocks = (await db.query<TextBlock>(...params(db, `SELECT * FROM ${table} WHERE ${activeBlocks}
    AND start_pos>=$3 AND end_pos>$4 AND start_pos<$5 ${qa ? 'AND qa_count>0' : ''}
    ORDER BY start_pos ${order} LIMIT $6`,
  [streamId, revision, Math.max(0, range.start - TEXT_BLOCK_MESSAGES + 1), range.start, range.stop, MAX_BLOCKS + 1]))).rows
  const entries = blocks.flatMap((block, index) => {
    const offsets = qa ? JSON.parse(block.qa_positions) as number[] : Array.from({ length: block.end_pos - block.start_pos }, (_, i) => i)
    return offsets.map(offset => ({ block, index, position: block.start_pos + offset })).filter(row => row.position >= range.start && row.position < range.stop)
  }).sort((a, b) => a.position - b.position)
  const leadingEnd = entries[0]?.position ?? range.stop
  const leading = qa && leadingEnd > range.start && (!range.tail || blocks.length <= MAX_BLOCKS)
  const folded = (): Candidate => ({
    turn: {
      turnId: 'progress-' + range.start, turnNumber: blocks.at(range.tail ? -1 : 0)?.first_turn ?? range.from, role: 'assistant',
      phase: 'progress', content: '', ...progress(scope, range, range.start, leadingEnd),
    },
    ...(!range.tail && entries.length ? { next: { ...range, start: leadingEnd } } : {}),
  })
  if (!range.tail && leading) {
    yield folded()
    read++
  }
  for (let cursor = 0; cursor < entries.length && read < range.limit; cursor++) {
    const i = range.tail ? entries.length - cursor - 1 : cursor
    const { block, index, position } = entries[i]!
    if (index >= MAX_BLOCKS || loaded?.block.start_pos !== block.start_pos && block.raw_bytes > budget) return
    const messages = await load(block)
    const turn = messages[position - block.start_pos]!
    if (!turn || qa && turn.phase === 'progress' || range.view === 'progress' && turn.phase !== 'progress') {
      throw new SharedSessionError('digest-mismatch', 'session text visibility mismatch')
    }
    const end = entries[i + 1]?.position ?? range.stop
    const next = range.tail ? { ...range, stop: position } : { ...range, start: qa ? end : position + 1 }
    yield {
      turn: qa ? { ...compact(turn), ...progress(scope, range, position + 1, end) } : range.view === 'progress' ? compact(turn) : turn,
      ...(next.start < next.stop ? { next } : {}),
    }
    read++
  }
  if (range.tail && leading && read < range.limit) yield folded()
}

export async function readSessionText(
  db: Db, objects: SessionTextObjects, input: Record<string, unknown>,
  source: { streamId: string; current: string; scope: string },
) {
  const { streamId, scope, current } = source
  const cursor = input.cursor !== undefined
  if (cursor && [input.version, input.view, input.fromTurn, input.lastTurns].some(v => v !== undefined)) badRequest('cursor cannot be combined with a version, range or view')
  const range = cursor ? decode(input.cursor, scope) : initialRange(input, current)
  const { version } = range
  const fixed = await resolveTextVersion(db, streamId, version)
  if (!cursor) range.stop = fixed.count
  if (range.stop > fixed.count) badRequest('cursor exceeds session text length')
  const brief = range.view !== 'all'
  const budget = input.maxBytes === undefined ? (brief ? 8192 : 128 * 1024) : Math.min(MAX_BYTES, count(input.maxBytes, 256))
  const sourceRevision = fixed.revision
  const page: ProjectSessionTextPage = { version, sourceRevision, turns: [], ...(!brief ? { nextFromTurn: null } : {}) }
  const candidates = blockCandidates(db, objects, streamId, sourceRevision, range, scope)
  let length = 0
  let last: Candidate | undefined
  let groupStart = 0
  let beforeGroup: Candidate | undefined
  for await (const item of candidates) {
    const next = item.next ? { truncated: true, nextCursor: encode(item.next, scope) } : {}
    const added = bytes(item.turn) + Number(page.turns.length > 0)
    const size = length + added + bytes({ version, sourceRevision, turns: [], ...next })
    const sameTurn = last && last.turn.turnNumber === item.turn.turnNumber
    if (size > budget) {
      if (!page.turns.length) throw new SharedSessionError('capacity-exceeded', 'a session message exceeds maxBytes', 413)
      if (!brief && !range.tail) {
        page.nextFromTurn = item.turn.turnNumber
        if (sameTurn && beforeGroup) {
          page.turns.length = groupStart
          last = beforeGroup
        }
      }
      break
    }
    if (!sameTurn) {
      groupStart = page.turns.length
      beforeGroup = last
    }
    length += added
    page.turns.push(item.turn)
    last = item
  }
  if (range.tail) page.turns.reverse()
  if (last?.next) {
    page.nextCursor = encode(last.next, scope)
    page.truncated = true
  }
  return { page, compact: brief }
}
