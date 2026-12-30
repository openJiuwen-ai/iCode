// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { assertOwnedPathPermissions, protectPrivatePath, type PathPermissionTier } from '@icode-teams/plugin-sdk/node/permissions'
import { createHash } from 'node:crypto'
import { access, lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, sep, win32 } from 'node:path'
import type { SessionImportPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { SessionImportInheritedBaseline } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { SessionJson } from './session-json.js'

export async function ownedDirectory(path: string, privateOnly: boolean | PathPermissionTier = false): Promise<string> {
  if (!isAbsolute(path)) throw new Error('unsafe-path: an absolute canonical directory is required')
  const s = await lstat(path)
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('unsafe-path: directory ownership, links or permissions')
  const canonical = await realpath(path)
  await assertOwnedPathPermissions(canonical, privateOnly)
  return canonical
}
function sourcePath(path: string) {
  const api = /^[A-Za-z]:[\\/]/.test(path) ? win32 : posix
  if (!api.isAbsolute(path) || path.includes('\0') || api.normalize(path) !== path || path.split(/[\\/]/).some(x => x === '..' || x === '.')) throw new Error('unsafe-path: noncanonical source workspace')
  return api
}
export async function mappedDirectory(path: string, mappings: SessionImportPlan['mapping']) {
  const api = sourcePath(path)
  const matches = mappings.filter(m => {
    if (sourcePath(m.sourceRoot) !== api) return false
    const part = api.relative(m.sourceRoot, path)
    return part !== '..' && !part.startsWith(`..${api.sep}`) && !api.isAbsolute(part)
  })
  if (matches.length !== 1) throw new Error('unsafe-path: workspace requires one unambiguous source root mapping')
  const m = matches[0]
  const targetRoot = await ownedDirectory(m.targetRoot)
  const child = api.relative(m.sourceRoot, path).split(api.sep).filter(Boolean)
  const target = join(targetRoot, ...child), part = relative(targetRoot, target)
  if (part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) throw new Error('unsafe-path: mapped workspace escapes the receiver root')
  const canonicalTarget = await ownedDirectory(target)
  if (canonicalTarget !== target) throw new Error('unsafe-path: directory ownership, links or permissions')
  await access(canonicalTarget, constants.R_OK | constants.W_OK | constants.X_OK)
  return canonicalTarget
}
interface StagingMetrics { sourceReadBytes: number; sourceReadCalls: number; outputBytes: number }
async function chunk(file: FileHandle, consume: (text: string) => Promise<void | boolean> | void | boolean, metrics: StagingMetrics) {
  const decoder = new TextDecoder('utf-8', { fatal: true }), buffer = Buffer.alloc(262144)
  let offset = 0
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    if (!bytesRead) break
    metrics.sourceReadBytes += bytesRead; metrics.sourceReadCalls++
    offset += bytesRead
    if (await consume(decoder.decode(buffer.subarray(0, bytesRead), { stream: true })) === false) return
  }
  await consume(decoder.decode())
}
async function copyRanges(file: FileHandle, output: FileHandle, ranges: Array<{ start: number; end: number; key: string }>, metrics: StagingMetrics) {
  let offset = 0, index = 0, started = false
  await chunk(file, async text => {
    while (index < ranges.length && ranges[index].start < offset + text.length) {
      const r = ranges[index], start = Math.max(0, r.start - offset), end = Math.min(text.length, r.end - offset)
      if (!started) { await output.writeFile(`${index ? ',' : ''}${JSON.stringify(r.key)}:`); started = true }
      if (end > start) await output.writeFile(text.slice(start, end))
      if (r.end <= offset + text.length) { index++; started = false }
      else break
    }
    offset += text.length
    if (index === ranges.length) return false
  }, metrics)
  if (index !== ranges.length) throw new Error('snapshot-changed: native history ended early')
}
async function rangeText(file: FileHandle, range: { start: number; end: number }, metrics: StagingMetrics) {
  if (range.end - range.start > 65536) throw new Error('unsupported-format: native metadata exceeds the import budget')
  let offset = 0, result = ''
  await chunk(file, text => {
    const start = Math.max(0, range.start - offset), end = Math.min(text.length, range.end - offset)
    if (end > start) result += text.slice(start, end)
    offset += text.length
    if (offset >= range.end) return false
  }, metrics)
  return result
}
export async function stageImportSnapshot(plan: SessionImportPlan, sessionId: string, destination: string, signal?: AbortSignal) {
  const canonicalParent = await ownedDirectory(dirname(plan.snapshot.path), true)
  const canonicalSnapshot = join(canonicalParent, basename(plan.snapshot.path))
  if (await realpath(plan.snapshot.path) !== canonicalSnapshot) throw new Error('unsafe-path: snapshot is not canonical')
  const file = await open(plan.snapshot.path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const metrics: StagingMetrics = { sourceReadBytes: 0, sourceReadCalls: 0, outputBytes: 0 }
  try {
    const before = await file.stat(), metadata = plan.snapshot.metadata
    if (!before.isFile() || before.size !== metadata.bytes) throw new Error('unsafe-path: snapshot must be a private owned regular file')
    await assertOwnedPathPermissions(plan.snapshot.path, true)
    const hash = createHash('sha256'), parser = new SessionJson()
    const decoder = new TextDecoder('utf-8', { fatal: true }), buffer = Buffer.alloc(262144)
    let offset = 0
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
      if (!bytesRead) break
      metrics.sourceReadBytes += bytesRead; metrics.sourceReadCalls++
      offset += bytesRead; const bytes = buffer.subarray(0, bytesRead)
      hash.update(bytes); parser.write(decoder.decode(bytes, { stream: true }))
    }
    parser.write(decoder.decode())
    const identity = parser.finish(metadata.sessionId, metadata.checkpoint)
    if (parser.values.get('state.last_words_catalog_pointer_record_count')) throw new Error('unsupported-format: external context archive attachments are not present in this snapshot')
    if (offset !== before.size || hash.digest('hex') !== metadata.sha256 || identity.turnCounter !== metadata.turnCounter) throw new Error('snapshot-changed: native snapshot digest or checkpoint differs')
    const usageCount = (key: string, nullable = false): number | null => {
      const path = `state.${key}`, value = parser.values.get(path)
      if (!parser.ranges.has(path)) return nullable ? null : 0
      if (nullable && value === null) return null
      if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('unsupported-format: invalid inherited native usage')
      return value as number
    }
    if (!parser.trajectoryBaselineValid) throw new Error(`unsupported-format: invalid inherited native trajectory: ${parser.trajectoryError}`)
    if (parser.trajectoryBaseline.maxTurnNumber > identity.turnCounter) throw new Error('unsupported-format: invalid inherited native trajectory: turn_number exceeds saved turn_counter')
    const inherited: SessionImportInheritedBaseline = {
      turnCounter: identity.turnCounter,
      usage: { totalTokens: usageCount('total_session_tokens')!, inputTokens: usageCount('total_session_input_tokens')!, outputTokens: usageCount('total_session_output_tokens')!, cacheHitTokens: usageCount('total_session_cache_hit_tokens', true) },
      trajectory: { ...parser.trajectoryBaseline, eventsCopied: false },
    }
    const meta = JSON.parse(await rangeText(file, parser.ranges.get('meta')!, metrics)) as Record<string, unknown>
    if (metadata.format !== 'icode-session-json' || metadata.schemaVersion !== 1 || meta.schema_version !== 1 || meta.kind !== 'chat') throw new Error('unsupported-format: unsupported iCode session schema version or kind')
    if (meta.app_version !== undefined && typeof meta.app_version !== 'string') throw new Error('unsupported-format: invalid source app_version metadata')
    if (typeof meta.primary_cwd !== 'string' || !Array.isArray(meta.working_dirs) || meta.working_dirs.some(x => typeof x !== 'string')) throw new Error('unsupported-format: native workspace metadata is incomplete')
    if (meta.primary_cwd !== plan.source.cwd) throw new Error('snapshot-changed: source workspace differs from the fixed snapshot provenance')
    for (const m of plan.mapping) { sourcePath(m.sourceRoot); await ownedDirectory(m.targetRoot) }
    const cwd = await mappedDirectory(meta.primary_cwd, plan.mapping)
    const workingDirs = await Promise.all((meta.working_dirs as string[]).map(path => mappedDirectory(path, plan.mapping)))
    if (new Set(workingDirs).size !== workingDirs.length) throw new Error('unsafe-path: invalid native working roots')
    const nativeMeta = {
      schema_version: 1, kind: 'chat', session_id: sessionId, primary_cwd: cwd, working_dirs: workingDirs,
      agent_profile: plan.configuration.role, model_profile_id: plan.configuration.model,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...(typeof meta.app_version === 'string' ? { app_version: meta.app_version } : {}),
      title: typeof meta.title === 'string' ? meta.title : '', custom_title: typeof meta.custom_title === 'string' ? meta.custom_title : '', generated_title: typeof meta.generated_title === 'string' ? meta.generated_title : '',
    }
    const output = await open(destination, 'wx', 0o600)
    try {
      await output.writeFile(JSON.stringify({ meta: nativeMeta }).slice(0, -1) + ',"state":{')
      const retained = ['messages', 'compressed_msgs', 'chrys_todos', 'chrys_trajectory', 'last_words', 'last_words_manifest', 'total_session_tokens', 'total_session_input_tokens', 'total_session_output_tokens', 'total_session_cache_hit_tokens']
      const ranges = retained.flatMap(key => { const r = parser.ranges.get(`state.${key}`); return r ? [{ ...r, key }] : [] }).sort((a, b) => a.start - b.start)
      await copyRanges(file, output, ranges, metrics)
      signal?.throwIfAborted()
      await output.writeFile(`,"turn_counter":${identity.turnCounter}},"session_checkpoint_id":${JSON.stringify(sessionId)}}`)
      await output.sync()
      metrics.outputBytes = (await output.stat()).size
    } finally { await output.close() }
    await protectPrivatePath(destination)
    const after = await file.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('snapshot-changed: snapshot was modified while importing')
    return { cwd, workingDirs, liveMessages: parser.ranges.get('state.messages')!.count, compressedBlocks: parser.ranges.get('state.compressed_msgs')!.count, inherited, metrics }
  } finally { await file.close() }
}
