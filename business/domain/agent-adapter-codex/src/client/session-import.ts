// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { constants } from 'node:fs'
import { assertOwnedPathPermissions, ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { checkedSessionImportCommand, type SessionImportCommand, type SessionImportEvidence, type SessionImportPlan, type SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { SessionImportBaselineOpenResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import { checkedSessionImportProvenance, type SessionImportInheritedBaseline, type SessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import type { SessionItem, SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { isVerifiedCodexVersion } from '../shared/verified-version.js'
import { importDigest as sha, readImportRecord, saveImportRecord } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { CodexNativeSessions } from './native-sessions.js'
import { codexSessionsRoot, isCodexUuid, locateCodexRollout, readCodexConfigDefaults } from './rollout-locator.js'
import type { CodexSessionExports } from './session-export.js'

export interface CodexNativeImportJob {
  key: string
  authority: SessionImportReceipt['authority']
  command: Exclude<SessionImportCommand, { action: 'session.import.capabilities' }>
}

interface SavedCodexImport {
  digest: string
  binding: string
  proof: string
  preparedSha256: string
  plan: SessionImportPlan
  workingDirs: string[]
  inherited: SessionImportInheritedBaseline
  rolloutRelPath?: string
  receipt: SessionImportReceipt
}

export function codexSessionImportBaselineExportOwner(authority: SessionImportReceipt['authority'], owner: SessionOwner): string {
  if (!authority || Object.keys(authority).sort().join(',') !== 'deviceId,serviceBinding,subject'
    || Object.values(authority).some(value => typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0'))
    || owner.adapterId !== 'codex' || owner.environment !== 'local' || !owner.instanceId || owner.instanceId.length > 4096 || owner.instanceId.includes('\0')) {
    throw new Error('Invalid Codex native baseline authority')
  }
  return `session-import-baseline:${sha([authority, owner, 'session-management'])}`
}

async function ownedDirectory(path: string, privateOnly = false): Promise<string> {
  if (!isAbsolute(path)) throw new Error('unsafe-path: directory must be absolute')
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe-path: directory must be a regular directory')
  const canonical = await realpath(path)
  await assertOwnedPathPermissions(canonical, privateOnly)
  return canonical
}

function sourcePathApi(value: string) {
  if (!value || value.includes('\0') || value.length > 4096) return undefined
  const api = /^[A-Za-z]:[\\/]/.test(value) ? win32 : posix
  return api.isAbsolute(value) ? api : undefined
}

function mapPath(sourcePath: string, mapping: SessionImportPlan['mapping']): string {
  const api = sourcePathApi(sourcePath)
  if (api) {
    const srcNormalized = api.resolve(sourcePath)
    for (const rule of mapping) {
      if (sourcePathApi(rule.sourceRoot) !== api) continue
      const srcRoot = api.resolve(rule.sourceRoot)
      const dstRoot = resolve(rule.targetRoot)
      const rel = api.relative(srcRoot, srcNormalized)
      if (!rel) return dstRoot
      if (!api.isAbsolute(rel) && rel.split(api.sep)[0] !== '..') {
        const segments = rel.split(api.sep).filter(Boolean)
        const target = join(dstRoot, ...segments)
        const check = relative(dstRoot, target)
        if (!isAbsolute(check) && check.split(sep)[0] !== '..') return target
      }
    }
  }
  return resolve(mapping[0]!.targetRoot)
}

async function mappedDirectory(sourceCwd: string, mapping: SessionImportPlan['mapping']): Promise<string> {
  if (!mapping.length) throw new Error('Invalid session import mapping')
  const target = mapPath(sourceCwd, mapping)
  const canonical = await ownedDirectory(target)
  return canonical
}

function mappedRuntimePath(value: unknown, mapping: SessionImportPlan['mapping']): string {
  if (typeof value !== 'string') throw new Error('unsupported-format: invalid Codex runtime path')
  const api = sourcePathApi(value)
  if (!api) throw new Error('unsupported-format: invalid Codex runtime path')
  const srcNormalized = api.resolve(value)
  for (const rule of mapping) {
    if (sourcePathApi(rule.sourceRoot) !== api) continue
    const srcRoot = api.resolve(rule.sourceRoot)
    const dstRoot = resolve(rule.targetRoot)
    const rel = api.relative(srcRoot, srcNormalized)
    if (!rel) return dstRoot
    if (!api.isAbsolute(rel) && rel.split(api.sep)[0] !== '..') {
      const segments = rel.split(api.sep).filter(Boolean)
      const target = resolve(dstRoot, ...segments)
      const check = relative(dstRoot, target)
      if (!isAbsolute(check) && check.split(sep)[0] !== '..') return target
    }
  }
  throw new Error('unsupported-format: unmapped Codex runtime path')
}

function mappedFilesystem(xml: unknown, mapping: SessionImportPlan['mapping']): string {
  if (typeof xml !== 'string') throw new Error('unsupported-format: invalid Codex filesystem')
  function fail(): never { throw new Error('unsupported-format: unknown Codex filesystem structure') }
  const children: Record<string, string[]> = { '': ['filesystem'], filesystem: ['workspace_roots', 'permission_profile'], workspace_roots: ['root'], permission_profile: ['file_system'], file_system: ['entry'], entry: ['path', 'special'], path: [], root: [], special: [] }
  const decode = (text: string) => text.replace(/&([^;]*);/g, (_all, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (named[entity]) return named[entity]
    if (/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(entity)) return String.fromCodePoint(entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)))
    return fail()
  })
  const encode = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const stack: Array<{ tag: string; start: number; children: string[] }> = [], edits: Array<{ start: number; end: number; text: string }> = []
  let offset = 0, roots = 0
  for (const match of xml.matchAll(/<[^>]*>|[^<]+/g)) {
    if (match.index !== offset) fail()
    offset += match[0].length
    const token = match[0], parent = stack.at(-1)
    if (!token.startsWith('<')) { if (!parent || children[parent.tag]!.length) { if (token.trim()) fail() } continue }
    const closing = token.match(/^<\/([a-z_]+)>$/)
    if (closing) {
      const node = stack.pop()
      if (!node || node.tag !== closing[1]) fail()
      if (node.tag === 'filesystem' && node.children.join(',') !== 'workspace_roots,permission_profile'
        || node.tag === 'workspace_roots' && !node.children.length
        || node.tag === 'permission_profile' && node.children.join(',') !== 'file_system'
        || node.tag === 'entry' && (node.children.length !== 1 || !['path', 'special'].includes(node.children[0]!))) fail()
      if (node.tag === 'path' || node.tag === 'root') {
        const raw = xml.slice(node.start, match.index)
        if (raw.replace(/&[^;]*;/g, '').includes('&')) fail()
        edits.push({ start: node.start, end: match.index, text: encode(mappedRuntimePath(decode(raw), mapping)) })
      }
      if (node.tag === 'special' && ![':root', ':slash_tmp', ':tmpdir'].includes(xml.slice(node.start, match.index))) fail()
      continue
    }
    const openTag = token.match(/^<([a-z_]+)([^<>]*)>$/)
    if (!openTag || !children[parent?.tag ?? '']?.includes(openTag[1]!)) fail()
    const tag = openTag[1]!, attrs = openTag[2]!, attribute = attrs.match(/^\s+(type|access)="([^"<>]+)"\s*$/)
    if (['permission_profile', 'file_system'].includes(tag) ? attribute?.[1] !== 'type'
      : tag === 'entry' ? attribute?.[1] !== 'access' || !['read', 'write'].includes(attribute[2]!) : attrs.trim() !== '') fail()
    if (!parent) { if (++roots !== 1) fail() } else parent.children.push(tag)
    stack.push({ tag, start: offset, children: [] })
  }
  if (offset !== xml.length || stack.length || roots !== 1) fail()
  let result = xml
  for (const edit of edits.reverse()) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end)
  return result
}

function mappedWorldState(payload: Record<string, unknown>, mapping: SessionImportPlan['mapping']): Record<string, unknown> {
  const record = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unsupported-format: invalid Codex world_state')
    return value as Record<string, unknown>
  }
  if (typeof payload.full !== 'boolean') throw new Error('unsupported-format: invalid Codex world_state mode')
  const state = record(payload.state)
  if (!Object.hasOwn(state, 'environments')) {
    if (payload.full) throw new Error('unsupported-format: missing Codex runtime environment')
    return payload
  }
  const env = record(state.environments)
  if (Object.keys(env).some(key => !['environments', 'current_date', 'timezone', 'filesystem'].includes(key))) throw new Error('unsupported-format: unknown Codex runtime environment')
  const mapped = { ...env }
  if (Object.hasOwn(env, 'environments')) {
    const environments = record(env.environments)
    if (Object.keys(environments).some(key => key !== 'local') || !environments.local) throw new Error('unsupported-format: unknown Codex environment source')
    const local = record(environments.local)
    if (Object.keys(local).some(key => !['cwd', 'status', 'shell'].includes(key))) throw new Error('unsupported-format: unknown Codex local environment')
    mapped.environments = { ...environments, local: { ...local, cwd: mappedRuntimePath(local.cwd, mapping) } }
  } else if (payload.full) throw new Error('unsupported-format: missing Codex local environment')
  if (Object.hasOwn(env, 'filesystem')) mapped.filesystem = mappedFilesystem(env.filesystem, mapping)
  else if (payload.full) throw new Error('unsupported-format: missing Codex filesystem')
  return { ...payload, state: { ...state, environments: mapped } }
}

async function hashFile(filePath: string): Promise<string> {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

async function stageCodexRolloutSnapshot(
  plan: SessionImportPlan,
  newSessionId: string,
  tempPath: string,
): Promise<{ cwd: string; workingDirs: string[]; inherited: SessionImportInheritedBaseline }> {
  const raw = await readFile(plan.snapshot.path)
  const actualSha = createHash('sha256').update(raw).digest('hex')
  if (raw.byteLength !== plan.snapshot.metadata.bytes || actualSha !== plan.snapshot.metadata.sha256) {
    throw new Error('snapshot-integrity: materialized Codex rollout digest or size differs')
  }
  const targetCwd = await mappedDirectory(plan.source.cwd, plan.mapping)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  if (!lines.length) throw new Error('unsupported-format: empty Codex rollout snapshot')

  const rewritten: string[] = []
  let hasSessionMeta = false
  const seenTurns = new Set<string>()
  const workingDirs = new Set<string>([targetCwd])

  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown
    try { parsed = JSON.parse(lines[i]!) } catch { throw new Error(`unsupported-format: invalid JSONL at line ${i + 1}`) }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`unsupported-format: invalid rollout entry at line ${i + 1}`)
    }
    const rec = parsed as Record<string, unknown>
    const payload = rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
      ? { ...(rec.payload as Record<string, unknown>) }
      : undefined
    if (rec.type === 'world_state' && !payload) throw new Error('unsupported-format: invalid Codex world_state payload')
    if (payload && rec.type === 'session_meta') {
      if (payload.history_mode !== undefined && !['legacy', 'paginated'].includes(String(payload.history_mode))) throw new Error('unsupported-format: unknown Codex history mode')
      hasSessionMeta = true
      payload.id = newSessionId
      payload.session_id = newSessionId
      payload.cwd = targetCwd
      payload.source = 'cli'
      if (Array.isArray(payload.runtime_workspace_roots)) {
        payload.runtime_workspace_roots = [targetCwd]
      }
      rewritten.push(JSON.stringify({ ...rec, payload }))
    } else if (payload && rec.type === 'world_state') {
      rewritten.push(JSON.stringify({ ...rec, payload: mappedWorldState(payload, plan.mapping) }))
    } else if (payload && rec.type === 'turn_context') {
      payload.cwd = targetCwd
      if (plan.configuration.model) payload.model = plan.configuration.model
      if (typeof payload.turn_id === 'string' && payload.turn_id) seenTurns.add(payload.turn_id)
      rewritten.push(JSON.stringify({ ...rec, payload }))
    } else {
      if (payload && rec.type === 'event_msg') {
        if ((payload.type === 'task_started' || payload.type === 'task_complete') && typeof payload.turn_id === 'string' && payload.turn_id) {
          seenTurns.add(payload.turn_id)
        }
        if (typeof payload.thread_id === 'string') payload.thread_id = newSessionId
      }
      if (payload && rec.type === 'token_usage_record') {
        if (typeof payload.thread_id === 'string') payload.thread_id = newSessionId
        if (typeof payload.session_id === 'string') payload.session_id = newSessionId
      }
      rewritten.push(JSON.stringify(payload ? { ...rec, payload } : rec))
    }
  }
  if (!hasSessionMeta) throw new Error('unsupported-format: Codex rollout missing session_meta')

  const stagedBytes = Buffer.from(rewritten.join('\n') + '\n', 'utf8')
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(stagedBytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await protectPrivatePath(tempPath)

  const effectiveTurns = plan.snapshot.metadata.turnCounter
  return {
    cwd: targetCwd,
    workingDirs: [...workingDirs],
    inherited: {
      turnCounter: effectiveTurns,
      usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null },
      trajectory: { turnCount: effectiveTurns, maxTurnNumber: effectiveTurns, maxStartedSequence: 0, eventsCopied: false },
    },
  }
}

