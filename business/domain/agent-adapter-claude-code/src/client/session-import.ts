// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertOwnedPathPermissions, ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { checkedSessionImportCommand, type SessionImportCommand, type SessionImportEvidence, type SessionImportPlan, type SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { checkedSessionImportProvenance, type SessionImportInheritedBaseline, type SessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { SESSION_SNAPSHOT_MAX_BYTES } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { importDigest as sha, readImportRecord, saveImportRecord } from './import-record.js'
import { isVerifiedClaudeCodeVersion } from '../shared/verified-version.js'
import { claudeCodeAdapterId } from '../contract.js'
import { terminateClaudeProcess } from './launch.js'
import { encodeClaudeProjectCwd } from './native-sessions.js'
import { mergeClaudeEnvironment, type ClaudeCodeRuntimeInspection } from './runtime.js'
import { writeClaudeImportProvenance } from './session-capture.js'
import { extractClaudeUsageTokens, isClaudeUserPromptEntry } from './session-snapshot.js'
import { readClaudeSettingsDefaults, startLocalTerminal, type StartTerminalFn } from './work-launch.js'

const RESUME_PROBE_TIMEOUT_MS = 30_000
const STREAM_BUFFER_BYTES = 256 * 1024
const STRIPPED_ASSISTANT_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking'])

export interface ClaudeNativeImportJob {
  key: string
  authority: SessionImportReceipt['authority']
  command: Exclude<SessionImportCommand, { action: 'session.import.capabilities' }>
}

interface SavedClaudeImport {
  digest: string
  binding: string
  proof: string
  preparedSha256: string
  keptMessageCount: number
  plan: SessionImportPlan
  workingDirs: string[]
  inherited: SessionImportInheritedBaseline
  targetJsonlRelPath?: string
  receipt: SessionImportReceipt
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

async function ownedDirectory(path: string, privateOnly = false): Promise<string> {
  if (!isAbsolute(path)) throw new Error('unsafe-path: directory must be absolute')
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('unsafe-path: directory must be a regular directory')
  }
  const canonical = await realpath(path)
  await assertOwnedPathPermissions(canonical, privateOnly)
  return canonical
}

async function ensureOwnedDirectory(dirPath: string, recursive = false): Promise<string> {
  if (!isAbsolute(dirPath)) throw new Error('unsafe-path: directory must be absolute')
  let exists = false
  try {
    const info = await lstat(dirPath)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('unsafe-path: directory must be a regular directory')
    }
    exists = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!exists) {
    try {
      await mkdir(dirPath, { recursive, mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  return await ownedDirectory(dirPath)
}

async function openRegularFileNoFollow(filePath: string, errorMessage: string): Promise<{ handle: FileHandle; info: Stats }> {
  const preLink = await lstat(filePath)
  if (preLink.isSymbolicLink()) {
    throw Object.assign(new Error(errorMessage), { code: 'ELOOP' })
  }
  let handle: FileHandle
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw Object.assign(new Error(errorMessage), { code: 'ELOOP' })
    }
    throw error
  }
  try {
    const info = await handle.stat()
    const postLink = await lstat(filePath)
    if (postLink.isSymbolicLink() || !info.isFile() || postLink.dev !== info.dev || postLink.ino !== info.ino) {
      throw Object.assign(new Error(errorMessage), { code: 'ELOOP' })
    }
    return { handle, info }
  } catch (error) {
    await handle.close()
    throw error
  }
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
  return await ownedDirectory(target)
}

async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
  let written = 0
  while (written < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written)
    if (bytesWritten <= 0) throw new Error('Short write while writing Claude session file')
    written += bytesWritten
  }
}

async function hashFile(filePath: string): Promise<string> {
  if (!isAbsolute(filePath)) throw new Error('unsafe-path: file path must be absolute')
  const { handle, info } = await openRegularFileNoFollow(filePath, 'unsafe-path: Claude session file must not be a symlink')
  try {
    if (!info.isFile() || info.size < 1 || info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('unsafe-path: Claude session file must be a valid non-empty regular file')
    }
    const digest = createHash('sha256')
    const buffer = Buffer.alloc(STREAM_BUFFER_BYTES)
    for (let offset = 0; offset < info.size;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!bytesRead) throw new Error('snapshot-integrity: Claude session file truncated while hashing')
      digest.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    const after = await handle.stat()
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      throw new Error('snapshot-integrity: Claude session file changed while hashing')
    }
    return digest.digest('hex')
  } finally {
    await handle.close()
  }
}

