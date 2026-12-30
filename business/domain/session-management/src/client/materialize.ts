// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireProcessLock, tryAcquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { assertOwnedPathPermissions, assertOwnedPathsPermissions, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import {
  SESSION_BLOCK_BYTES,
  SESSION_PAGE_BYTES,
  SESSION_PAGE_CHILDREN,
  SESSION_TREE_DEPTH,
  isPersonalSessionScope,
  isProjectSessionScope,
  isValidSessionSnapshotFormat,
  type MaterializedSessionSnapshot,
  type SessionMaterializeRequest,
  type SessionMaterializeResult,
  type SessionObjectRef,
  type SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'
import { ARCHIVE_SERVER_COMPONENT_ID, SERVER_COMPONENT_ID } from './client-runtime.js'

const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid materialization response')
  return v as Record<string, unknown>
}
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex')
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) =>
  x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
    : x)
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT'

const CHUNK_DOWNLOAD_CONCURRENCY = 3
const MATERIALIZE_BUDGET_MS = 12_000
const DEFAULT_MAX_REQUEST_DIRS = 64
const DEFAULT_MAX_CACHE_BYTES = 1024 * 1024 * 1024
const MAX_STATE_FILE_BYTES = 2 * 1024 * 1024

export interface SessionMaterializerOptions {
  maxRequestDirs?: number
  maxCacheBytes?: number
}

const compareAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function tryAcquireIfUnlocked(lockPath: string): (() => void) | undefined {
  try {
    return tryAcquireProcessLock(lockPath)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('client operation lock failed:')) return undefined
    throw error
  }
}

interface Entry {
  object: SessionObjectRef
  path: string[]
}

interface State {
  fingerprint: string
  snapshotRef: SharedSnapshotRef
  contributorId: string
  entries: Entry[]
  pages: number
  chunks: number
  bytes: number
  file: string
  downloaded?: true
  ready?: MaterializedSessionSnapshot
}

function ref(value: unknown): SessionObjectRef {
  const r = object(value)
  if (
    !['page', 'chunk'].includes(String(r.kind))
    || typeof r.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(r.sha256)
    || !Number.isSafeInteger(r.sizeBytes)
    || Number(r.sizeBytes) < 1
    || Number(r.sizeBytes) > (r.kind === 'page' ? SESSION_PAGE_BYTES : SESSION_BLOCK_BYTES)
  ) {
    throw new Error('Invalid snapshot object')
  }
  return r as unknown as SessionObjectRef
}

async function atomic(path: string, state: State) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx', flush: true })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function ensurePrivateDirCreated(path: string): Promise<boolean> {
  const created = await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('unsafe-path: private directory must be a regular directory')
  if (created !== undefined) {
    await protectPrivatePath(path)
    return true
  }
  return false
}

export class SessionMaterializer {
  private readonly maxRequestDirs: number
  private readonly maxCacheBytes: number

  constructor(private readonly dataDir: string, options?: SessionMaterializerOptions) {
    this.maxRequestDirs = options?.maxRequestDirs ?? DEFAULT_MAX_REQUEST_DIRS
    this.maxCacheBytes = options?.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES
  }