function codexImportProvenance(saved: SavedCodexImport): SessionImportProvenance {
  return checkedSessionImportProvenance({
    contractVersion: 1,
    kind: 'codex-session-import',
    nativeSessionId: saved.receipt.native.sessionId,
    source: {
      snapshotId: saved.receipt.source.snapshotId,
      streamId: saved.receipt.source.streamId,
      contributorId: saved.receipt.source.contributorId,
      deviceId: saved.receipt.source.deviceId,
    },
    snapshot: saved.receipt.snapshot,
    recipient: {
      subject: saved.receipt.authority.subject,
      deviceId: saved.receipt.authority.deviceId,
      serviceBindingId: 'sha256:' + createHash('sha256').update(saved.receipt.authority.serviceBinding).digest('hex'),
    },
    inherited: saved.inherited,
  }, saved.receipt.native.sessionId)
}

function verifySavedNativeHistory(rollout: Buffer, actual: SessionItem[]) {
  const rows = rollout.toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { type: string; payload?: Record<string, any> })
  const expected = new Map<string, Pick<SessionItem, 'id' | 'kind' | 'text' | 'status'>>()
  for (const row of rows) {
    const p = row.payload
    if (row.type !== 'event_msg' || !p || !['item_started', 'item_completed'].includes(p.type)) continue
    const item = p.item
    if (!item || typeof item.id !== 'string' || !item.id) throw new Error('unsupported-format: native saved item has no identity')
    const textParts = (parts: unknown, type: string) => {
      if (!Array.isArray(parts) || parts.some(part => !part || part.type !== type || typeof part.text !== 'string')) throw new Error('unsupported-format: native saved text is not supported')
      return parts.map(part => part.text).join('\n')
    }
    let projection: Pick<SessionItem, 'id' | 'kind' | 'text' | 'status'>
    if (item.type === 'UserMessage') projection = { id: item.id, kind: 'user', text: textParts(item.content, 'text') }
    else if (item.type === 'AgentMessage') projection = { id: item.id, kind: 'assistant', text: textParts(item.content, 'Text') }
    else if (item.type === 'Reasoning') {
      if (![item.summary_text, item.raw_content].every(parts => Array.isArray(parts) && parts.every(part => typeof part === 'string'))) throw new Error('unsupported-format: invalid native saved reasoning')
      projection = { id: item.id, kind: 'reasoning', text: [...item.summary_text, ...item.raw_content].join('\n') }
    } else if (item.type === 'CommandExecution') {
      if (typeof item.aggregated_output !== 'string') throw new Error('unsupported-format: invalid native saved command output')
      projection = { id: item.id, kind: 'tool', text: item.aggregated_output, status: item.status }
    } else if (item.type === 'FileChange') {
      if (!item.changes || typeof item.changes !== 'object' || Array.isArray(item.changes)) throw new Error('unsupported-format: invalid native saved changes')
      projection = { id: item.id, kind: 'tool', text: Object.keys(item.changes).join('\n'), status: item.status }
    } else throw new Error('unsupported-format: unsupported native saved history item')
    expected.set(item.id, projection)
  }
  const meta = rows.find(row => row.type === 'session_meta')?.payload
  if (meta?.history_mode !== undefined && !['legacy', 'paginated'].includes(meta.history_mode)) throw new Error('unsupported-format: unknown Codex history mode')
  if (meta?.history_mode === 'paginated') {
    if (!expected.size || actual.length !== expected.size) throw new Error('Codex native restore did not load the complete saved history')
    const items = [...expected.values()]
    if (items.some((saved, index) => saved.id !== actual[index]?.id || saved.kind !== actual[index]?.kind || saved.text !== actual[index]?.text || saved.status !== undefined && saved.status !== actual[index]?.status)) {
      throw new Error('Codex native restore history differs from the fixed snapshot')
    }
  } else {
    const messages = rows.filter(row => row.type === 'response_item' && row.payload?.type === 'message' && ['user', 'assistant'].includes(row.payload.role)).map(row => ({ kind: row.payload!.role, text: row.payload!.content.map((part: { text: string }) => part.text).join('\n') }))
    const read = actual.filter(item => item.kind === 'user' || item.kind === 'assistant')
    if (!messages.length || messages.length !== read.length || messages.some((item, index) => item.kind !== read[index]?.kind || item.text !== read[index]?.text)) throw new Error('Codex native restore did not load the saved conversation')
  }
}