async function streamCopyVerifiedFile(
  sourcePath: string,
  targetTempPath: string,
  expectedSha256: string,
): Promise<void> {
  if (!isAbsolute(sourcePath)) throw new Error('unsafe-path: staged snapshot path must be absolute')
  const { handle: srcHandle, info } = await openRegularFileNoFollow(sourcePath, 'unsafe-path: staged Claude snapshot must not be a symlink')
  try {
    if (!info.isFile() || info.size < 1 || info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('unsafe-path: staged Claude snapshot must be a valid non-empty regular file')
    }
    const dstHandle = await open(targetTempPath, 'wx', 0o600)
    try {
      const digest = createHash('sha256')
      const buffer = Buffer.alloc(STREAM_BUFFER_BYTES)
      for (let offset = 0; offset < info.size;) {
        const { bytesRead } = await srcHandle.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
        if (!bytesRead) throw new Error('Prepared Claude Code snapshot truncated while copying')
        const part = buffer.subarray(0, bytesRead)
        digest.update(part)
        await writeAll(dstHandle, part)
        offset += bytesRead
      }
      const after = await srcHandle.stat()
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
        throw new Error('Prepared Claude Code snapshot changed while copying')
      }
      if (digest.digest('hex') !== expectedSha256) {
        throw new Error('Prepared Claude Code snapshot changed')
      }
      await dstHandle.sync()
    } finally {
      await dstHandle.close()
    }
    await protectPrivatePath(targetTempPath)
  } finally {
    await srcHandle.close()
  }
}

interface ClaudeChainNode {
  lineNumber: number
  uuid?: string
  parentUuid: string | null
  type: string
  isSidechain: boolean
  isMeta: boolean
  isCompactBoundary: boolean
  eligible: boolean
  isUserPrompt: boolean
  assistantMessageId?: string
  usage?: { inputTokens: number; outputTokens: number; cacheHitTokens: number }
  toolUseIds: string[]
  toolResultIds: string[]
}

async function streamJsonlFromHandle(
  handle: FileHandle,
  size: number,
  onRecord: (record: Record<string, unknown>, lineNumber: number) => void | Promise<void>,
): Promise<{ sha256: string; bytes: number; lineCount: number }> {
  const digest = createHash('sha256')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const buffer = Buffer.alloc(STREAM_BUFFER_BYTES)
  let remainder = ''
  let lineCount = 0

  const consumeLine = async (rawLine: string) => {
    const line = rawLine.trim()
    if (!line) return
    lineCount += 1
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      throw new Error(`unsupported-format: invalid JSONL at line ${lineCount}`)
    }
    if (!isObject(parsed)) {
      throw new Error(`unsupported-format: invalid Claude session entry at line ${lineCount}`)
    }
    await onRecord(parsed, lineCount)
  }

  for (let offset = 0; offset < size;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
    if (!bytesRead) throw new Error('unsupported-format: truncated Claude session snapshot')
    const part = buffer.subarray(0, bytesRead)
    digest.update(part)
    remainder += decoder.decode(part, { stream: true })
    let pos = 0
    let nl: number
    while ((nl = remainder.indexOf('\n', pos)) >= 0) {
      await consumeLine(remainder.slice(pos, nl))
      pos = nl + 1
    }
    if (pos > 0) remainder = remainder.slice(pos)
    offset += bytesRead
  }
  remainder += decoder.decode()
  if (remainder.trim()) await consumeLine(remainder)
  if (lineCount < 1) throw new Error('unsupported-format: empty Claude session snapshot')
  return { sha256: digest.digest('hex'), bytes: size, lineCount }
}

function extractNodeToolIds(entry: Record<string, unknown>): { toolUseIds: string[]; toolResultIds: string[]; hasKeptAssistantContent: boolean } {
  const toolUseIds: string[] = []
  const toolResultIds: string[] = []
  const msg = isObject(entry.message) ? entry.message : undefined
  const content = msg ? msg.content : entry.content
  let hasKeptAssistantContent = true

  if (entry.type === 'assistant' && Array.isArray(content)) {
    let keptCount = 0
    for (const block of content) {
      if (isObject(block) && typeof block.type === 'string' && STRIPPED_ASSISTANT_BLOCK_TYPES.has(block.type)) {
        continue
      }
      keptCount += 1
      if (isObject(block) && block.type === 'tool_use') {
        const id = typeof block.id === 'string' ? block.id : ''
        if (!id) throw new Error('unsupported-format: Claude assistant tool_use block missing id')
        toolUseIds.push(id)
      }
    }
    hasKeptAssistantContent = keptCount > 0
  } else if (entry.type === 'user' && Array.isArray(content)) {
    for (const block of content) {
      if (isObject(block) && block.type === 'tool_result') {
        const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
        if (!id) throw new Error('unsupported-format: Claude user tool_result block missing tool_use_id')
        toolResultIds.push(id)
      }
    }
  }
  return { toolUseIds, toolResultIds, hasKeptAssistantContent }
}

