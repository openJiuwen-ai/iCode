// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { EnqueueRequest } from '../contract.js'
import { WORKSPACE_ENTRY_MAX, WORKSPACE_FILE_MAX_BYTES, WORKSPACE_IGNORED_MAX, WORKSPACE_IGNORED_MAX_BYTES, WORKSPACE_IGNORED_PATH_MAX, WORKSPACE_TOTAL_MAX_BYTES } from '../contract.js'
import { sha256Hex } from './hash.js'
import { catFileBatch, commitDetails, headBranch, ignoredPaths, relativeToRoot, remoteUrl, stagedEntries, untrackedFiles, worktreeEntries, type RepositoryIdentity, type StagedEntry } from '@icode-teams/internal-data-tools/git'


export const WORKSPACE_STATE_SCHEMA = 'workspace-state/1.0'
const MAGIC = 'IGWS'
const VERSION = 1
const HEADER_BYTES = 12
const GITLINK_MODE = '160000'
const NULL_OID = /^0+$/

export type OmissionReason = 'size-cap' | 'total-cap' | 'entry-cap' | 'read-error' | 'path-encoding'

export interface WorkspaceContentRef {
  offset: number
  length: number
  sha256: string
}

export interface WorkspaceStateEntry {
  path: string
  status: string
  mode: string
  blobOid?: string
  content: WorkspaceContentRef | null
  raced?: boolean
}

export interface WorkspaceUntrackedEntry {
  path: string
  mode: string
  content: WorkspaceContentRef | null
  raced?: boolean
}

export interface WorkspaceOmission {
  path: string
  reason: OmissionReason
  sizeBytes?: number
}

export interface WorkspaceStateManifest {
  schema: string
  createdAt: string
  session: { sessionId: string; startedAt?: string; cwd: string; relativeCwd?: string }
  capture: { startedAt: string; completedAt: string; durationMs: number; complete: boolean; budgetMs: number }
  repository: {
    root: string
    commonDir: string
    isWorktree: boolean
    identity: string
    head: {
      sha?: string
      treeSha?: string
      branch?: string
      detached: boolean
      commitAt?: string
      author?: { name: string; email: string }
    }
    remote: { kind: string; url?: string }
  }
  staged: { base: 'head'; entries: WorkspaceStateEntry[] }
  worktree: { base: 'index'; entries: WorkspaceStateEntry[] }
  untracked: { entries: WorkspaceUntrackedEntry[] }
  omitted: WorkspaceOmission[]
}

export interface WorkspaceIo {
  stat(path: string): Promise<{ size: number; mtimeMs: number; isSymbolicLink: boolean; mode: number }>
  readFile(path: string): Promise<Buffer>
  readlink(path: string): Promise<Buffer>
}

const defaultIo: WorkspaceIo = {
  stat: async path => {
    const info = await lstat(path)
    return { size: info.size, mtimeMs: info.mtimeMs, isSymbolicLink: info.isSymbolicLink(), mode: info.mode }
  },
  readFile: path => readFile(path),
  readlink: async path => Buffer.from(await readlink(path), 'utf8'),
}

export interface WorkspaceCaptureInput {
  repository: RepositoryIdentity
  sessionId: string
  sessionCwd: string
  sessionStartedAt?: string
  deadline: number
  io?: WorkspaceIo
}

export interface WorkspaceCaptureSummary {
  repositoryIdentity: string
  headSha?: string
  headTreeSha?: string
  branch?: string
  detached: boolean
  remoteKind: string
  staged: number
  worktree: number
  untracked: number
  omitted: number
  raced: number
  complete: boolean
  capturedAt: string
  captureDurationMs: number
  blobSha256: string
  blobSize: number
}

export interface WorkspaceCaptureOutcome {
  unit: EnqueueRequest
  manifest: WorkspaceStateManifest
  summary: WorkspaceCaptureSummary
}

const isWorktreeOf = (repository: RepositoryIdentity): boolean => {
  const normalize = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value).replace(/[\\/]+$/, '')
  return normalize(repository.commonDir) !== normalize(join(repository.root, '.git'))
}