async function verifyCodexImportedThread(
  installation: CodexInstallation,
  receipt: SessionImportReceipt,
  rolloutFile: string,
  preparedSha256: string,
  signal: AbortSignal,
): Promise<SessionImportEvidence> {
  if (!installation.configRoot) throw new Error('Codex configuration root is unavailable')
  const native = new CodexNativeSessions({
    entry: installation.entry,
    configRoot: installation.configRoot,
    version: installation.version,
  })
  try {
    const fixedHistory = await readFile(rolloutFile)
    if (createHash('sha256').update(fixedHistory).digest('hex') !== preparedSha256) throw new Error('Codex fixed import snapshot changed before native restore')
    const read = await native.restoreImported(receipt.native.sessionId, { cwd: receipt.native.cwd, model: receipt.configuration.model }, {
      maxItems: fixedHistory.toString('utf8').split('\n').filter(line => line.trim()).length,
      maxTextBytes: fixedHistory.byteLength,
    }, signal)
    if (!read?.session || read.session.id !== receipt.native.sessionId || read.session.cwd !== receipt.native.cwd
      || read.connection !== 'connected' || read.error || read.cursor || !Array.isArray(read.items)) {
      throw new Error('Codex native restore did not verify imported thread identity and directory')
    }
    const rolloutBytes = await readFile(rolloutFile)
    if (!rolloutBytes.subarray(0, fixedHistory.length).equals(fixedHistory)) throw new Error('Codex native restore changed the fixed saved history')
    signal.throwIfAborted()
    verifySavedNativeHistory(fixedHistory, read.items)
    const historySha256 = createHash('sha256').update(rolloutBytes).digest('hex')
    return {
      kind: 'codex-app-server-thread-read',
      ...(installation.version ? { nativeVersion: installation.version } : {}),
      sourceHistorySha256: receipt.snapshot.sha256,
      liveMessages: Array.isArray(read.items) ? read.items.length : 0,
      compressedBlocks: 0,
      compressedMessages: 0,
      historySha256,
      cwd: read.session.cwd,
      role: receipt.configuration.role,
      model: receipt.configuration.model,
      baseline: 'receiver-captured',
      nativePeakRssBytes: process.memoryUsage().rss,
      verifiedAt: new Date().toISOString(),
    }
  } finally {
    await native.dispose()
  }
}