function verifyToolUseResultPairing(chain: ClaudeChainNode[]): void {
  const pendingToolUses = new Set<string>()
  const allToolUses = new Set<string>()
  let inAssistantGroup = false

  for (const node of chain) {
    if (node.type === 'assistant') {
      if (!inAssistantGroup) {
        if (pendingToolUses.size > 0) {
          throw new Error('unsupported-format: unresolved tool_use without matching tool_result before next assistant turn')
        }
        inAssistantGroup = true
      }
      for (const id of node.toolUseIds) {
        if (allToolUses.has(id)) {
          throw new Error('unsupported-format: duplicate tool_use id in active Claude branch')
        }
        allToolUses.add(id)
        pendingToolUses.add(id)
      }
    } else if (node.type === 'user') {
      inAssistantGroup = false
      for (const id of node.toolResultIds) {
        if (!pendingToolUses.has(id)) {
          throw new Error('unsupported-format: orphaned tool_result without matching preceding tool_use')
        }
        pendingToolUses.delete(id)
      }
      if (node.toolResultIds.length === 0 && pendingToolUses.size > 0) {
        throw new Error('unsupported-format: unresolved tool_use before next user prompt')
      }
    }
  }

  if (pendingToolUses.size > 0) {
    throw new Error('unsupported-format: trailing unresolved tool_use without matching tool_result')
  }
}