  async prepare(input: SessionMaterializeRequest, call: CallClientPlugin): Promise<SessionMaterializeResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.requestId) || Buffer.byteLength(JSON.stringify(input)) > 16 * 1024) {
      throw new Error('Invalid materialization request')
    }
    const identity = input.expectedIdentity !== undefined
      ? checkedClientRequestIdentity(input.expectedIdentity)
      : checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    const check = async () => {
      const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
      if (canonical(current) !== canonical(identity)) throw new Error('account-request-identity-changed')
    }
    const invokeSession = async (request: unknown) => object(await call('account-access', {
      action: 'invoke-bound',
      expectedIdentity: identity,
      componentId: SERVER_COMPONENT_ID,
      input: request,
      timeoutMs: 6000,
    }))
    const invokeArchive = async (request: unknown) => object(await call('account-access', {
      action: 'invoke-bound',
      expectedIdentity: identity,
      componentId: ARCHIVE_SERVER_COMPONENT_ID,
      input: request,
      timeoutMs: 6000,
    }))
    if (!input.context || (!isProjectSessionScope(input.context.scope) && !isPersonalSessionScope(input.context.scope))) {
      throw new Error('Project or personal session scope is required')
    }
    const snapshot = input.snapshotRef
    const context = input.context
    if (
      !snapshot
      || snapshot.provider !== ARCHIVE_SERVER_COMPONENT_ID
      || snapshot.descriptor?.complete !== true
      || snapshot.descriptor.mode !== 'full-stream'
    ) {
      throw new Error('A fixed ready snapshot is required')
    }

    const authorize = async (): Promise<{ contributorId: string; grantId: string }> => {
      const current = await invokeSession({ ...context, action: 'shared-session.snapshot.get', snapshotId: snapshot.snapshotId })
      if (canonical(current.snapshotRef) !== canonical(snapshot) || typeof current.contributorId !== 'string') {
        throw new Error('Fixed snapshot identity or provenance differs')
      }
      const grant = current.transferGrant && typeof current.transferGrant === 'object' && !Array.isArray(current.transferGrant)
        ? current.transferGrant as Record<string, unknown>
        : undefined
      if (!grant || typeof grant.grantId !== 'string' || !grant.grantId) {
        throw new Error('Transfer grant is missing from snapshot authorization')
      }
      return { contributorId: current.contributorId, grantId: grant.grantId }
    }

    const { contributorId, grantId } = await authorize()

    const readObjects = async (entries: Entry[]): Promise<Buffer[]> => {
      const settled = await Promise.allSettled(entries.map(entry =>
        call('account-access', {
          action: 'content.transfer.download',
          timeoutMs: 12_000,
          expectedIdentity: identity,
          componentId: ARCHIVE_SERVER_COMPONENT_ID,
          reference: { grantId, snapshotId: snapshot.snapshotId, path: entry.path },
          sha256: entry.object.sha256,
          sizeBytes: entry.object.sizeBytes,
        }).then(object),
      ))
      const downloadIds: string[] = []
      const receipts: Array<{ path: string; downloadId: string }> = []
      let firstError: unknown
      for (const item of settled) {
        if (item.status === 'fulfilled') {
          if (typeof item.value.downloadId === 'string') downloadIds.push(item.value.downloadId)
          if (typeof item.value.path !== 'string' || typeof item.value.downloadId !== 'string') {
            firstError ??= new Error('Invalid content download receipt')
          } else {
            receipts.push({ path: item.value.path, downloadId: item.value.downloadId })
          }
        } else {
          firstError ??= item.reason
        }
      }
      try {
        if (firstError !== undefined) throw firstError
        await assertOwnedPathsPermissions(receipts.map(item => item.path), true)
        const buffers: Buffer[] = []
        for (let i = 0; i < receipts.length; i++) {
          const receipt = receipts[i]!
          const entry = entries[i]!
          const chunk = await open(receipt.path, constants.O_RDONLY | constants.O_NOFOLLOW)
          try {
            const stat = await chunk.stat()
            if (!stat.isFile() || stat.size !== entry.object.sizeBytes) throw new Error('Unsafe content receipt')
            const bytes = await chunk.readFile()
            if (hash(bytes) !== entry.object.sha256) throw new Error('Snapshot object digest mismatch')
            buffers.push(bytes)
          } finally {
            await chunk.close()
          }
        }
        return buffers
      } finally {
        if (downloadIds.length) {
          await Promise.allSettled(downloadIds.map(downloadId =>
            call('account-access', { action: 'content.release', expectedIdentity: identity, downloadId }),
          ))
        }
      }
    }

    const metadata = snapshot.descriptor.native
    const source = snapshot.descriptor.source
    if (
      !metadata
      || !isValidSessionSnapshotFormat(metadata.format)
      || !Number.isSafeInteger(metadata.schemaVersion)
      || metadata.schemaVersion < 1
      || metadata.completeness !== 'saved-native-state'
      || metadata.history !== 'current-saved-branch'
      || metadata.checkpoint !== snapshot.descriptor.checkpoint
      || !/^[a-f0-9]{64}$/.test(metadata.sha256)
      || !Number.isSafeInteger(metadata.bytes)
      || metadata.bytes < 1
      || metadata.bytes > 512 * SESSION_BLOCK_BYTES
      || !source?.cwd
      || !source.deviceId
    ) {
      throw new Error('unsupported-format: original native export metadata is unavailable')
    }

    const requestHash = hash(input.requestId)
    await mkdir(this.dataDir, { recursive: true })
    const root = join(await realpath(this.dataDir), 'shared-session', 'materialized', hash(JSON.stringify([identity.subject, identity.serviceBindingId])))
    const directory = join(root, requestHash)
    const objects = join(root, 'objects')
    await ensurePrivateDirCreated(directory)
    await ensurePrivateDirCreated(objects)
    const [canonicalObjects, canonicalDirectory, dirInfo] = await Promise.all([realpath(objects), realpath(directory), lstat(directory)])
    if (canonicalObjects !== objects) throw new Error('Unsafe materialization cache')
    if (canonicalDirectory !== directory || dirInfo.isSymbolicLink()) throw new Error('Unsafe materialization directory')
    await assertOwnedPathsPermissions([directory, objects], true)
    const cachedFile = join(objects, metadata.sha256 + '.json')
    const release = await acquireProcessLock(join(directory, 'prepare.lock'))
    try {
      const stateFile = join(directory, 'state.json')
      const fingerprint = hash(canonical(input))
      let state: State
      try {
        if ((await lstat(stateFile)).size > MAX_STATE_FILE_BYTES) throw new Error('Materialization state exceeds its byte budget')
        state = JSON.parse(await readFile(stateFile, 'utf8')) as State
        if (state.fingerprint !== fingerprint) throw new Error('materialize-operation-conflict')
      } catch (e) {
        if (!missing(e)) throw e
        const quotaRelease = await acquireProcessLock(join(root, 'quota.lock'))
        try {
          if (await ensurePrivateDirCreated(directory)) {
            const [recheckedDirectory, recheckedInfo] = await Promise.all([realpath(directory), lstat(directory)])
            if (recheckedDirectory !== directory || recheckedInfo.isSymbolicLink()) throw new Error('Unsafe materialization directory')
            await assertOwnedPathPermissions(directory, true)
          }
          const requests = (await readdir(root)).filter(name => /^[a-f0-9]{64}$/.test(name))
          interface CachedObjectEntry {
            name: string
            sha256: string
            path: string
            size: number
            mtimeMs: number
            evicted: boolean
          }
          const cachedObjects: CachedObjectEntry[] = []
          const cachedObjectsBySha = new Map<string, CachedObjectEntry>()
          let totalObjectBytes = 0
          let cached = false
          for (const name of await readdir(objects)) {
            if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('Invalid immutable cache entry')
            const objectPath = join(objects, name)
            const info = await lstat(objectPath)
            if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe immutable cache entry')
            totalObjectBytes += info.size
            const sha256 = name.slice(0, 64)
            const entry: CachedObjectEntry = { name, sha256, path: objectPath, size: info.size, mtimeMs: info.mtimeMs, evicted: false }
            cachedObjects.push(entry)
            cachedObjectsBySha.set(sha256, entry)
            if (name === metadata.sha256 + '.json') cached = true
          }
          interface CompletedRequestEntry {
            name: string
            dir: string
            mtimeMs: number
            objectSha: string
            evicted: boolean
          }
          const completedRequests: CompletedRequestEntry[] = []
          const refCounts = new Map<string, number>()
          const inFlightObjectShas = new Set<string>()
          let inFlightBytes = 0
          for (const name of requests) {
            if (name === requestHash) continue
            const entryDir = join(root, name)
            const entryInfo = await lstat(entryDir)
            if (entryInfo.isSymbolicLink() || !entryInfo.isDirectory()) throw new Error('Unsafe materialization directory')
            const path = join(entryDir, 'state.json')
            try {
              const stateInfo = await lstat(path)
              if (stateInfo.isSymbolicLink() || !stateInfo.isFile()) throw new Error('Unsafe materialization state')
              if (stateInfo.size > MAX_STATE_FILE_BYTES) throw new Error('Invalid materialization state size')
              const other = JSON.parse(await readFile(path, 'utf8')) as State
              const nativeMeta = other.snapshotRef?.descriptor?.native
              if (!nativeMeta || typeof nativeMeta.sha256 !== 'string' || !Number.isSafeInteger(nativeMeta.bytes)) {
                throw new Error('Invalid materialization state')
              }
              refCounts.set(nativeMeta.sha256, (refCounts.get(nativeMeta.sha256) ?? 0) + 1)
              if (other.ready) {
                completedRequests.push({ name, dir: entryDir, mtimeMs: stateInfo.mtimeMs, objectSha: nativeMeta.sha256, evicted: false })
              } else {
                inFlightBytes += nativeMeta.bytes
                inFlightObjectShas.add(nativeMeta.sha256)
              }
            } catch (error) {
              if (!missing(error)) throw error
            }
          }
          completedRequests.sort((a, b) => (a.mtimeMs - b.mtimeMs) || compareAscii(a.name, b.name))
          const decrementRef = (sha256: string) => {
            const next = (refCounts.get(sha256) ?? 0) - 1
            if (next <= 0) refCounts.delete(sha256)
            else refCounts.set(sha256, next)
          }
          let remainingRequestCount = requests.length
          if (remainingRequestCount > this.maxRequestDirs) {
            for (const candidate of completedRequests) {
              if (remainingRequestCount <= this.maxRequestDirs) break
              const otherRelease = tryAcquireIfUnlocked(join(candidate.dir, 'prepare.lock'))
              if (!otherRelease) continue
              try {
                await rm(candidate.dir, { recursive: true, force: true })
                candidate.evicted = true
                remainingRequestCount--
                decrementRef(candidate.objectSha)
              } finally {
                otherRelease()
              }
            }
          }
          if (remainingRequestCount > this.maxRequestDirs) {
            await rm(directory, { recursive: true, force: true })
            throw new Error('Materialization cache quota exceeded')
          }
          const neededBytes = cached ? 0 : metadata.bytes
          if (totalObjectBytes + inFlightBytes + neededBytes > this.maxCacheBytes) {
            cachedObjects.sort((a, b) => (a.mtimeMs - b.mtimeMs) || compareAscii(a.name, b.name))
            for (const obj of cachedObjects) {
              if (totalObjectBytes + inFlightBytes + neededBytes <= this.maxCacheBytes) break
              if (obj.evicted || obj.sha256 === metadata.sha256 || (refCounts.get(obj.sha256) ?? 0) > 0) continue
              await rm(obj.path, { force: true })
              obj.evicted = true
              totalObjectBytes -= obj.size
            }
          }
          if (totalObjectBytes + inFlightBytes + neededBytes > this.maxCacheBytes) {
            for (const candidate of completedRequests) {
              if (totalObjectBytes + inFlightBytes + neededBytes <= this.maxCacheBytes) break
              if (candidate.evicted || candidate.objectSha === metadata.sha256 || inFlightObjectShas.has(candidate.objectSha)) continue
              const obj = cachedObjectsBySha.get(candidate.objectSha)
              if (!obj || obj.evicted) continue
              const otherRelease = tryAcquireIfUnlocked(join(candidate.dir, 'prepare.lock'))
              if (!otherRelease) continue
              try {
                await rm(candidate.dir, { recursive: true, force: true })
                candidate.evicted = true
                decrementRef(candidate.objectSha)
                if ((refCounts.get(candidate.objectSha) ?? 0) === 0) {
                  await rm(obj.path, { force: true })
                  obj.evicted = true
                  totalObjectBytes -= obj.size
                }
              } finally {
                otherRelease()
              }
            }
          }
          if (totalObjectBytes + inFlightBytes + neededBytes > this.maxCacheBytes) {
            await rm(directory, { recursive: true, force: true })
            throw new Error('Materialization cache byte quota exceeded')
          }
          state = {
            fingerprint,
            snapshotRef: snapshot,
            contributorId,
            entries: [{ object: ref(snapshot.root), path: [snapshot.root.sha256] }],
            pages: 0,
            chunks: 0,
            bytes: 0,
            file: join(directory, 'snapshot.json'),
          }
          await atomic(stateFile, state)
        } finally {
          quotaRelease()
        }
      }

      if (
        state.contributorId !== contributorId
        || canonical(state.snapshotRef) !== canonical(snapshot)
        || ![join(directory, 'snapshot.json'), cachedFile].includes(state.file)
        || !Array.isArray(state.entries)
      ) {
        throw new Error('Invalid materialization state')
      }

      if (!state.ready) {
        let cached: Awaited<ReturnType<typeof open>> | undefined
        try {
          cached = await open(cachedFile, constants.O_RDONLY | constants.O_NOFOLLOW)
        } catch (error) {
          if (!missing(error)) throw error
        }
        if (cached) {
          try {
            const info = await cached.stat()
            if (!info.isFile()) throw new Error('Unsafe immutable snapshot cache')
            await assertOwnedPathPermissions(cachedFile, true)
            await this.verify(cachedFile, snapshot, call)
            await check()
          } finally {
            await cached.close()
          }
          if (state.file !== cachedFile) await rm(state.file, { force: true })
          state.file = cachedFile
          state.bytes = metadata.bytes
          state.entries = []
          state.downloaded = true
          state.ready = {
            state: 'ready',
            requestId: input.requestId,
            snapshot: { path: cachedFile, metadata },
            source: { snapshotId: snapshot.snapshotId, streamId: snapshot.streamId, contributorId, deviceId: source.deviceId, cwd: source.cwd },
            snapshotRef: snapshot,
          }
          await atomic(stateFile, state)
          return state.ready
        }
      }

      const file = await open(state.file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size < state.bytes) throw new Error('Unsafe or truncated materialized snapshot')
        if (!state.ready && state.bytes === 0 && info.size === 0) await protectPrivatePath(state.file)
        await assertOwnedPathPermissions(state.file, true)
        if (!state.ready) await file.truncate(state.bytes)
        if (state.ready) {
          await this.verify(state.file, snapshot, call)
          await check()
          return state.ready
        }
        const deadline = Date.now() + MATERIALIZE_BUDGET_MS
        let downloadedAny = false
        while (state.entries.length && Date.now() < deadline) {
          const head = state.entries[0]!
          if (head.path.length > SESSION_TREE_DEPTH + 1) throw new Error('Snapshot manifest depth exceeded')
          if (head.object.kind === 'page') {
            if (++state.pages > 256) throw new Error('Snapshot manifest page budget exceeded')
            const [result, rawPage] = await Promise.all([
              invokeArchive({ action: 'shared-session.manifest.page.get', grantId, snapshotId: snapshot.snapshotId, path: head.path }),
              readObjects([head]).then(items => items[0]!),
            ])
            const page = object(JSON.parse(rawPage.toString('utf8')))
            if (
              canonical(ref(result.object)) !== canonical(head.object)
              || canonical(page) !== canonical(result.page)
              || page.schema !== 'shared-session.page.v1'
              || !Number.isSafeInteger(page.level)
              || Number(page.level) < 0
              || Number(page.level) >= SESSION_TREE_DEPTH
              || !Array.isArray(page.children)
              || !page.children.length
              || page.children.length > SESSION_PAGE_CHILDREN
            ) {
              throw new Error('Invalid verified manifest page')
            }
            const children = page.children.map(ref)
            if (children.some(c => c.kind !== (page.level === 0 ? 'chunk' : 'page'))) throw new Error('Invalid snapshot manifest level')
            if (state.entries.length + children.length > 1024) throw new Error('Snapshot manifest frontier exceeds budget')
            state.entries.splice(0, 1, ...children.map(child => ({ object: child, path: [...head.path, child.sha256] })))
            downloadedAny = true
            await atomic(stateFile, state)
          } else {
            const batch: Entry[] = []
            let plannedBytes = state.bytes
            for (const candidate of state.entries) {
              if (batch.length >= CHUNK_DOWNLOAD_CONCURRENCY || candidate.object.kind !== 'chunk') break
              if (candidate.path.length > SESSION_TREE_DEPTH + 1) throw new Error('Snapshot manifest depth exceeded')
              if (state.chunks + batch.length >= 512 || plannedBytes + candidate.object.sizeBytes > metadata.bytes) {
                throw new Error('Snapshot byte budget exceeded')
              }
              plannedBytes += candidate.object.sizeBytes
              batch.push(candidate)
            }
            const buffers = await readObjects(batch)
            for (let i = 0; i < batch.length; i++) {
              const entry = batch[i]!
              const bytes = buffers[i]!
              await file.write(bytes, 0, bytes.length, state.bytes)
              state.bytes += entry.object.sizeBytes
              state.chunks++
            }
            await file.sync()
            state.entries.splice(0, batch.length)
            downloadedAny = true
            await atomic(stateFile, state)
          }
        }
        if (state.entries.length) return { state: 'preparing', requestId: input.requestId, bytes: state.bytes, chunks: state.chunks }
        if (!state.downloaded) {
          state.downloaded = true
          if (Date.now() >= deadline) {
            await atomic(stateFile, state)
            return { state: 'preparing', requestId: input.requestId, bytes: state.bytes, chunks: state.chunks }
          }
        }
        await this.verify(state.file, snapshot, call)
        if (downloadedAny) await authorize()
        else await check()
        await rename(state.file, cachedFile)
        state.file = cachedFile
        state.ready = {
          state: 'ready',
          requestId: input.requestId,
          snapshot: { path: state.file, metadata },
          source: { snapshotId: snapshot.snapshotId, streamId: snapshot.streamId, contributorId, deviceId: source.deviceId, cwd: source.cwd },
          snapshotRef: snapshot,
        }
        await atomic(stateFile, state)
        return state.ready
      } finally {
        await file.close()
      }
    } finally {
      release()
    }
  }

  private async verify(filePath: string, snapshot: SharedSnapshotRef, call: CallClientPlugin) {
    const meta = snapshot.descriptor.native!
    const source = snapshot.descriptor.source!
    const result = object(await call('agent-management', {
      action: 'session.snapshot.verify',
      format: meta.format,
      filePath,
      expected: {
        sha256: meta.sha256,
        bytes: meta.bytes,
        sessionId: meta.sessionId,
        schemaVersion: meta.schemaVersion,
        checkpoint: meta.checkpoint,
        cwd: source.cwd,
        ...(meta.turnCounter !== undefined ? { turnCounter: meta.turnCounter } : {}),
      },
    }))
    if (result.ok !== true) throw new Error('digest-mismatch: snapshot verification returned invalid result')
  }
}