export class CodexSessionImports {
  private readonly running = new Map<string, { task: Promise<void>; controller: AbortController }>()
  private readonly pending = new Map<string, Promise<unknown>>()
  private readonly failures = new Map<string, unknown>()
  private stopped = false

  constructor(private readonly dataDir: string, private readonly terminalDataDir: string) {}

  private binding(i: CodexInstallation) {
    return sha([i.id, i.kind, i.entry, i.target, i.version ?? null, i.configRoot ?? null])
  }

  private async verifyConfiguration(i: CodexInstallation, plan: SessionImportPlan) {
    if (i.kind !== 'cli' || !i.configRoot || !isVerifiedCodexVersion(i.version)) {
      throw new Error('unsupported-capability: this Codex CLI installation has no verified import runtime')
    }
    const defaults = await readCodexConfigDefaults(i.configRoot)
    return sha([defaults.configRevision, plan.configuration.role, plan.configuration.model])
  }

  async capabilities(i: CodexInstallation) {
    const supported = i.kind === 'cli' && i.status === 'ready' && Boolean(i.configRoot) && isVerifiedCodexVersion(i.version)
    return {
      contractVersion: 1,
      supported,
      format: 'codex-rollout-jsonl',
      schemaVersions: [1],
      maxBytes: 536870912,
      maxConcurrentJobs: 2,
      history: 'current-saved-branch',
      verification: 'codex-app-server-thread-read',
    }
  }