async function stageClaudeSessionSnapshot(
  plan: SessionImportPlan,
  newSessionId: string,
  tempPath: string,
): Promise<{
  cwd: string
  workingDirs: string[]
  keptMessageCount: number
  stagedSha256: string
  inherited: SessionImportInheritedBaseline
}> {
  if (plan.snapshot.metadata.format !== 'claude-session-jsonl' || plan.snapshot.metadata.schemaVersion !== 1) {
    throw new Error('unsupported-format: Claude Code importer only supports claude-session-jsonl v1')
  }
  if (!isAbsolute(plan.snapshot.path)) {
    throw new Error('unsafe-path: materialized Claude snapshot path must be absolute')
  }
  const targetCwd = await mappedDirectory(plan.source.cwd, plan.mapping)

  const { handle: sourceHandle, info } = await openRegularFileNoFollow(
    plan.snapshot.path,
    'unsafe-path: materialized Claude snapshot must not be a symlink',
  )
  try {
    if (!info.isFile() || info.size < 1 || info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('unsupported-format: materialized Claude snapshot must be a valid non-empty regular file')
    }
    if (info.size !== plan.snapshot.metadata.bytes) {
      throw new Error('snapshot-integrity: materialized Claude session digest or size differs')
    }

    const nodes: ClaudeChainNode[] = []
    const nodeByUuid = new Map<string, ClaudeChainNode>()
    const pass1 = await streamJsonlFromHandle(sourceHandle, info.size, (entry, lineNumber) => {
      const uuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : undefined
      const parentUuid = typeof entry.parentUuid === 'string' && entry.parentUuid ? entry.parentUuid : null
      const type = typeof entry.type === 'string' ? entry.type : ''
      const subtype = typeof entry.subtype === 'string' ? entry.subtype : undefined
      const isSidechain = entry.isSidechain === true
      const isMeta = entry.isMeta === true
      const isCompactBoundary = (type === 'system' && subtype === 'compact_boundary') || type === 'compact_boundary'

      const isChat = (type === 'user' || type === 'assistant') && !isSidechain && !isMeta
      const { toolUseIds, toolResultIds, hasKeptAssistantContent } = isChat
        ? extractNodeToolIds(entry)
        : { toolUseIds: [], toolResultIds: [], hasKeptAssistantContent: false }
      const eligible = isChat && (type === 'user' || hasKeptAssistantContent)
      const isUserPrompt = isChat && type === 'user' && isClaudeUserPromptEntry(entry)

      let assistantMessageId: string | undefined
      let usage: { inputTokens: number; outputTokens: number; cacheHitTokens: number } | undefined
      if (type === 'assistant' && !isSidechain && !isMeta) {
        const msg = isObject(entry.message) ? entry.message : undefined
        if (msg) {
          if (typeof msg.id === 'string' && msg.id) assistantMessageId = msg.id
          if (msg.usage !== undefined) usage = extractClaudeUsageTokens(msg.usage)
        }
      }

      const node: ClaudeChainNode = {
        lineNumber,
        ...(uuid ? { uuid } : {}),
        parentUuid,
        type,
        isSidechain,
        isMeta,
        isCompactBoundary,
        eligible,
        isUserPrompt,
        ...(assistantMessageId ? { assistantMessageId } : {}),
        ...(usage ? { usage } : {}),
        toolUseIds,
        toolResultIds,
      }
      nodes.push(node)
      if (uuid && !nodeByUuid.has(uuid)) {
        nodeByUuid.set(uuid, node)
      }
    })

    if (pass1.bytes !== plan.snapshot.metadata.bytes || pass1.sha256 !== plan.snapshot.metadata.sha256) {
      throw new Error('snapshot-integrity: materialized Claude session digest or size differs')
    }

    const hasTreeLinks = nodes.some(node => !node.isSidechain && node.parentUuid !== null)
    let activeAncestorChain: ClaudeChainNode[] | undefined

    if (hasTreeLinks) {
      const traceMainChain = (leaf: ClaudeChainNode): ClaudeChainNode[] | undefined => {
        const visited = new Set<ClaudeChainNode>()
        const chain: ClaudeChainNode[] = []
        let cursor: ClaudeChainNode | undefined = leaf
        while (cursor) {
          if (visited.has(cursor) || cursor.isSidechain) return undefined
          visited.add(cursor)
          if (cursor.isCompactBoundary) {
            return chain.reverse()
          }
          chain.push(cursor)
          if (cursor.parentUuid === null) {
            return chain.reverse()
          }
          const parent = nodeByUuid.get(cursor.parentUuid)
          if (!parent) return undefined
          cursor = parent
        }
        return undefined
      }

      for (let i = nodes.length - 1; i >= 0; i--) {
        const candidate = nodes[i]!
        if (!candidate.eligible) continue
        const traced = traceMainChain(candidate)
        if (traced) {
          activeAncestorChain = traced
          break
        }
      }
      if (!activeAncestorChain) {
        throw new Error('unsupported-format: Claude session snapshot has no valid main-branch chain')
      }
    } else {
      activeAncestorChain = nodes.filter(node => !node.isSidechain)
    }

    const keptNodes = activeAncestorChain.filter(node => node.eligible)
    if (keptNodes.length === 0) {
      throw new Error('unsupported-format: Claude session snapshot contains no user or assistant messages')
    }
    for (let i = 1; i < keptNodes.length; i++) {
      if (keptNodes[i]!.lineNumber <= keptNodes[i - 1]!.lineNumber) {
        throw new Error('unsupported-format: Claude session JSONL parent appears after child')
      }
    }
    verifyToolUseResultPairing(keptNodes)

    const usageByMessageId = new Map<string, { inputTokens: number; outputTokens: number; cacheHitTokens: number }>()
    let inputTokens = 0
    let outputTokens = 0
    let cacheHitTokens = 0
    let sawUsage = false
    const assistantMessageIds = new Set<string>()
    let userTurnCount = 0

    for (const node of activeAncestorChain) {
      if (node.type === 'assistant') {
        if (node.assistantMessageId) assistantMessageIds.add(node.assistantMessageId)
        if (node.usage) {
          sawUsage = true
          if (node.assistantMessageId) {
            const prev = usageByMessageId.get(node.assistantMessageId)
            if (!prev) {
              usageByMessageId.set(node.assistantMessageId, { ...node.usage })
            } else {
              prev.inputTokens = Math.max(prev.inputTokens, node.usage.inputTokens)
              prev.outputTokens = Math.max(prev.outputTokens, node.usage.outputTokens)
              prev.cacheHitTokens = Math.max(prev.cacheHitTokens, node.usage.cacheHitTokens)
            }
          } else {
            inputTokens += node.usage.inputTokens
            outputTokens += node.usage.outputTokens
            cacheHitTokens += node.usage.cacheHitTokens
          }
        }
      } else if (node.eligible && node.isUserPrompt) {
        userTurnCount += 1
      }
    }
    for (const finalUsage of usageByMessageId.values()) {
      inputTokens += finalUsage.inputTokens
      outputTokens += finalUsage.outputTokens
      cacheHitTokens += finalUsage.cacheHitTokens
    }

    const keptLineNumbers = new Set(keptNodes.map(node => node.lineNumber))
    const usedUuids = new Set<string>()
    let previousKeptUuid: string | null = null
    let writtenCount = 0
    const stagedHash = createHash('sha256')

    const writeHandle = await open(tempPath, 'wx', 0o600)
    try {
      const pass2 = await streamJsonlFromHandle(sourceHandle, info.size, async (entry, lineNumber) => {
        if (!keptLineNumbers.has(lineNumber)) return
        const cloned: Record<string, unknown> = structuredClone(entry)
        if (cloned.type === 'assistant') {
          const msg = isObject(cloned.message) ? cloned.message : undefined
          if (msg && Array.isArray(msg.content)) {
            msg.content = msg.content.filter(block =>
              !isObject(block) || typeof block.type !== 'string' || !STRIPPED_ASSISTANT_BLOCK_TYPES.has(block.type),
            )
          }
        }

        const origUuid = typeof cloned.uuid === 'string' && cloned.uuid ? cloned.uuid : undefined
        let recordUuid = origUuid && !usedUuids.has(origUuid) ? origUuid : randomUUID()
        while (usedUuids.has(recordUuid)) recordUuid = randomUUID()
        usedUuids.add(recordUuid)

        cloned.uuid = recordUuid
        cloned.parentUuid = previousKeptUuid
        delete cloned.logicalParentUuid
        cloned.sessionId = newSessionId
        cloned.cwd = targetCwd

        previousKeptUuid = recordUuid
        writtenCount += 1

        const lineBytes = Buffer.from(JSON.stringify(cloned) + '\n', 'utf8')
        stagedHash.update(lineBytes)
        await writeAll(writeHandle, lineBytes)
      })
      const after = await sourceHandle.stat()
      if (
        pass2.sha256 !== plan.snapshot.metadata.sha256
        || after.size !== info.size
        || after.mtimeMs !== info.mtimeMs
        || after.ctimeMs !== info.ctimeMs
      ) {
        throw new Error('snapshot-integrity: materialized Claude session changed during staging')
      }
      if (writtenCount !== keptNodes.length) {
        throw new Error('snapshot-integrity: staged Claude message count mismatch')
      }
      await writeHandle.sync()
    } finally {
      await writeHandle.close()
    }
    await protectPrivatePath(tempPath)

    const effectiveTurns = plan.snapshot.metadata.turnCounter
    const turnCount = Math.min(userTurnCount > 0 ? userTurnCount : assistantMessageIds.size, effectiveTurns)
    return {
      cwd: targetCwd,
      workingDirs: [targetCwd],
      keptMessageCount: writtenCount,
      stagedSha256: stagedHash.digest('hex'),
      inherited: {
        turnCounter: effectiveTurns,
        usage: {
          totalTokens: inputTokens + outputTokens,
          inputTokens,
          outputTokens,
          cacheHitTokens: sawUsage ? cacheHitTokens : null,
        },
        trajectory: {
          turnCount,
          maxTurnNumber: turnCount,
          maxStartedSequence: null,
          eventsCopied: false,
        },
      },
    }
  } finally {
    await sourceHandle.close()
  }
}