async function readStable(io: WorkspaceIo, path: string): Promise<{ bytes: Buffer; raced: boolean }> {
  const before = await io.stat(path)
  const first = await io.readFile(path)
  const after = await io.stat(path)
  if (before.size === after.size && before.mtimeMs === after.mtimeMs) return { bytes: first, raced: false }
  const retry = await io.readFile(path)
  const final = await io.stat(path)
  return { bytes: retry, raced: final.size !== after.size || final.mtimeMs !== after.mtimeMs }
}

const modeOf = (info: { isSymbolicLink: boolean; mode: number }): string => {
  if (info.isSymbolicLink) return '120000'
  if (process.platform !== 'win32' && (info.mode & 0o111) !== 0) return '100755'
  return '100644'
}

export async function captureWorkspaceState(input: WorkspaceCaptureInput): Promise<WorkspaceCaptureOutcome> {
  const io = input.io ?? defaultIo
  const { repository } = input
  const startedAt = Date.now()
  const budgetMs = Math.max(0, input.deadline - startedAt)

  const head = await commitDetails(repository.root)
  const branch = await headBranch(repository.root)
  const remote = await remoteUrl(repository.root)
  const [staged, worktree, untracked, ignored] = await Promise.all([
    stagedEntries(repository.root),
    worktreeEntries(repository.root),
    untrackedFiles(repository.root),
    ignoredPaths(repository.root, WORKSPACE_IGNORED_MAX, WORKSPACE_IGNORED_MAX_BYTES, WORKSPACE_IGNORED_PATH_MAX),
  ])

  const contents: Buffer[] = []
  const omitted: WorkspaceOmission[] = []
  let contentBytes = 0
  let racedCount = 0
  let capped = false

  const append = (bytes: Buffer): WorkspaceContentRef => {
    const offset = contentBytes
    contents.push(bytes)
    contentBytes += bytes.length
    return { offset, length: bytes.length, sha256: sha256Hex(bytes) }
  }

  const pathRepresentable = (path: string): boolean => !path.includes('\uFFFD')

  const buildEntries = async (
    section: StagedEntry[],
    load: (entry: StagedEntry) => Promise<{ bytes?: Buffer; raced?: boolean; failure?: 'read-error' }>,
  ): Promise<WorkspaceStateEntry[]> => {
    const entries: WorkspaceStateEntry[] = []
    const sorted = [...section].sort((left, right) => left.path.localeCompare(right.path))
    for (const entry of sorted) {
      if (entries.length >= WORKSPACE_ENTRY_MAX) {
        omitted.push({ path: entry.path, reason: 'entry-cap' })
        continue
      }
      if (!pathRepresentable(entry.path)) {
        omitted.push({ path: entry.path, reason: 'path-encoding' })
        continue
      }
      const record: WorkspaceStateEntry = {
        path: entry.path,
        status: entry.status,
        mode: entry.newMode || entry.mode,
        ...(entry.blobOid && !NULL_OID.test(entry.blobOid) ? { blobOid: entry.blobOid } : {}),
        content: null,
      }
      if (entry.status !== 'D' && entry.newMode !== GITLINK_MODE && entry.mode !== GITLINK_MODE) {
        if (capped) {
          omitted.push({ path: entry.path, reason: 'total-cap' })
        } else {
          const loaded = await load(entry)
          if (loaded.failure === 'read-error') {
            omitted.push({ path: entry.path, reason: 'read-error' })
          } else if (loaded.bytes === undefined) {
            omitted.push({ path: entry.path, reason: 'read-error' })
          } else if (loaded.bytes.length > WORKSPACE_FILE_MAX_BYTES) {
            omitted.push({ path: entry.path, reason: 'size-cap', sizeBytes: loaded.bytes.length })
          } else if (contentBytes + loaded.bytes.length > WORKSPACE_TOTAL_MAX_BYTES) {
            capped = true
            omitted.push({ path: entry.path, reason: 'total-cap', sizeBytes: loaded.bytes.length })
          } else {
            record.content = append(loaded.bytes)
            if (loaded.raced) { record.raced = true; racedCount += 1 }
          }
        }
      }
      entries.push(record)
    }
    return entries
  }

  const stagedOids = staged
    .filter(entry => entry.status !== 'D' && entry.newMode !== GITLINK_MODE && entry.mode !== GITLINK_MODE && entry.blobOid && !NULL_OID.test(entry.blobOid))
    .map(entry => entry.blobOid)
  const stagedBlobs = await catFileBatch(repository.root, stagedOids)
  const stagedEntriesBuilt = await buildEntries(staged, async entry => {
    const bytes = stagedBlobs.get(entry.blobOid)
    return bytes === undefined ? { failure: 'read-error' as const } : { bytes }
  })

  const worktreeEntriesBuilt = await buildEntries(worktree, async entry => {
    try {
      return await readStable(io, join(repository.root, entry.path))
    } catch {
      return { failure: 'read-error' as const }
    }
  })

  const untrackedEntries: WorkspaceUntrackedEntry[] = []
  for (const path of [...untracked].sort((left, right) => left.localeCompare(right))) {
    if (untrackedEntries.length >= WORKSPACE_ENTRY_MAX) {
      omitted.push({ path, reason: 'entry-cap' })
      continue
    }
    if (!pathRepresentable(path)) {
      omitted.push({ path, reason: 'path-encoding' })
      continue
    }
    const record: WorkspaceUntrackedEntry = { path, mode: '100644', content: null }
    if (capped) {
      omitted.push({ path, reason: 'total-cap' })
    } else {
      try {
        const before = await io.stat(join(repository.root, path))
        if (before.size > WORKSPACE_FILE_MAX_BYTES) {
          omitted.push({ path, reason: 'size-cap', sizeBytes: before.size })
          untrackedEntries.push(record)
          continue
        }
        const stable = before.isSymbolicLink
          ? { bytes: await io.readlink(join(repository.root, path)), raced: false }
          : await readStable(io, join(repository.root, path))
        if (stable.bytes.length > WORKSPACE_FILE_MAX_BYTES) {
          omitted.push({ path, reason: 'size-cap', sizeBytes: stable.bytes.length })
        } else if (contentBytes + stable.bytes.length > WORKSPACE_TOTAL_MAX_BYTES) {
          capped = true
          omitted.push({ path, reason: 'total-cap', sizeBytes: stable.bytes.length })
        } else {
          record.mode = modeOf(before)
          record.content = append(stable.bytes)
          if (stable.raced) { record.raced = true; racedCount += 1 }
        }
      } catch {
        omitted.push({ path, reason: 'read-error' })
      }
    }
    untrackedEntries.push(record)
  }

  const completedAt = new Date().toISOString()
  const relativeCwd = await relativeToRoot(repository.root, input.sessionCwd)
  const remoteKind = remote.url === undefined
    ? (remote.reason ?? 'no_remote')
    : remote.remote === 'origin' ? 'origin' : 'single'
  const manifest: WorkspaceStateManifest = {
    schema: WORKSPACE_STATE_SCHEMA,
    createdAt: completedAt,
    session: {
      sessionId: input.sessionId,
      ...(input.sessionStartedAt === undefined ? {} : { startedAt: input.sessionStartedAt }),
      cwd: input.sessionCwd,
      ...(relativeCwd === undefined ? {} : { relativeCwd }),
    },
    capture: {
      startedAt: new Date(startedAt).toISOString(),
      completedAt,
      durationMs: Date.now() - startedAt,
      complete: omitted.length === 0,
      budgetMs,
    },
    repository: {
      root: repository.root,
      commonDir: repository.commonDir,
      isWorktree: isWorktreeOf(repository),
      identity: repository.identity,
      head: {
        detached: branch.detached === true,
        ...(head === undefined ? {} : {
          sha: head.sha,
          treeSha: head.treeSha,
          commitAt: head.author.at,
          author: { name: head.author.name, email: head.author.email },
        }),
        ...(branch.branch === undefined ? {} : { branch: branch.branch }),
      },
      remote: { kind: remoteKind, ...(remote.url === undefined ? {} : { url: remote.url }) },
    },
    staged: { base: 'head', entries: stagedEntriesBuilt },
    worktree: { base: 'index', entries: worktreeEntriesBuilt },
    untracked: { entries: untrackedEntries },
    omitted,
  }

  const blob = buildWorkspaceStateBlob(manifest, contents)
  const blobSha256 = sha256Hex(blob)
  const summary: WorkspaceCaptureSummary = {
    repositoryIdentity: repository.identity,
    ...(head === undefined ? {} : { headSha: head.sha, headTreeSha: head.treeSha }),
    ...(branch.branch === undefined ? {} : { branch: branch.branch }),
    detached: branch.detached === true,
    remoteKind,
    staged: stagedEntriesBuilt.length,
    worktree: worktreeEntriesBuilt.length,
    untracked: untrackedEntries.length,
    omitted: omitted.length,
    raced: racedCount,
    complete: manifest.capture.complete,
    capturedAt: completedAt,
    captureDurationMs: manifest.capture.durationMs,
    blobSha256,
    blobSize: blob.length,
  }
  const unit: EnqueueRequest = {
    kind: 'workspace_state',
    idempotencyKey: `workspace-state:${input.sessionId}:${repository.identity}:${blobSha256}`,
    sessionId: input.sessionId,
    createdAt: completedAt,
    payload: JSON.stringify({
      schema: WORKSPACE_STATE_SCHEMA,
      sessionId: input.sessionId,
      repositoryIdentity: repository.identity,
      repositoryRootDigest: sha256Hex(repository.root),
      ...(head === undefined ? {} : { headSha: head.sha, headTreeSha: head.treeSha }),
      ...(branch.branch === undefined ? {} : { branch: branch.branch }),
      detached: branch.detached === true,
      remoteKind,
      counts: { staged: stagedEntriesBuilt.length, worktree: worktreeEntriesBuilt.length, untracked: untrackedEntries.length, omitted: omitted.length },
      complete: manifest.capture.complete,
      ignored: { count: ignored.count, truncated: ignored.truncated, entries: ignored.entries },
      ...(input.sessionStartedAt === undefined ? {} : { sessionStartedAt: input.sessionStartedAt }),
      capturedAt: completedAt,
      captureDurationMs: manifest.capture.durationMs,
      blob: { sha256: blobSha256, size: blob.length },
    }),
    blobs: [{ sha256: blobSha256, bytes: blob }],
  }
  return { unit, manifest, summary }
}

