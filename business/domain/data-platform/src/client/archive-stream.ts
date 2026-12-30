// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { IcodeJsonProjection } from './icode-projection.js'
import { preRollbackCachePath, rollbackIdFor, rollbackMutations, supersededTurns, type RollbackUnitInput } from './archive.js'
import { generateCodeChange } from './code-change.js'
import { SESSION_ROLLBACK_SCHEMA, SESSION_SUPERSEDED_SCHEMA, type EnqueueRequest, type SessionRollbackPayload } from '../contract.js'
type Handle = Awaited<ReturnType<typeof open>>
type Range = { start: number; end: number }
async function project(file: Handle) {
  const parser = new IcodeJsonProjection(['document'], true, false), decoder = new TextDecoder('utf-8', { fatal: true }), bytes = Buffer.alloc(256 * 1024)
  let capturedAt = ''
  for (let offset = 0;;) {
    const read = await file.read(bytes, 0, bytes.length, offset); if (!read.bytesRead) break
    if (!offset) { const text = bytes.subarray(0, read.bytesRead).toString('utf8'), marker = text.indexOf(',"document":'); if (marker < 0 || marker > 4096) throw new Error('Invalid raw rollback cache header'); capturedAt = String((JSON.parse(text.slice(0, marker) + '}') as { capturedAt: string }).capturedAt) }
    parser.write(decoder.decode(bytes.subarray(0, read.bytesRead), { stream: true })); offset += read.bytesRead
  }
  parser.write(decoder.decode()); return { document: parser.finish(), ranges: parser.messageRanges, capturedAt }
}
async function* rangeBytes(file: Handle, range: Range) {
  const buffer = Buffer.alloc(256 * 1024)
  for (let offset = range.start; offset < range.end;) { const read = await file.read(buffer, 0, Math.min(buffer.length, range.end - offset), offset); if (!read.bytesRead) throw new Error('Truncated raw rollback cache'); yield buffer.subarray(0, read.bytesRead); offset += read.bytesRead }
}
async function digestRange(file: Handle, range: Range) { const hash = createHash('sha256'); for await (const bytes of rangeBytes(file, range)) hash.update(bytes); return hash.digest('hex') }
async function smallMessage(file: Handle, range: Range) { const parts: Buffer[] = []; for await (const bytes of rangeBytes(file, range)) parts.push(Buffer.from(bytes)); return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown }
export async function buildRollbackUnitFromFiles(input: Omit<RollbackUnitInput, 'currentDocument'> & { currentFile: string }): Promise<{ unit: EnqueueRequest } | { reason: string }> {
  let pre: Handle
  try { pre = await open(preRollbackCachePath(input.dataDir, input.sessionId), constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { reason: '回退前 session.json 缓存缺失' }; throw error }
  let post: Handle | undefined
  try {
    post = await open(input.currentFile, constants.O_RDONLY | constants.O_NOFOLLOW)
    const before = await project(pre), after = await project(post)
    if (input.signal.supersededFromSequence === undefined) return { reason: '回滚事件未携带 superseded_from_sequence' }
    const turns = supersededTurns(before.document, input.signal.supersededFromSequence)
    if (!turns.length) return { reason: '回退前快照没有被超越的轮次' }
    const fromTurn = turns.at(-1)!.turnNumber, toTurn = turns[0]!.turnNumber - 1
    if (toTurn < 0 || before.ranges.length < after.ranges.length) return { reason: '回退后的消息不是回退前的前缀' }
    for (let i = 0; i < after.ranges.length; i++) {
      const left = before.ranges[i]!, right = after.ranges[i]!
      if (await digestRange(pre, left) === await digestRange(post, right)) continue
      if (left.end - left.start <= 256 * 1024 && right.end - right.start <= 256 * 1024 && isDeepStrictEqual(await smallMessage(pre, left), await smallMessage(post, right))) continue
      return { reason: '回退后的消息前缀校验失败' }
    }
    const occurredAt = input.signal.occurredAt ?? before.capturedAt, rollbackId = rollbackIdFor(input.sessionId, input.signal.oldBranchId, input.signal.newBranchId, fromTurn, toTurn)
    const directory = join(input.dataDir, 'staging', 'blobs'), temporary = join(directory, `rollback-${randomUUID()}.tmp`)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const output = await open(temporary, 'wx', 0o600), hash = createHash('sha256'); let size = 0
    const write = async (bytes: string | Uint8Array) => { const chunk = typeof bytes === 'string' ? Buffer.from(bytes) : bytes; size += chunk.length; if (size > 512 * 1024 * 1024) throw new Error('Superseded content exceeds the object byte budget'); hash.update(chunk); await output.writeFile(chunk) }
    try {
      await write(JSON.stringify({ schema: SESSION_SUPERSEDED_SCHEMA, sessionId: input.sessionId, fromTurn, toTurn, turns: turns.map(turn => ({ turnNumber: turn.turnNumber, ...(turn.turnId ? { turnId: turn.turnId } : {}) })) }).slice(0, -1) + ',"messages":[')
      let count = 0
      for (const range of before.ranges.slice(after.ranges.length)) { if (count++) await write(','); for await (const bytes of rangeBytes(pre, range)) await write(bytes) }
      await write('],"keptCount":' + after.ranges.length + ',"removedCount":' + count + ',"generatedAt":' + JSON.stringify(occurredAt) + '}'); await output.sync()
    } catch (error) { await rm(temporary, { force: true }); throw error }
    finally { await output.close() }
    const sha256 = hash.digest('hex'), path = join(directory, sha256); await rename(temporary, path)
    const codeChange = await generateCodeChange({ sessionId: input.sessionId, scope: 'rollback', mutationsDir: input.mutationsDir, mutations: rollbackMutations(before.document, toTurn), relativePath: input.relativePath, generatedAt: occurredAt })
    const codeSha = createHash('sha256').update(codeChange.bytes).digest('hex')
    const payload: SessionRollbackPayload = { schema: SESSION_ROLLBACK_SCHEMA, rollbackId, sessionId: input.sessionId, occurredAt, fromTurn, toTurn, ...(input.signal.oldBranchId ? { oldBranchId: input.signal.oldBranchId } : {}), newBranchId: input.signal.newBranchId, supersededFromSequence: input.signal.supersededFromSequence, ...(input.signal.supersededToSequence === undefined ? {} : { supersededToSequence: input.signal.supersededToSequence }), superseded: { sha256, size }, codeChange: { sha256: codeSha, size: codeChange.bytes.length, fileCount: codeChange.document.files.length } }
    return { unit: { kind: 'session-rollback', idempotencyKey: `session-rollback:${rollbackId}`, sessionId: input.sessionId, createdAt: occurredAt, payload: JSON.stringify(payload), blobs: [{ sha256: codeSha, bytes: codeChange.bytes }], fileBlobs: [{ sha256, path, sizeBytes: size }] } }
  } finally { await post?.close(); await pre.close() }
}