function claudeImportProvenance(saved: SavedClaudeImport): SessionImportProvenance {
  return checkedSessionImportProvenance({
    contractVersion: 1,
    kind: 'claude-code-session-import',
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

async function verifyClaudeImportedSession(
  runtime: ClaudeCodeRuntimeInspection,
  receipt: SessionImportReceipt,
  targetJsonl: string,
  keptMessageCount: number,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<SessionImportEvidence> {
  const cliArgs = [
    ...runtime.launch.args,
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--resume', receipt.native.sessionId,
  ]
  const childEnv = mergeClaudeEnvironment(environment, {
    ...(runtime.launch.env ?? {}),
    CLAUDE_CONFIG_DIR: runtime.configRoot,
  })
  const detached = process.platform !== 'win32'

  await new Promise<void>((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(new Error('Claude Code resume probe aborted'))
      return
    }
    const child = spawn(runtime.launch.command, cliArgs, {
      cwd: receipt.native.cwd,
      env: childEnv,
      detached,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let settled = false
    let timedOut = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (error) rejectPromise(error)
      else resolvePromise()
    }

    const terminate = () => {
      void terminateClaudeProcess(child, environment, detached).catch(error => {
        finish(new Error(`Claude Code resume probe cleanup failed: ${error instanceof Error ? error.message : String(error)}`))
      })
    }

    const onAbort = () => terminate()
    signal.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, RESUME_PROBE_TIMEOUT_MS)

    child.stdin.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED') {
        finish(new Error(`Claude Code resume probe stdin error: ${error.message}`))
      }
    })
    child.stdin.end()

    child.stdout.resume()
    child.stderr.resume()

    child.once('error', error => {
      finish(new Error(`Claude Code resume probe failed to spawn: ${error.message}`))
    })
    child.once('close', (code, exitSignal) => {
      if (timedOut) {
        finish(new Error('Claude Code resume probe timed out'))
      } else if (signal.aborted) {
        finish(new Error('Claude Code resume probe aborted'))
      } else if (code !== 0) {
        finish(new Error(`Claude Code resume probe rejected imported session (exitCode=${code ?? 'null'}, signal=${exitSignal ?? 'none'})`))
      } else {
        finish()
      }
    })
  })

  signal.throwIfAborted()
  const historySha256 = await hashFile(targetJsonl)
  return {
    kind: 'claude-code-resume-probe',
    nativeVersion: runtime.version,
    sourceHistorySha256: receipt.snapshot.sha256,
    liveMessages: keptMessageCount,
    compressedBlocks: 0,
    compressedMessages: 0,
    historySha256,
    cwd: receipt.native.cwd,
    role: receipt.configuration.role,
    model: receipt.configuration.model,
    baseline: 'receiver-captured',
    nativePeakRssBytes: process.memoryUsage().rss,
    verifiedAt: new Date().toISOString(),
  }
}

export class ClaudeSessionImports {
  private readonly running = new Map<string, { task: Promise<void>; controller: AbortController }>()
  private readonly pending = new Map<string, Promise<unknown>>()
  private readonly failures = new Map<string, unknown>()
  private stopped = false