  async openBaseline(
    i: CodexInstallation,
    authority: SessionImportReceipt['authority'],
    nativeSessionId: string,
    exports: CodexSessionExports,
  ): Promise<SessionImportBaselineOpenResult> {
    if (this.stopped) throw new Error('Codex native import adapter is stopping')
    if (i.kind !== 'cli' || !i.configRoot || !isVerifiedCodexVersion(i.version) || !isCodexUuid(nativeSessionId)) {
      throw new Error('Codex native baseline requires the exact supported local source')
    }
    const owner: SessionOwner = { adapterId: 'codex', instanceId: i.id, environment: 'local' }
    const exportOwner = codexSessionImportBaselineExportOwner(authority, owner)
    const rolloutPath = await locateCodexRollout(codexSessionsRoot(i.configRoot), nativeSessionId)
    if (!rolloutPath) throw new Error('Codex native baseline rollout file is unavailable')
    const markerPath = join(dirname(rolloutPath), `.teams-import-${nativeSessionId}.json`)
    const marker = await readImportRecord<Record<string, unknown>>(markerPath)
    if (!marker || marker.contractVersion !== 1 || marker.sessionId !== nativeSessionId
      || typeof marker.key !== 'string' || !/^[a-f0-9]{64}$/.test(marker.key)
      || typeof marker.digest !== 'string' || !/^[a-f0-9]{64}$/.test(marker.digest)
      || typeof marker.requestId !== 'string' || !marker.requestId) {
      throw new Error('Codex native baseline has no valid import ownership record')
    }
    const directory = join(this.dataDir, 'codex-native-imports')
    await ownedDirectory(directory, true)
    const saved = await readImportRecord<SavedCodexImport>(join(directory, marker.key + '.json'))
    if (!saved || saved.binding !== this.binding(i) || saved.digest !== marker.digest
      || saved.receipt.requestId !== marker.requestId || saved.receipt.native.sessionId !== nativeSessionId
      || sha(saved.receipt.authority) !== sha(authority) || sha(saved.receipt.owner) !== sha(owner)
      || !['loaded', 'opened', 'open-unknown'].includes(saved.receipt.stage)) {
      throw new Error('Codex native baseline job, recipient or loaded evidence differs')
    }
    const provenance = codexImportProvenance(saved)
    const stagedPath = join(directory, marker.key + '.snapshot')
    const file = await open(stagedPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    let admitted = false
    try {
      const info = await file.stat()
      const result = await exports.admitPrepared(
        exportOwner,
        file,
        {
          format: 'codex-rollout-jsonl',
          schemaVersion: 1,
          sessionId: nativeSessionId,
          checkpoint: saved.preparedSha256.slice(0, 32),
          sha256: saved.preparedSha256,
          bytes: info.size,
          turnCounter: provenance.inherited.turnCounter,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
        stagedPath,
      )
      admitted = true
      return {
        contractVersion: 1,
        kind: 'session-import-baseline',
        handle: result.handle,
        owner,
        nativeSessionId,
        recipient: { ...provenance.recipient },
        provenance,
        provenanceSha256: sha(provenance),
        expected: { sha256: saved.preparedSha256, bytes: info.size },
        maxChunkBytes: result.maxChunkBytes,
      }
    } finally {
      if (!admitted) await file.close()
    }
  }

  async call(i: CodexInstallation, job: CodexNativeImportJob, runtimeEnv?: Record<string, string>): Promise<SessionImportReceipt | undefined> {
    if (this.stopped) throw new Error('Codex native import adapter is stopping')
    if (!job || !/^[a-f0-9]{64}$/.test(job.key) || !job.authority || Object.keys(job.authority).sort().join(',') !== 'deviceId,serviceBinding,subject') {
      throw new Error('Invalid Codex native import job')
    }
    const command = checkedSessionImportCommand(job.command)
    if (command.action === 'session.import.prepare') {
      if (command.owner.adapterId !== 'codex') {
        throw new Error('unsupported-capability: Codex adapter only imports codex sessions')
      }
      if (command.plan.snapshot.metadata.format !== 'codex-rollout-jsonl' || command.plan.snapshot.metadata.schemaVersion !== 1) {
        throw new Error('unsupported-format: Codex adapter only imports codex-rollout-jsonl schemaVersion 1 snapshots')
      }
    }
    if (command.action === 'session.import.capabilities'
      || command.expectedAuthority.subject !== job.authority.subject
      || command.expectedAuthority.serviceBinding !== job.authority.serviceBinding) {
      throw new Error('Codex native import authority changed')
    }
    if (this.failures.has(job.key)) throw new Error('Codex native import receipt persistence failed')
    const directory = join(this.dataDir, 'codex-native-imports')
    await ensurePrivateDirectory(directory)
    await ownedDirectory(directory, true)
    const path = join(directory, job.key + '.json')
    const staged = join(directory, job.key + '.snapshot')

    const read = async () => {
      const saved = await readImportRecord<SavedCodexImport>(path)
      if (saved && (saved.binding !== this.binding(i) || saved.receipt.requestId !== command.requestId || JSON.stringify(saved.receipt.authority) !== JSON.stringify(job.authority))) {
        throw new Error('Codex native import receipt owner or installation changed')
      }
      return saved
    }

    if (command.action === 'session.import.get') return (await read())?.receipt
    if (!this.pending.has(job.key) && !this.running.has(job.key) && new Set([...this.pending.keys(), ...this.running.keys()]).size >= 2) {
      throw new Error('capacity-exceeded: Codex native import job limit')
    }

    const previous = this.pending.get(job.key)
    const task = (async () => {
      if (previous) await Promise.allSettled([previous])
      if (this.stopped) throw new Error('Codex native import adapter is stopping')
      if (this.failures.has(job.key)) throw new Error('Codex native import receipt persistence failed')
      const running = this.running.get(job.key)
      if (running) {
        const saved = await read()
        if (command.action === 'session.import.prepare' && saved?.digest !== sha(command)) {
          throw new Error('idempotency-conflict: import request input changed')
        }
        const advances = command.action === 'session.import.load' && saved?.receipt.stage === 'prepared'
          || command.action === 'session.import.open' && saved?.receipt.stage === 'loaded'
        if (!advances) return saved?.receipt
        await running.task
        if (this.stopped) throw new Error('Codex native import adapter is stopping')
        if (this.failures.has(job.key)) throw new Error('Codex native import receipt persistence failed')
      }
      const release = await acquireFileLock(path + '.lock')
      let background = false
      try {
        const saved = await read()
        if (this.stopped) throw new Error('Codex native import adapter is stopping')
        if (this.failures.has(job.key)) throw new Error('Codex native import receipt persistence failed')
        if (command.action === 'session.import.prepare') {
          const digest = sha(command)
          if (saved) {
            if (saved.digest !== digest) throw new Error('idempotency-conflict: import request input changed')
            if (saved.preparedSha256) return saved.receipt
          }
          if (command.owner.instanceId !== i.id) throw new Error('Codex native import selected installation changed')
          const sessionId = saved?.receipt.native.sessionId ?? randomUUID()
          const cwd = await mappedDirectory(command.plan.source.cwd, command.plan.mapping)
          const receipt: SessionImportReceipt = {
            contractVersion: 1,
            requestId: command.requestId,
            authority: job.authority,
            owner: command.owner,
            source: command.plan.source,
            snapshot: command.plan.snapshot.metadata,
            mapping: command.plan.mapping,
            configuration: command.plan.configuration,
            native: { sessionId, cwd },
            stage: 'preparing',
            updatedAt: new Date().toISOString(),
          }
          const record: SavedCodexImport = {
            digest,
            binding: this.binding(i),
            proof: '',
            preparedSha256: '',
            plan: command.plan,
            workingDirs: [],
            inherited: {
              turnCounter: 0,
              usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null },
              trajectory: { turnCount: 0, maxTurnNumber: 0, maxStartedSequence: 0, eventsCopied: false },
            },
            receipt,
          }
          await saveImportRecord(path, record)
          const controller = new AbortController()
          const temp = staged + '.' + randomUUID()
          const preparing = (async () => {
            try {
              record.proof = await this.verifyConfiguration(i, command.plan)
              if (controller.signal.aborted) throw new Error('Codex import preparation stopped')
              const prepared = await stageCodexRolloutSnapshot(command.plan, sessionId, temp)
              record.preparedSha256 = await hashFile(temp)
              await rename(temp, staged)
              record.workingDirs = prepared.workingDirs
              record.inherited = prepared.inherited
              if (prepared.cwd !== cwd) throw new Error('Codex import workspace changed')
              record.receipt.stage = 'prepared'
            } catch (error) {
              controller.abort()
              record.preparedSha256 = ''
              record.workingDirs = []
              record.receipt.stage = 'failed'
              record.receipt.diagnostic = error instanceof Error ? error.message : 'Codex 快照完整性或目录映射校验失败'
            } finally {
              record.receipt.updatedAt = new Date().toISOString()
              try { await rm(temp, { force: true }); await saveImportRecord(path, record) }
              finally { try { await release() } finally { this.running.delete(job.key) } }
            }
          })()
          this.running.set(job.key, { task: preparing.catch(error => { this.failures.set(job.key, error) }), controller })
          background = true
          return receipt
        }

        if (!saved) throw new Error('Codex import request does not exist; prepare the exact snapshot first')
        if (!saved.preparedSha256 || !saved.proof) throw new Error('Codex import preparation has not completed')
        if (command.action === 'session.import.load' && ['loaded', 'opened', 'open-unknown'].includes(saved.receipt.stage)) {
          return saved.receipt
        }

        if (command.action === 'session.import.open') {
          if (saved.receipt.stage === 'opened') return saved.receipt
          if (saved.receipt.stage !== 'loaded' || !saved.receipt.loadedEvidence) {
            throw new Error('Codex native import has not verified loaded history')
          }
          saved.receipt.stage = 'open-unknown'
          saved.receipt.updatedAt = new Date().toISOString()
          await saveImportRecord(path, saved)
          try {
            if (await this.verifyConfiguration(i, saved.plan) !== saved.proof) throw new Error('Recipient Codex configuration changed')
            for (const dir of new Set([saved.receipt.native.cwd, ...saved.workingDirs])) await ownedDirectory(dir)
            const args = ['resume', saved.receipt.native.sessionId, '-C', saved.receipt.native.cwd]
            if (saved.receipt.configuration.model) args.push('-m', saved.receipt.configuration.model)
            const terminalResult = await startLocalTerminal(
              {
                kind: 'cli',
                command: i.entry,
                args,
                environment: {
                  ...(runtimeEnv ?? {}),
                  ...(i.configRoot ? { CODEX_HOME: i.configRoot } : {}),
                },
              },
              { dataDir: this.terminalDataDir, cwd: saved.receipt.native.cwd, toolName: 'Codex' },
            )
            if ('instructions' in terminalResult && terminalResult.instructions) {
              saved.receipt.stage = 'loaded'
              saved.receipt.terminal = {
                status: 'manual-required',
                message: terminalResult.message,
                instructions: terminalResult.instructions,
              } as unknown as SessionImportReceipt['terminal']
              saved.receipt.diagnostic = undefined
            } else {
              saved.receipt.stage = 'opened'
              saved.receipt.terminal = { status: 'resumed' }
              saved.receipt.diagnostic = undefined
            }
          } catch (error) {
            saved.receipt.stage = 'loaded'
            saved.receipt.diagnostic = error instanceof Error ? error.message : '无法在终端打开已导入的 Codex 会话'
          } finally {
            saved.receipt.updatedAt = new Date().toISOString()
            await saveImportRecord(path, saved)
          }
          return saved.receipt
        }

        saved.receipt.stage = 'load-unknown'
        saved.receipt.diagnostic = undefined
        saved.receipt.updatedAt = new Date().toISOString()
        await saveImportRecord(path, saved)
        const record = saved
        const controller = new AbortController()
        const loading = (async () => {
          try {
            if (await this.verifyConfiguration(i, record.plan) !== record.proof) throw new Error('Recipient Codex configuration changed')
            controller.signal.throwIfAborted()
            for (const dir of new Set([record.receipt.native.cwd, ...record.workingDirs])) await ownedDirectory(dir)
            if (await hashFile(staged) !== record.preparedSha256) throw new Error('Prepared Codex snapshot changed')
            const sessions = codexSessionsRoot(i.configRoot!)
            const now = new Date()
            const yyyy = String(now.getUTCFullYear())
            const mm = String(now.getUTCMonth() + 1).padStart(2, '0')
            const dd = String(now.getUTCDate()).padStart(2, '0')
            const stamp = `${yyyy}-${mm}-${dd}T${String(now.getUTCHours()).padStart(2, '0')}-${String(now.getUTCMinutes()).padStart(2, '0')}-${String(now.getUTCSeconds()).padStart(2, '0')}`
            const dayDir = join(sessions, yyyy, mm, dd)
            await mkdir(dayDir, { recursive: true, mode: 0o700 })
            await ownedDirectory(dayDir)
            const rolloutName = `rollout-${stamp}-${record.receipt.native.sessionId}.jsonl`
            const targetRollout = record.rolloutRelPath
              ? join(sessions, record.rolloutRelPath)
              : join(dayDir, rolloutName)
            const markerPath = join(dirname(targetRollout), `.teams-import-${record.receipt.native.sessionId}.json`)
            const provenance = codexImportProvenance(record)
            await saveImportRecord(markerPath, {
              contractVersion: 1,
              key: job.key,
              digest: record.digest,
              sessionId: record.receipt.native.sessionId,
              requestId: record.receipt.requestId,
              origin: { source: record.receipt.source, snapshot: record.receipt.snapshot, recipient: provenance.recipient },
            })
            const exists = await stat(targetRollout).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e))
            if (!exists) {
              const tempRollout = join(dirname(targetRollout), `.import-${randomUUID()}.jsonl`)
              try {
                await copyFile(staged, tempRollout, constants.COPYFILE_EXCL)
                const fh = await open(tempRollout, 'r+')
                try { await fh.sync() } finally { await fh.close() }
                await protectPrivatePath(tempRollout)
                await rename(tempRollout, targetRollout)
              } finally {
                await rm(tempRollout, { force: true })
              }
            }
            if (await hashFile(targetRollout) !== record.preparedSha256) throw new Error('Codex imported rollout differs from prepared snapshot')
            record.rolloutRelPath = relative(sessions, targetRollout)
            const evidence = await verifyCodexImportedThread(i, record.receipt, targetRollout, record.preparedSha256, controller.signal)
            controller.signal.throwIfAborted()
            record.receipt.loadedEvidence = evidence
            record.receipt.stage = 'loaded'
          } catch (error) {
            controller.abort()
            record.receipt.stage = 'failed'
            record.receipt.diagnostic = error instanceof Error ? error.message : 'Codex 会话导入校验失败'
          } finally {
            record.receipt.updatedAt = new Date().toISOString()
            try { await saveImportRecord(path, record) }
            finally { try { await release() } finally { this.running.delete(job.key) } }
          }
        })()
        this.running.set(job.key, { task: loading.catch(error => { this.failures.set(job.key, error) }), controller })
        background = true
        return record.receipt
      } finally {
        if (!background) await release()
      }
    })()

    this.pending.set(job.key, task)
    try { return await task } finally { if (this.pending.get(job.key) === task) this.pending.delete(job.key) }
  }

  async dispose() {
    this.stopped = true
    for (const item of this.running.values()) item.controller.abort()
    await Promise.allSettled([...this.running.values()].map(item => item.task))
  }
}