export function buildWorkspaceStateBlob(manifest: WorkspaceStateManifest, contents: Buffer[]): Buffer {
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
  const total = contents.reduce((sum, chunk) => sum + chunk.length, 0)
  const blob = Buffer.alloc(HEADER_BYTES + manifestBytes.length + total)
  blob.write(MAGIC, 0, 'ascii')
  blob.writeUInt16LE(VERSION, 4)
  blob.writeUInt16LE(manifest.capture.complete ? 1 : 0, 6)
  blob.writeUInt32LE(manifestBytes.length, 8)
  manifestBytes.copy(blob, HEADER_BYTES)
  let offset = HEADER_BYTES + manifestBytes.length
  for (const chunk of contents) {
    chunk.copy(blob, offset)
    offset += chunk.length
  }
  return blob
}

export function parseWorkspaceStateBlob(blob: Buffer): { manifest: WorkspaceStateManifest; content: (ref: WorkspaceContentRef) => Buffer } {
  if (blob.length < HEADER_BYTES || blob.toString('ascii', 0, 4) !== MAGIC) throw new Error('workspace-state blob 的 magic 不符')
  const version = blob.readUInt16LE(4)
  if (version !== VERSION) throw new Error(`workspace-state blob 版本不支持：${version}`)
  const manifestLength = blob.readUInt32LE(8)
  if (HEADER_BYTES + manifestLength > blob.length) throw new Error('workspace-state blob 的 manifest 长度越界')
  const manifest = JSON.parse(blob.subarray(HEADER_BYTES, HEADER_BYTES + manifestLength).toString('utf8')) as WorkspaceStateManifest
  if (manifest.schema !== WORKSPACE_STATE_SCHEMA) throw new Error(`workspace-state manifest schema 不符：${String(manifest.schema)}`)
  const contentStart = HEADER_BYTES + manifestLength
  return {
    manifest,
    content: ref => {
      const end = contentStart + ref.offset + ref.length
      if (end > blob.length) throw new Error(`workspace-state 内容引用越界：offset=${ref.offset} length=${ref.length}`)
      return blob.subarray(contentStart + ref.offset, end)
    },
  }
}