  constructor(
    private readonly dataDir: string,
    private readonly terminalDataDir: string,
    private readonly startTerminal: StartTerminalFn = startLocalTerminal,
  ) {}

  private binding(runtime: ClaudeCodeRuntimeInspection): string {
    return sha([claudeCodeAdapterId, runtime.entry, runtime.target, runtime.launchBinding, runtime.version, runtime.configRoot])
  }

  private async verifyConfiguration(runtime: ClaudeCodeRuntimeInspection, plan: SessionImportPlan): Promise<string> {
    if (!runtime.configRoot || !isVerifiedClaudeCodeVersion(runtime.version)) {
      throw new Error('unsupported-capability: this Claude Code CLI installation has no verified import runtime')
    }
    const defaults = await readClaudeSettingsDefaults(runtime.configRoot)
    return sha([defaults.configRevision, plan.configuration.role, plan.configuration.model])
  }

  async capabilities(runtime: ClaudeCodeRuntimeInspection) {
    const supported = Boolean(runtime.configRoot) && isVerifiedClaudeCodeVersion(runtime.version)
    return {
      contractVersion: 1,
      supported,
      format: 'claude-session-jsonl',
      schemaVersions: [1],
      maxBytes: 536870912,
      maxConcurrentJobs: 2,
      history: 'current-saved-branch',
      verification: 'claude-code-resume-probe',
    }
  }

