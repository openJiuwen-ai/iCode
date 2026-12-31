// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { SESSION_BLOCK_BYTES, SESSION_PAGE_BYTES, SESSION_PAGE_CHILDREN, SESSION_TREE_DEPTH, type SessionObjectRef } from '@icode-teams/internal-session-ui/session-sharing'
import { MAX_OBJECT_BYTES, REGISTRY_OBJECT_MISMATCH_MESSAGE, readSnapshotTicketObject } from './data-platform-object-ticket.js'

const malformed = () => new Error('data-platform indexed snapshot metadata is malformed')
const mismatch = () => new Error(REGISTRY_OBJECT_MISMATCH_MESSAGE)
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed()
  return value as Record<string, unknown>
}
const objectRef = (value: unknown): SessionObjectRef => {
  const ref = record(value)
  if (!['chunk', 'page'].includes(String(ref.kind)) || typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256)
    || !Number.isSafeInteger(ref.sizeBytes) || Number(ref.sizeBytes) < 1 || Number(ref.sizeBytes) > (ref.kind === 'chunk' ? SESSION_BLOCK_BYTES : SESSION_PAGE_BYTES)) throw malformed()
  return { kind: ref.kind as SessionObjectRef['kind'], sha256: ref.sha256, sizeBytes: Number(ref.sizeBytes) }
}

export async function readIndexedSessionObject(sha256: string, value: unknown,
  locate: (snapshotId: string, path: string[], signal: AbortSignal) => Promise<unknown>,
  options: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer> {
  const snapshot = record(value)
  if (snapshot.found !== true || snapshot.kind !== 'session-snapshot' || snapshot.sha256 !== sha256
    || typeof snapshot.snapshotId !== 'string' || !snapshot.snapshotId || snapshot.snapshotId.length > 256
    || !Number.isSafeInteger(snapshot.sizeBytes) || Number(snapshot.sizeBytes) < 1 || Number(snapshot.sizeBytes) > MAX_OBJECT_BYTES) throw malformed()
  const root = objectRef(snapshot.root), size = Number(snapshot.sizeBytes), snapshotId = snapshot.snapshotId
  if (root.kind !== 'page') throw malformed()
  const limit = Math.min(size, options.maxBytes ?? size)
  if (!Number.isSafeInteger(limit) || limit < 0) throw malformed()
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
  signal.throwIfAborted()
  const output = Buffer.allocUnsafe(limit), partial = limit < size
  let written = 0, bodyBytes = 0, pages = 0, chunks = 0
  const read = async (expected: SessionObjectRef, path: string[]): Promise<Buffer> => {
    signal.throwIfAborted()
    if (path.length > SESSION_TREE_DEPTH + 1) throw malformed()
    const reply = record(await locate(snapshotId, path, signal)), ref = objectRef(reply.object)
    if (reply.found !== true || reply.kind !== 'session-snapshot-object' || reply.snapshotId !== snapshotId
      || ref.kind !== expected.kind || ref.sha256 !== expected.sha256 || ref.sizeBytes !== expected.sizeBytes) throw malformed()
    const bytes = await readSnapshotTicketObject(ref.sizeBytes, reply.ticket, { signal })
    if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) throw mismatch()
    return bytes
  }
  const visit = async (ref: SessionObjectRef, path: string[], parentLevel?: number): Promise<void> => {
    signal.throwIfAborted()
    if (partial && written === limit) return
    if (ref.kind === 'chunk') {
      if (parentLevel !== 0 || ++chunks > 4096) throw malformed()
      const bytes = await read(ref, path)
      bodyBytes += bytes.length
      if (bodyBytes > size) throw mismatch()
      const keep = Math.min(bytes.length, limit - written)
      bytes.copy(output, written, 0, keep); written += keep
      return
    }
    if (++pages > 256) throw malformed()
    const bytes = await read(ref, path)
    let value: unknown
    try { value = JSON.parse(bytes.toString('utf8')) } catch { throw malformed() }
    const page = record(value), level = page.level
    if (page.schema !== 'shared-session.page.v1' || !Number.isSafeInteger(level) || Number(level) < 0 || Number(level) >= SESSION_TREE_DEPTH
      || parentLevel !== undefined && level !== parentLevel - 1 || !Array.isArray(page.children) || !page.children.length || page.children.length > SESSION_PAGE_CHILDREN) throw malformed()
    for (const child of page.children) {
      const next = objectRef(child)
      if (next.kind !== (level === 0 ? 'chunk' : 'page')) throw malformed()
      await visit(next, [...path, next.sha256], Number(level))
      if (partial && written === limit) break
    }
  }
  await visit(root, [root.sha256])
  if (written !== limit || !partial && (bodyBytes !== size || createHash('sha256').update(output).digest('hex') !== sha256)) throw mismatch()
  return output
}