  async call(
    runtime: ClaudeCodeRuntimeInspection,
    job: ClaudeNativeImportJob,
    options: {
      environment: NodeJS.ProcessEnv
      runtimeEnv?: Record<string, string>
      unsetEnvironment?: string[]
    },
  ): Promise<SessionImportReceipt | undefined> {
    if (this.stopped) throw new Error('Claude Code native import adapter is stopping')
    if (
      !job
      || !/^[a-f0-9]{64}$/.test(job.key)
      || !job.authority
      || Object.keys(job.authority).sort().join(',') !== 'deviceId,serviceBinding,subject'
    ) {
      throw new Error('Invalid Claude Code native import job')
    }
    const command = checkedSessionImportCommand(job.command)
    if (
      command.action === 'session.import.capabilities'
      || command.expectedAuthority.subject !== job.authority.subject
      || command.expectedAuthority.serviceBinding !== job.authority.serviceBinding
    ) {
      throw new Error('Claude Code native import authority changed')
    }
    if (this.failures.has(job.key)) throw new Error('Claude Code native import receipt persistence failed')

    const directory = join(this.dataDir, 'claude-code-native-imports')
    await ensurePrivateDirectory(directory)
    await ownedDirectory(directory, true)
    const path = join(directory, `${job.key}.json`)
    const staged = join(directory, `${job.key}.snapshot`)

    const read = async () => {
      const saved = await readImportRecord<SavedClaudeImport>(path)
      if (
        saved
        && (saved.binding !== this.binding(runtime)
          || saved.receipt.requestId !== command.requestId
          || JSON.stringify(saved.receipt.authority) !== JSON.stringify(job.authority))
      ) {
        throw new Error('Claude Code native import receipt owner or installation changed')
      }
      return saved
    }

    if (command.action === 'session.import.get') return (await read())?.receipt
    if (
      !this.pending.has(job.key)
      && !this.running.has(job.key)
      && new Set([...this.pending.keys(), ...this.running.keys()]).size >= 2
    ) {
      throw new Error('capacity-exceeded: Claude Code native import job limit')
    }

    const previous = this.pending.get(job.key)
    const task = (async () => {
      if (previous) await Promise.allSettled([previous])
      if (this.stopped) throw new Error('Claude Code native import adapter is stopping')
      if (this.failures.has(job.key)) throw new Error('Claude Code native import receipt persistence failed')

      const running = this.running.get(job.key)
      if (running) {
        const saved = await read()
        if (command.action === 'session.import.prepare' && saved?.digest !== sha(command)) {
          throw new Error('idempotency-conflict: import request input changed')
        }
        const advances = (command.action === 'session.import.load' && saved?.receipt.stage === 'prepared')
          || (command.action === 'session.import.open' && saved?.receipt.stage === 'loaded')
        if (!advances) return saved?.receipt
        await running.task
        if (this.stopped) throw new Error('Claude Code native import adapter is stopping')
        if (this.failures.has(job.key)) throw new Error('Claude Code native import receipt persistence failed')
      }

      const release = await acquireFileLock(`${path}.lock`)
      let background = false
      try {
        const saved = await read()
        if (this.stopped) throw new Error('Claude Code native import adapter is stopping')
        if (this.failures.has(job.key)) throw new Error('Claude Code native import receipt persistence failed')

        if (command.action === 'session.import.prepare') {
          const digest = sha(command)
          if (saved) {
            if (saved.digest !== digest) throw new Error('idempotency-conflict: import request input changed')
            if (saved.preparedSha256) return saved.receipt
          }
          if (command.owner.adapterId !== claudeCodeAdapterId) {
            throw new Error('Claude Code native import owner mismatch')
          }
          let newSessionId = saved?.receipt.native.sessionId ?? randomUUID()
          while (newSessionId.toLowerCase() === command.plan.snapshot.metadata.sessionId.toLowerCase()) {
            newSessionId = randomUUID()
          }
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
            native: { sessionId: newSessionId, cwd },
            stage: 'preparing',
            updatedAt: new Date().toISOString(),
          }
          const record: SavedClaudeImport = {
            digest,
            binding: this.binding(runtime),
            proof: '',
            preparedSha256: '',
            keptMessageCount: 0,
            plan: command.plan,
            workingDirs: [],
            inherited: {
              turnCounter: 0,
              usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null },
              trajectory: { turnCount: 0, maxTurnNumber: 0, maxStartedSequence: null, eventsCopied: false },
            },
            receipt,
          }
          await saveImportRecord(path, record)

          const controller = new AbortController()
          const temp = `${staged}.${randomUUID()}`
          const preparing = (async () => {
            try {
              record.proof = await this.verifyConfiguration(runtime, command.plan)
              if (controller.signal.aborted) throw new Error('Claude Code import preparation stopped')
              const prepared = await stageClaudeSessionSnapshot(command.plan, newSessionId, temp)
              record.preparedSha256 = prepared.stagedSha256
              await rename(temp, staged)
              record.workingDirs = prepared.workingDirs
              record.keptMessageCount = prepared.keptMessageCount
              record.inherited = prepared.inherited
              if (prepared.cwd !== cwd) throw new Error('Claude Code import workspace changed')
              record.receipt.stage = 'prepared'
            } catch (error) {
              controller.abort()
              record.preparedSha256 = ''
              record.workingDirs = []
              record.receipt.stage = 'failed'
              record.receipt.diagnostic = error instanceof Error ? error.message : 'Claude Code 快照完整性或目录映射校验失败'
            } finally {
              record.receipt.updatedAt = new Date().toISOString()
              try {
                await rm(temp, { force: true })
                await saveImportRecord(path, record)
              } finally {
                try {
                  await release()
                } finally {
                  this.running.delete(job.key)
                }
              }
            }
          })()
          this.running.set(job.key, {
            task: preparing.catch(error => { this.failures.set(job.key, error) }),
            controller,
          })
          background = true
          return receipt
        }

        if (!saved) throw new Error('Claude Code import request does not exist; prepare the exact snapshot first')
        if (!saved.preparedSha256 || !saved.proof) throw new Error('Claude Code import preparation has not completed')
        if (command.action === 'session.import.load' && ['loaded', 'opened', 'open-unknown'].includes(saved.receipt.stage)) {
          return saved.receipt
        }

        if (command.action === 'session.import.open') {
          if (saved.receipt.stage === 'opened') return saved.receipt
          if (saved.receipt.stage !== 'loaded' || !saved.receipt.loadedEvidence) {
            throw new Error('Claude Code native import has not verified loaded history')
          }
          saved.receipt.stage = 'open-unknown'
          saved.receipt.updatedAt = new Date().toISOString()
          await saveImportRecord(path, saved)
          try {
            if (await this.verifyConfiguration(runtime, saved.plan) !== saved.proof) {
              throw new Error('Recipient Claude Code configuration changed')
            }
            for (const dir of new Set([saved.receipt.native.cwd, ...saved.workingDirs])) {
              await ownedDirectory(dir)
            }
            const model = saved.receipt.configuration.model
            const args = [
              ...runtime.launch.args,
              '--resume', saved.receipt.native.sessionId,
              ...(model && model !== 'default' ? ['--model', model] : []),
            ]
            const terminalResult = await this.startTerminal(
              {
                kind: 'cli',
                command: runtime.launch.command,
                args,
                environment: {
                  ...(options.runtimeEnv ?? {}),
                  CLAUDE_CONFIG_DIR: runtime.configRoot,
                  ...(runtime.launch.env ?? {}),
                },
                ...(options.unsetEnvironment?.length ? { unsetEnvironment: options.unsetEnvironment } : {}),
              },
              {
                dataDir: this.terminalDataDir,
                cwd: saved.receipt.native.cwd,
                toolName: 'Claude Code',
              },
            )
            if ('instructions' in terminalResult && terminalResult.instructions) {
              saved.receipt.stage = 'loaded'
              saved.receipt.terminal = {
                status: 'manual-required',
                message: terminalResult.message,
                instructions: terminalResult.instructions,
              }
              saved.receipt.diagnostic = undefined
            } else {
              saved.receipt.stage = 'opened'
              saved.receipt.terminal = { status: 'resumed' }
              saved.receipt.diagnostic = undefined
            }
          } catch (error) {
            saved.receipt.stage = 'loaded'
            saved.receipt.diagnostic = error instanceof Error ? error.message : '无法在终端打开已导入的 Claude Code 会话'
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
          let targetJsonl: string | undefined
          let provenancePath: string | undefined
          let createdTargetFile = false
          let wroteProvenance = false
          try {
            if (await this.verifyConfiguration(runtime, record.plan) !== record.proof) {
              throw new Error('Recipient Claude Code configuration changed')
            }
            controller.signal.throwIfAborted()
            for (const dir of new Set([record.receipt.native.cwd, ...record.workingDirs])) {
              await ownedDirectory(dir)
            }
            if (await hashFile(staged) !== record.preparedSha256) {
              throw new Error('Prepared Claude Code snapshot changed')
            }

            const canonicalConfigRoot = await ensureOwnedDirectory(runtime.configRoot, true)
            const projectsRoot = await ensureOwnedDirectory(join(canonicalConfigRoot, 'projects'), false)
            const targetSlug = encodeClaudeProjectCwd(record.receipt.native.cwd)
            const targetProjectDir = await ensureOwnedDirectory(join(projectsRoot, targetSlug), false)

            const newSessionId = record.receipt.native.sessionId
            targetJsonl = join(targetProjectDir, `${newSessionId}.jsonl`)
            provenancePath = join(targetProjectDir, `.teams-import-${newSessionId}.json`)

            let targetExisted = false
            try {
              const targetInfo = await lstat(targetJsonl)
              if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
                throw new Error('unsafe-path: target Claude session file must be a regular file')
              }
              targetExisted = true
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            }
            if (targetExisted && await hashFile(targetJsonl) !== record.preparedSha256) {
              throw new Error('Claude Code imported transcript differs from prepared snapshot')
            }

            const provenance = claudeImportProvenance(record)
            await writeClaudeImportProvenance(provenancePath, provenance, {
              importedBytes: null,
              importedMtimeMs: null,
              importedSha256: null,
            })
            wroteProvenance = true

            if (!targetExisted) {
              const tempJsonl = join(targetProjectDir, `.import-${randomUUID()}.jsonl`)
              try {
                await streamCopyVerifiedFile(staged, tempJsonl, record.preparedSha256)
                await rename(tempJsonl, targetJsonl)
                createdTargetFile = true
              } finally {
                await rm(tempJsonl, { force: true })
              }
            }
            if (await hashFile(targetJsonl) !== record.preparedSha256) {
              throw new Error('Claude Code imported transcript differs from prepared snapshot')
            }

            const evidence = await verifyClaudeImportedSession(
              runtime,
              record.receipt,
              targetJsonl,
              record.keptMessageCount,
              options.environment,
              controller.signal,
            )
            controller.signal.throwIfAborted()
            if (evidence.historySha256 !== record.preparedSha256) {
              throw new Error('Claude Code imported transcript changed during resume verification')
            }
            const finalTargetInfo = await lstat(targetJsonl)
            if (finalTargetInfo.isSymbolicLink() || !finalTargetInfo.isFile()) {
              throw new Error('unsafe-path: target Claude session file must be a regular file')
            }
            await writeClaudeImportProvenance(provenancePath, provenance, {
              importedBytes: finalTargetInfo.size,
              importedMtimeMs: Math.trunc(finalTargetInfo.mtimeMs),
              importedSha256: evidence.historySha256,
            })

            record.targetJsonlRelPath = relative(projectsRoot, targetJsonl)
            record.receipt.loadedEvidence = evidence
            record.receipt.stage = 'loaded'
          } catch (error) {
            controller.abort()
            if (createdTargetFile && targetJsonl) {
              await rm(targetJsonl, { force: true })
            }
            if (wroteProvenance && provenancePath) {
              await rm(provenancePath, { force: true })
            }
            record.receipt.stage = 'failed'
            record.receipt.diagnostic = error instanceof Error ? error.message : 'Claude Code 会话导入校验失败'
          } finally {
            record.receipt.updatedAt = new Date().toISOString()
            try {
              await saveImportRecord(path, record)
            } finally {
              try {
                await release()
              } finally {
                this.running.delete(job.key)
              }
            }
          }
        })()
        this.running.set(job.key, {
          task: loading.catch(error => { this.failures.set(job.key, error) }),
          controller,
        })
        background = true
        return record.receipt
      } finally {
        if (!background) await release()
      }
    })()

    this.pending.set(job.key, task)
    try {
      return await task
    } finally {
      if (this.pending.get(job.key) === task) this.pending.delete(job.key)
    }
  }

  async dispose(): Promise<void> {
    this.stopped = true
    for (const item of this.running.values()) item.controller.abort()
    await Promise.allSettled([...this.running.values()].map(item => item.task))
  }
}
