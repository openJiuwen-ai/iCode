// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { boundedBytes, SessionTextObjects } from './text-objects.js'
import { sessionStore } from './store.js'
import { createHash, randomUUID } from 'node:crypto'
import type { BusinessPrincipal, CallBusinessPlugin, PluginCaller, PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'
import {
  SESSION_BLOCK_BYTES,
  SESSION_PAGE_BYTES,
  SESSION_PAGE_CHILDREN,
  SESSION_TREE_DEPTH,
  SharedSessionError,
  isValidSessionSnapshotFormat,
  isPersonalSessionScope,
  PROJECT_SESSION_OWNER,
  type SessionObjectRef,
  type SessionStorageContext as SharedSessionContext,
  type SharedSnapshotRef,
  type SessionManifestPage,
  type SessionSelection,
  type SessionSourceIdentity,
} from '@icode-teams/internal-session-ui/session-sharing'
import { migrateSharedSessions } from './schema.js'
import { ARCHIVE_PEER_ACTIONS } from './observe.js'
import { redactSessionText } from './redact.js'
import { handleArchiveTextPublish } from './text-publish.js'
import { readSessionText } from './text-read.js'
import { indexedVersion, resolveTextVersion, type TextIndex } from './text-version.js'
import type { BodyObjectReport } from '../../contract.js'

type Json = Record<string, unknown>
type Db = PluginDatabaseTransaction
interface Binding { binding_id: string; owner_id: string; owner_peer: string; scope: unknown; scope_revision: string; stream_id: string; selection: SessionSelection; latest_snapshot_id: string | null; latest_source_revision: string; pending_publication_id: string | null }
interface Publication { publication_id: string; binding_id: string; scope_revision: string; stream_id: string; source_revision: string; root: SessionObjectRef; descriptor: SharedSnapshotRef['descriptor']; state: 'pending' | 'ready' }
interface ObjectRow { stream_id: string; sha256: string; size_bytes: number; kind: 'chunk' | 'page'; object_key: string; change_tag: string | null; verified: boolean; page: SessionManifestPage | null; level: number | null }
interface ArchiveSourceRow {
  stream_id: string
  owner_id: string
  owner_peer: string
  identity: SessionSourceIdentity
  source_title: string | null
  source_created_at: Date
  binding_id: string | null
  scope: unknown
  scope_revision: string | number | null
  latest_snapshot_id: string | null
  latest_source_revision: string | number | null
  snapshot?: SharedSnapshotRef | null
  synced_at?: Date | null
  ti_stream_id: string | null
  indexed_revision: string | number | null
  ti_adapter_id: string | null
  ti_tool: string | null
  ti_title: string | null
  ti_cwd: string | null
  ti_repo_identity: string | null
  ti_touched_files: string[] | null
  ti_turn_count: number | null
  ti_latest_preview: string | null
  ti_meaningful: boolean | null
  ti_updated_at: Date | null
  text_version: string | null
  text_revision: string | number | null
  synced_ms: string | number | null
}
interface ArchiveSnapshotRow {
  snapshot: SharedSnapshotRef
  owner_id: string
  created_at: Date
}
interface TransferGrantRow {
  grant_id: string
  subject: string
  stream_id: string
  snapshot_id: string
  expires_at: string | number
}

function fail(code: ConstructorParameters<typeof SharedSessionError>[0], message: string, status?: number): never { throw new SharedSessionError(code, message, status) }
const object = (value: unknown): Json => { if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('invalid-input', 'object required', 400); return value as Json }
const str = (value: unknown, name: string, max = 256): string => { if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) return fail('invalid-input', name, 400); return value }
const opaque = (value: unknown, name: string): string => { const id = str(value, name); if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id)) fail('invalid-input', `${name} must be an opaque identifier`, 400); return id }
const integer = (value: unknown, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): number => { if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) return fail('invalid-input', name, 400); return Number(value) }
const digest = (value: unknown): string => { const result = str(value, 'sha256', 64); if (!/^[a-f0-9]{64}$/.test(result)) return fail('invalid-input', 'sha256', 400); return result }
const md5Base64 = (value: unknown): string | undefined => { if (value === undefined) return undefined; if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{21}[AQgw]==$/.test(value)) fail('invalid-input', 'contentMd5Base64', 400); return value }
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
const sha = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
const toIso = (value: Date | string | number): string => (value instanceof Date ? value : new Date(value)).toISOString()

function context(input: Json): SharedSessionContext {
  const raw = object(input.scope)
  const keys = Object.keys(raw).sort().join(',')
  if (raw.kind === 'project-session' && keys === 'kind,projectId') return { scope: { kind: 'project-session', projectId: opaque(raw.projectId, 'projectId') }, bindingId: opaque(input.bindingId, 'bindingId'), scopeRevision: integer(input.scopeRevision, 'scopeRevision') }
  if (raw.kind === 'personal-session' && keys === 'kind,sessionSpaceId') return { scope: { kind: 'personal-session', sessionSpaceId: opaque(raw.sessionSpaceId, 'sessionSpaceId') }, bindingId: opaque(input.bindingId, 'bindingId'), scopeRevision: integer(input.scopeRevision, 'scopeRevision') }
  fail('invalid-input', 'exact session scope required', 400)
}
const ownerPeer = (_ctx: SharedSessionContext) => PROJECT_SESSION_OWNER
function ref(value: unknown): SessionObjectRef {
  const item = object(value)
  if (item.kind !== 'chunk' && item.kind !== 'page') fail('invalid-input', 'object kind', 400)
  return { sha256: digest(item.sha256), sizeBytes: integer(item.sizeBytes, 'sizeBytes', 1, item.kind === 'page' ? SESSION_PAGE_BYTES : SESSION_BLOCK_BYTES), kind: item.kind }
}
function page(value: unknown): SessionManifestPage {
  const p = object(value)
  if (p.schema !== 'shared-session.page.v1' || !Array.isArray(p.children) || p.children.length < 1 || p.children.length > SESSION_PAGE_CHILDREN) fail('invalid-input', 'manifest page', 400)
  const level = integer(p.level, 'level', 0, SESSION_TREE_DEPTH - 1)
  const children = p.children.map(ref)
  if (children.some(child => child.kind !== (level === 0 ? 'chunk' : 'page'))) fail('invalid-input', 'manifest child level', 400)
  return { schema: 'shared-session.page.v1', level, children }
}

function formatArchiveSource(
  row: ArchiveSourceRow,
  latestSnapshot: SharedSnapshotRef | null,
  syncedAt: Date | null,
) {
  return {
    found: true as const,
    streamId: row.stream_id,
    ownerId: row.owner_id,
    ownerPeer: row.owner_peer,
    identity: row.identity,
    title: row.source_title ?? null,
    createdAt: toIso(row.source_created_at),
    personalBinding: row.binding_id
      ? {
          bindingId: row.binding_id,
          scope: row.scope,
          scopeRevision: Number(row.scope_revision),
          latestSnapshotId: row.latest_snapshot_id ?? null,
          latestSourceRevision: Number(row.latest_source_revision ?? 0),
        }
      : null,
    latestSnapshot,
    syncedAt: syncedAt ? toIso(syncedAt) : null,
    textIndex: row.ti_stream_id
      ? {
          indexedRevision: Number(row.indexed_revision ?? 0),
          adapterId: row.ti_adapter_id ?? 'unknown',
          tool: row.ti_tool ?? 'unknown',
          title: row.ti_title ?? '',
          cwd: row.ti_cwd ?? null,
          repoIdentity: row.ti_repo_identity ?? null,
          touchedFiles: Array.isArray(row.ti_touched_files) ? row.ti_touched_files : [],
          turnCount: Number(row.ti_turn_count ?? 0),
          latestPreview: row.ti_latest_preview ?? '',
          meaningful: Boolean(row.ti_meaningful),
          updatedAt: row.ti_updated_at ? toIso(row.ti_updated_at) : toIso(row.source_created_at),
          textVersion: row.text_version ?? null,
          textRevision: row.text_revision != null ? Number(row.text_revision) : null,
          syncedMs: row.synced_ms != null ? Number(row.synced_ms) : null,
        }
      : null,
  }
}

export class SharedSessionService {
  private readonly textObjects: SessionTextObjects
  constructor(
    private readonly database: PluginDatabase,
    private readonly storage: PluginObjectStorage,
    private readonly fetchObject: typeof fetch = fetch,
    _onProjectionWarning?: (event: string, attrs: Record<string, string | number | boolean>) => void,
    _hasPeerPlugin?: (componentId: string) => boolean,
  ) {
    this.textObjects = new SessionTextObjects(storage, fetchObject)
  }

  private formatContentTarget(target: ObjectRow, asPage: boolean): unknown {
    if (asPage) {
      if (!target.page) fail('invalid-input', 'requested object is not a page', 400)
      return { page: target.page, object: { kind: target.kind, sha256: target.sha256, sizeBytes: target.size_bytes } }
    }
    return { kind: 'object', key: target.object_key, changeTag: target.change_tag, sizeBytes: target.size_bytes, sha256: target.sha256, contentType: target.kind === 'page' ? 'application/json' : 'application/octet-stream' }
  }

  private async verifyProofObject(snap: SharedSnapshotRef, rawPath: unknown, checkBudget: () => void = () => {}): Promise<ObjectRow> {
    if (!Array.isArray(rawPath) || rawPath.length < 1 || rawPath.length > SESSION_TREE_DEPTH + 1) fail('invalid-input', 'bounded root-to-object proof required', 400)
    const path = rawPath.map(digest)
    if (path[0] !== snap.root.sha256) fail('permission-denied', 'proof root differs from snapshot', 403)
    for (let i = 1; i < path.length; i++) {
      checkBudget()
      if (!(await sessionStore(this.database).query('objectRef', [snap.streamId, path[i - 1], path[i]])).rows.length) fail('permission-denied', 'object not reachable from snapshot', 403)
    }
    checkBudget()
    const row = (await sessionStore(this.database).query<ObjectRow>('verifiedObject', [snap.streamId, path[path.length - 1]])).rows[0]
    if (!row?.change_tag) fail('content-missing', 'verified snapshot object is unavailable')
    return row
  }

  private async contentObject(ctx: SharedSessionContext, input: Json, subject: string, asPage: boolean): Promise<unknown> {
    const target = await this.accessibleObject(ctx, input, subject)
    return this.formatContentTarget(target, asPage)
  }

  private async grantedContentObject(input: Json, subject: string, asPage: boolean): Promise<unknown> {
    const grantId = str(input.grantId, 'grantId')
    const snapshotId = str(input.snapshotId, 'snapshotId')
    const grant = (await sessionStore(this.database).query<TransferGrantRow>('transferGrant', [grantId, subject, snapshotId, Date.now()])).rows[0]
    if (!grant) fail('permission-denied', 'transfer grant is missing, expired, or unauthorized', 403)
    const snapRow = (await sessionStore(this.database).query<{ snapshot: SharedSnapshotRef }>('snapshot', [snapshotId])).rows[0]
    if (!snapRow || snapRow.snapshot.streamId !== grant.stream_id) fail('not-found', 'snapshot', 404)
    const target = await this.verifyProofObject(snapRow.snapshot, input.path)
    return this.formatContentTarget(target, asPage)
  }

  async reportSnapshot(value: unknown, subject: string): Promise<SharedSnapshotRef> {
    this.capabilities()
    const supplied = object(value), ctx = context(object(supplied.context))
    if (!isPersonalSessionScope(ctx.scope)) fail('permission-denied', 'report snapshot must use the owner space', 403)
    const binding = await this.binding(this.database, ctx, subject, true)
    const row = (await sessionStore(this.database).query<{ snapshot: SharedSnapshotRef }>('ownedSnapshot', [ctx.bindingId, ctx.scopeRevision, str(supplied.streamId, 'streamId'), integer(supplied.sourceRevision, 'sourceRevision')])).rows[0]
    if (!row) fail('publication-pending', 'report source snapshot is not ready', 503)
    const fixed = row.snapshot
    if (fixed.streamId !== binding.stream_id || canonical(fixed.root) !== canonical(supplied.root) || canonical(fixed.descriptor) !== canonical(supplied.descriptor)) fail('revision-conflict', 'report snapshot differs from immutable source')
    return fixed
  }

  async reportContent(snapshot: SharedSnapshotRef, ownerId: string, path?: string[], checkBudget: () => void = () => {}): Promise<unknown> {
    checkBudget()
    const row = (await sessionStore(this.database).query<{ scope: unknown; snapshot: SharedSnapshotRef }>('ownedBySnapshot', [snapshot.snapshotId, ownerId])).rows[0]
    if (!row || canonical(row.snapshot) !== canonical(snapshot)) fail('permission-denied', 'owned complete snapshot required', 403)
    const fixed = { context: context({ scope: row.scope, bindingId: snapshot.bindingId, scopeRevision: snapshot.scopeRevision }), snapshotRef: row.snapshot }
    checkBudget()
    if (!path) return { snapshotRef: fixed.snapshotRef }
    const target = await this.accessibleObject(fixed.context, { snapshotId: snapshot.snapshotId, path }, ownerId, checkBudget)
    checkBudget()
    const ticket = await this.storage.createDownloadAccess({ key: target.object_key, expiresInSeconds: Math.min(120, this.storage.limits.maxAccessTtlSeconds), condition: { kind: 'match-change-tag', changeTag: target.change_tag! } })
    if (ticket.condition?.kind !== 'match-change-tag' || ticket.condition.changeTag !== target.change_tag) fail('unsupported-capability', 'conditional report read is not bound', 503)
    return { snapshotRef: snapshot, object: { sha256: target.sha256, sizeBytes: target.size_bytes, kind: target.kind }, ...(target.page ? { page: target.page } : {}), ticket: { url: ticket.url, method: ticket.method, headers: { ...ticket.headers }, expiresAt: ticket.expiresAt, successStatuses: [...ticket.successStatuses] } }
  }

  async checkStoredSnapshot(snapshot: SharedSnapshotRef): Promise<Pick<BodyObjectReport, 'state' | 'detail' | 'partial'>> {
    const row = (await sessionStore(this.database).query<{ snapshot: SharedSnapshotRef }>('snapshot', [snapshot.snapshotId])).rows[0]
    if (!row || canonical(row.snapshot) !== canonical(snapshot)) return { state: 'registry-divergent', detail: 'fixed-snapshot-missing' }
    const root = await this.getObject(this.database, snapshot.streamId, snapshot.root)
    if (!root?.verified) return { state: 'registry-divergent', detail: 'snapshot-root-not-verified' }
    const keys = (await sessionStore(this.database).query<{ sha256: string }>('tree', [snapshot.streamId, snapshot.root.sha256])).rows.map(item => item.sha256)
    if (keys.length > 1024) return { state: 'registry-divergent', detail: 'snapshot-object-budget-exceeded' }
    const rows = (await sessionStore(this.database).query<ObjectRow>('objects', [snapshot.streamId, keys])).rows
    if (rows.length !== keys.length || rows.some(obj => !obj.verified || !obj.change_tag)) return { state: 'registry-divergent', detail: 'snapshot-subtree-not-verified' }
    const partial = rows.length > 8
    for (const obj of rows.slice(0, 8)) {
      const live = await this.storage.stat({ key: obj.object_key })
      if (!live.found) return { state: 'missing', detail: 'snapshot-object-missing', partial }
      if (live.sizeBytes !== obj.size_bytes || live.changeTag !== obj.change_tag) return { state: 'mismatch', detail: 'snapshot-object-changed', partial }
    }
    return { state: 'consistent', partial }
  }

  async initialize(): Promise<void> { await migrateSharedSessions(this.database) }

  private capabilities(): void {
    if (!this.storage.limits.capabilities?.matchChangeTagDownload) fail('unsupported-capability', 'snapshot downloads require verified change-tag conditions', 503)
  }

  private async binding(db: Db, ctx: SharedSessionContext, subject: string, fence = true): Promise<Binding> {
    if (!isPersonalSessionScope(ctx.scope)) fail('permission-denied', 'binding outside authorized scope', 403)
    const row = (await sessionStore(db).query<Binding>('binding', [ctx.bindingId])).rows[0]
    if (!row || row.owner_peer !== ownerPeer(ctx) || canonical(row.scope) !== canonical(ctx.scope) || row.owner_id !== subject) fail('permission-denied', 'binding outside authorized scope', 403)
    if (fence && Number(row.scope_revision) !== ctx.scopeRevision) fail('revision-conflict', 'binding scope changed')
    return row
  }

  private async snapshotIn(ctx: SharedSessionContext, snapshotId: unknown, subject: string): Promise<{ snapshot: SharedSnapshotRef; binding: Binding }> {
    const binding = await this.binding(this.database, ctx, subject, false)
    const id = str(snapshotId, 'snapshotId')
    const row = (await sessionStore(this.database).query<{ snapshot: SharedSnapshotRef }>('bindingSnapshot', [id, ctx.bindingId, ctx.scopeRevision])).rows[0]
    if (!row) fail('not-found', 'snapshot', 404)
    return { snapshot: row.snapshot, binding }
  }

  private async publication(db: Db, ctx: SharedSessionContext, id: unknown): Promise<Publication> {
    const row = (await sessionStore(db).query<Publication>('publication', [str(id, 'publicationId'), ctx.bindingId, ctx.scopeRevision])).rows[0]
    if (!row) fail('not-found', 'publication', 404)
    return row
  }

  private async receipt<T>(input: Json, ctx: SharedSessionContext, subject: string, body: (tx: Db) => Promise<T>): Promise<T> {
    const id = str(input.operationId, 'operationId'); const requestDigest = sha(canonical(input))
    return this.database.transaction(async tx => {
      await sessionStore(tx).query('lock', [`shared-session:${subject}:${id}`])
      const old = (await sessionStore(tx).query<{ request_digest: string; result: T }>('receipt', [subject, ownerPeer(ctx), id])).rows[0]
      if (old) { if (old.request_digest !== requestDigest) fail('operation-conflict', 'operationId reused with different input'); return old.result }
      const result = await body(tx)
      await sessionStore(tx).query('saveReceipt', [subject, ownerPeer(ctx), id, ctx.bindingId, canonical(ctx.scope), requestDigest, JSON.stringify(result)])
      return result
    })
  }

  private snapshot(row: Publication): SharedSnapshotRef {
    return { provider: 'data-platform-server', snapshotId: row.publication_id, bindingId: row.binding_id, scopeRevision: Number(row.scope_revision), streamId: row.stream_id, sourceRevision: Number(row.source_revision), root: row.root, descriptor: row.descriptor }
  }

  private viewPublication(row: Publication) {
    return { publicationId: row.publication_id, bindingId: row.binding_id, scopeRevision: Number(row.scope_revision), streamId: row.stream_id, sourceRevision: Number(row.source_revision), root: row.root, state: row.state, ...(row.state === 'ready' ? { snapshotRef: this.snapshot(row) } : {}) }
  }

  private async getObject(db: Db, streamId: string, target: SessionObjectRef): Promise<ObjectRow | undefined> {
    const found = (await sessionStore(db).query<ObjectRow>('object', [streamId, target.sha256])).rows[0]
    if (found && (found.size_bytes !== target.sizeBytes || found.kind !== target.kind)) fail('digest-mismatch', 'conflicting object description')
    return found
  }

  private async accessibleObject(ctx: SharedSessionContext, input: Json, subject: string, checkBudget: () => void = () => {}): Promise<ObjectRow> {
    checkBudget()
    const { snapshot: snap } = await this.snapshotIn(ctx, input.snapshotId, subject)
    checkBudget()
    return this.verifyProofObject(snap, input.path, checkBudget)
  }

  private async handleArchivePeer(action: string, input: Json): Promise<unknown> {
    if (action === 'archive.source.get') {
      if (input.streamId !== undefined) {
        const streamId = str(input.streamId, 'streamId')
        const peerFilter = input.ownerPeer === undefined ? undefined : str(input.ownerPeer, 'ownerPeer')
        const row = (await sessionStore(this.database).query<ArchiveSourceRow>('archiveSourceByStream', [streamId])).rows[0]
        if (!row || (peerFilter !== undefined && row.owner_peer !== peerFilter)) return { found: false }
        const latest = (await sessionStore(this.database).query<ArchiveSnapshotRow>('archiveLatestSnapshotByStream', [streamId])).rows[0]
        return formatArchiveSource(row, latest?.snapshot ?? null, latest?.created_at ?? null)
      }
      if (input.ownerId !== undefined && input.idOrNative !== undefined) {
        const ownerId = str(input.ownerId, 'ownerId')
        const idOrNative = str(input.idOrNative, 'idOrNative')
        const peer = input.ownerPeer === undefined ? PROJECT_SESSION_OWNER : str(input.ownerPeer, 'ownerPeer')
        const rows = (await sessionStore(this.database).query<ArchiveSourceRow>('personalSessionByIdOrNative', [peer, ownerId, idOrNative])).rows
        const row = rows.find(item => item.binding_id === idOrNative)
          ?? rows.find(item => item.identity?.nativeSessionId === idOrNative)
          ?? rows[0]
        if (!row || row.owner_id !== ownerId) return { found: false }
        let latestSnapshot = row.snapshot ?? null
        let syncedAt = row.synced_at ?? null
        if (!latestSnapshot) {
          const latest = (await sessionStore(this.database).query<ArchiveSnapshotRow>('archiveLatestSnapshotByStream', [row.stream_id])).rows[0]
          if (latest) {
            latestSnapshot = latest.snapshot
            syncedAt = latest.created_at
          }
        }
        return formatArchiveSource(row, latestSnapshot, syncedAt)
      }
      fail('invalid-input', 'streamId or ownerId and idOrNative required', 400)
    }

    if (action === 'archive.snapshot.get') {
      if (input.snapshotId !== undefined) {
        const snapshotId = str(input.snapshotId, 'snapshotId')
        const hasBinding = input.bindingId !== undefined
        const hasScopeRev = input.scopeRevision !== undefined
        const row = hasBinding && hasScopeRev
          ? (await sessionStore(this.database).query<ArchiveSnapshotRow>('archiveSnapshotByIdBinding', [snapshotId, str(input.bindingId, 'bindingId'), integer(input.scopeRevision, 'scopeRevision')])).rows[0]
          : (await sessionStore(this.database).query<ArchiveSnapshotRow>('archiveSnapshotById', [snapshotId])).rows[0]
        if (!row) return { found: false }
        return { found: true, snapshot: row.snapshot, ownerId: row.owner_id, createdAt: toIso(row.created_at) }
      }
      if (input.streamId !== undefined) {
        const streamId = str(input.streamId, 'streamId')
        const row = (await sessionStore(this.database).query<ArchiveSnapshotRow>('archiveLatestSnapshotByStream', [streamId])).rows[0]
        if (!row) return { found: false }
        return { found: true, snapshot: row.snapshot, ownerId: row.owner_id, createdAt: toIso(row.created_at) }
      }
      fail('invalid-input', 'snapshotId or streamId required', 400)
    }

    if (action === 'archive.text.publish') {
      return await this.textObjects.limited(() => handleArchiveTextPublish(this.database, input, this.textObjects))
    }

    if (action === 'archive.text.read') {
      const streamId = str(input.streamId, 'streamId')
      const scopeKey = str(input.scopeKey, 'scopeKey', 4096)
      const query = input.query === undefined ? {} : object(input.query)
      const index = (await sessionStore(this.database).query<TextIndex>('textIndex', [streamId])).rows[0]
      const current = indexedVersion(index)
      if (!index || !current) fail('content-missing', 'session text is not available', 404)
      const result = await this.textObjects.limited(() => readSessionText(this.database, this.textObjects, query, { streamId, current, scope: scopeKey }))
      return { ...result, textRevision: Number(index.text_revision) }
    }

    if (action === 'archive.text-version.resolve') {
      return await resolveTextVersion(this.database, str(input.streamId, 'streamId'), str(input.textVersion, 'textVersion', 80))
    }

    if (action === 'archive.transfer.grant') {
      const subject = str(input.subject, 'subject')
      const streamId = str(input.streamId, 'streamId')
      const snapshotId = str(input.snapshotId, 'snapshotId')
      const ttlSeconds = input.ttlSeconds === undefined ? 300 : integer(input.ttlSeconds, 'ttlSeconds', 1, Number.MAX_SAFE_INTEGER)
      const existing = (await sessionStore(this.database).query<{ snapshot_id: string }>('snapshotExistsForStream', [snapshotId, streamId])).rows[0]
      if (!existing) fail('not-found', 'snapshot', 404)
      const now = Date.now()
      const grantId = randomUUID()
      const expiresAt = now + Math.min(Math.max(ttlSeconds, 30), 600) * 1000
      await this.database.transaction(async tx => {
        const store = sessionStore(tx)
        await store.query('pruneTransferGrants', [now])
        await store.query('insertTransferGrant', [grantId, subject, streamId, snapshotId, expiresAt])
      })
      return { grantId, snapshotId, streamId, expiresAt: new Date(expiresAt).toISOString() }
    }

    return fail('invalid-input', 'unknown archive action', 400)
  }

  async call(value: unknown, principal?: BusinessPrincipal, caller?: PluginCaller, _callPlugin?: CallBusinessPlugin): Promise<unknown> {
    const outer = object(value)
    const action = str(outer.action, 'action')
    if ((ARCHIVE_PEER_ACTIONS as readonly string[]).includes(action)) {
      if (caller?.componentId !== 'session-management-server') fail('permission-denied', 'archive actions require session-management-server', 403)
      return await this.handleArchivePeer(action, outer)
    }

    if (!principal?.subject) fail('permission-denied', 'authenticated principal required', 403)
    const subject = principal.subject
    const input = action === 'shared-session.content.resolve' || action === 'shared-session.content.upload.resolve' ? object(outer.reference) : outer

    if (action === 'shared-session.content.resolve' || action === 'shared-session.manifest.page.get') {
      const asPage = action === 'shared-session.manifest.page.get'
      if (input.grantId !== undefined) return this.grantedContentObject(input, subject, asPage)
      const ctx = context(input)
      if (!isPersonalSessionScope(ctx.scope)) fail('permission-denied', 'personal session scope required', 403)
      return this.contentObject(ctx, input, subject, asPage)
    }

    const ctx = context(input)
    if (!isPersonalSessionScope(ctx.scope)) fail('permission-denied', 'project session scope is not permitted on data-platform-server', 403)

    if (action === 'shared-session.source.register') return this.receipt(input, ctx, subject, async tx => {
      const streamId = str(input.streamId, 'streamId'); const identity = object(input.identity)
      if (Object.keys(identity).sort().join(',') !== 'adapterId,instanceId,nativeSessionId,workspaceId') fail('invalid-input', 'only public source identifiers are accepted', 400)
      const checkedIdentity = { instanceId: opaque(identity.instanceId, 'instanceId'), nativeSessionId: opaque(identity.nativeSessionId, 'nativeSessionId'), workspaceId: opaque(identity.workspaceId, 'workspaceId'), adapterId: opaque(identity.adapterId, 'adapterId') }
      if (input.continuedFrom !== undefined) {
        const continued = object(input.continuedFrom)
        const snapshot = (await sessionStore(tx).query<{ snapshot: unknown; stream_id: string; source_revision: string; owner_id: string }>('continuation', [str(continued.snapshotId, 'continuedFrom.snapshotId')])).rows[0]
        if (!snapshot || snapshot.owner_id !== subject || canonical(snapshot.snapshot) !== canonical(continued)) fail('permission-denied', 'continuation must reference an owned snapshot', 403)
      }
      await sessionStore(tx).query('register', [streamId, subject, ownerPeer(ctx), JSON.stringify(checkedIdentity), JSON.stringify(input.continuedFrom ?? null)])
      const row = (await sessionStore(tx).query<{ owner_id: string; owner_peer: string; identity: unknown; continued_from: unknown }>('source', [streamId])).rows[0]!
      if (row.owner_id !== subject || row.owner_peer !== ownerPeer(ctx) || canonical(row.identity) !== canonical(checkedIdentity) || input.continuedFrom !== undefined && row.continued_from !== null && canonical(row.continued_from) !== canonical(input.continuedFrom)) fail('revision-conflict', 'source stream identity is immutable')
      if (input.continuedFrom !== undefined && row.continued_from === null) await sessionStore(tx).query('setParent', [streamId, JSON.stringify(input.continuedFrom)])
      if (input.title !== undefined) {
        const title = redactSessionText(str(input.title, 'title', 256)).text
        await sessionStore(tx).query('setTitle', [streamId, title])
      }
      return { streamId, outcome: 'registered' }
    })

    if (action === 'shared-session.bind') return this.receipt(input, ctx, subject, async tx => {
      const streamId = str(input.streamId, 'streamId'); const expected = integer(input.expectedScopeRevision, 'expectedScopeRevision', 0)
      if (ctx.scopeRevision !== expected + 1) fail('invalid-input', 'explicit next scope revision required', 400)
      const identity = (await sessionStore(tx).query<{ identity: SessionSourceIdentity }>('ownedIdentity', [streamId, subject])).rows[0]?.identity
      if (!identity) fail('permission-denied', 'source owner', 403)
      const selection = 'entire-session'
      if (input.selection !== selection) fail('invalid-input', 'binding selection differs from source representation', 400)
      await sessionStore(tx).query('lock', [`shared-session.binding:${ctx.bindingId}`])
      if (expected === 0) await sessionStore(tx).query('bind', [ctx.bindingId, subject, ownerPeer(ctx), canonical(ctx.scope), ctx.scopeRevision, streamId, input.selection])
      else {
        const old = await this.binding(tx, { ...ctx, scopeRevision: expected }, subject, true)
        if (old.stream_id !== streamId) fail('revision-conflict', 'new device/source requires an independent binding')
        await sessionStore(tx).query('rebind', [ctx.bindingId, ctx.scopeRevision])
      }
      const binding = await this.binding(tx, ctx, subject, true)
      if (binding.stream_id !== streamId || binding.selection !== selection) fail('revision-conflict', 'binding source or representation differs')
      return { ...ctx, streamId, ownerId: subject, selection, outcome: 'bound' }
    })

    if (action === 'shared-session.snapshot.prepare') {
      this.capabilities()
      return this.receipt(input, ctx, subject, async tx => {
        await sessionStore(tx).query('lockedBinding', [ctx.bindingId])
        const binding = await this.binding(tx, ctx, subject, true)
        const streamId = str(input.streamId, 'streamId'); const revision = integer(input.sourceRevision, 'sourceRevision'); const root = ref(input.root)
        if (streamId !== binding.stream_id || root.kind !== 'page') fail('invalid-input', 'source/root', 400)
        const raw = object(input.descriptor)
        const identity = (await sessionStore(tx).query<{ identity: SessionSourceIdentity }>('ownedIdentity', [streamId, subject])).rows[0]?.identity
        if (!identity) fail('permission-denied', 'source owner', 403)
        const selection = 'entire-session'
        if (raw.mode !== 'full-stream' || raw.complete !== true || raw.selection !== selection || binding.selection !== selection) fail('invalid-input', 'complete fixed representation required', 400)
        const descriptor: Json = { mode: 'full-stream', format: str(raw.format, 'format'), checkpoint: str(raw.checkpoint, 'checkpoint'), branchId: str(raw.branchId, 'branchId'), selection, complete: true }
        if (raw.representation !== undefined) fail('invalid-input', 'full native snapshot required', 400)
        if (raw.native !== undefined) {
          const native = object(raw.native), source = object(raw.source)
          const ownedIdentity = (await sessionStore(tx).query<{ identity: { nativeSessionId: string; instanceId: string; adapterId?: string } }>('ownedIdentity', [streamId, subject])).rows[0]?.identity
          const nativeFormat = typeof native.format === 'string' && isValidSessionSnapshotFormat(native.format) ? native.format : ''
          const nativeSchemaVersion = Number.isSafeInteger(native.schemaVersion) && Number(native.schemaVersion) >= 1 ? Number(native.schemaVersion) : 0
          if (!ownedIdentity || !nativeFormat || !nativeSchemaVersion || native.sessionId !== ownedIdentity.nativeSessionId || native.checkpoint !== descriptor.checkpoint || native.completeness !== 'saved-native-state' || native.history !== 'current-saved-branch' || source.deviceId !== ownedIdentity.instanceId) fail('invalid-input', 'native metadata does not identify this source', 400)
          const existingFormat = (await sessionStore(tx).query<{ format: string | null }>('nativeFormat', [streamId])).rows[0]?.format
          if (existingFormat && existingFormat !== nativeFormat) fail('revision-conflict', 'native snapshot format is immutable for a stream')
          const cwd = str(source.cwd, 'source.cwd', 8192)
          if (!/^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) fail('invalid-input', 'absolute source cwd required', 400)
          descriptor.native = { format: nativeFormat, schemaVersion: nativeSchemaVersion, sessionId: native.sessionId, checkpoint: native.checkpoint, sha256: digest(native.sha256), bytes: integer(native.bytes, 'native.bytes', 1, 512 * SESSION_BLOCK_BYTES), turnCounter: integer(native.turnCounter, 'native.turnCounter', 0), completeness: 'saved-native-state', history: 'current-saved-branch' }
          descriptor.source = { cwd, deviceId: source.deviceId }
        }
        if (raw.native === undefined && raw.source !== undefined) { const source = object(raw.source); const ownedIdentity = (await sessionStore(tx).query<{ identity: { instanceId: string } }>('ownedIdentity', [streamId, subject])).rows[0]?.identity; if (!ownedIdentity || source.deviceId !== ownedIdentity.instanceId) fail('invalid-input', 'report source device differs', 400); descriptor.source = { cwd: str(source.cwd, 'source.cwd', 8192), deviceId: source.deviceId } }
        if (raw.content !== undefined) { const content = object(raw.content); descriptor.content = { sha256: digest(content.sha256), sizeBytes: integer(content.sizeBytes, 'content.sizeBytes', 1, 512 * SESSION_BLOCK_BYTES) } }
        await sessionStore(tx).query('addVersion', [streamId, revision, JSON.stringify(root), JSON.stringify(descriptor)])
        const version = (await sessionStore(tx).query<{ root: unknown; descriptor: unknown }>('version', [streamId, revision])).rows[0]!
        if (canonical(version.root) !== canonical(root) || canonical(version.descriptor) !== canonical(descriptor)) fail('revision-conflict', 'same source revision has different immutable content')
        await sessionStore(tx).query('publish', [randomUUID(), ctx.bindingId, ctx.scopeRevision, streamId, revision, JSON.stringify(root), JSON.stringify(descriptor)])
        const publication = (await sessionStore(tx).query<Publication>('findPublication', [ctx.bindingId, ctx.scopeRevision, streamId, revision])).rows[0]!
        await sessionStore(tx).query('reserve', [ctx.bindingId, publication.publication_id, revision])
        return { ...ctx, ...this.viewPublication(publication) }
      })
    }

    if (action === 'shared-session.content.upload.resolve') {
      this.capabilities(); await this.binding(this.database, ctx, subject, true)
      const publication = await this.publication(this.database, ctx, input.publicationId); const target = ref(input.object)
      if (publication.state === 'ready') fail('revision-conflict', 'publication already finalized')
      const existing = await this.getObject(this.database, publication.stream_id, target)
      if (!existing) fail('content-missing', 'object must be prepared')
      if (existing.verified) fail('revision-conflict', 'object already verified')
      return { kind: 'upload' as const, key: existing.object_key, sizeBytes: target.sizeBytes, sha256: target.sha256, contentType: 'application/octet-stream', condition: 'none' as const }
    }

    if (action === 'shared-session.object.prepare' || action === 'shared-session.object.verify') {
      this.capabilities()
      await this.binding(this.database, ctx, subject, true)
      const publication = await this.publication(this.database, ctx, input.publicationId); const target = ref(input.object)
      if (publication.state === 'ready') fail('revision-conflict', 'publication already finalized')
      if (action === 'shared-session.object.prepare') {
        if (input.target !== undefined) fail('invalid-input', 'session uploads do not accept a storage target', 400)
        const topMd5 = md5Base64(input.contentMd5Base64)
        const objMd5 = md5Base64(object(input.object).contentMd5Base64)
        if (topMd5 !== undefined && objMd5 !== undefined && topMd5 !== objMd5) fail('invalid-input', 'contentMd5Base64', 400)
        const contentMd5Base64 = topMd5 ?? objMd5
        await sessionStore(this.database).query('registerObject',
          [publication.stream_id, target.sha256, target.sizeBytes, target.kind, `shared/${sha(publication.stream_id)}/${randomUUID()}`])
        const existing = await this.getObject(this.database, publication.stream_id, target)
        if (!existing) fail('content-missing', 'object allocation is unavailable')
        if (existing.verified) return { state: 'verified', object: target }
        if (input.direct !== false) {
          const ticket = await this.storage.createUploadAccess({
            key: existing.object_key,
            sizeBytes: target.sizeBytes,
            contentType: 'application/octet-stream',
            expiresInSeconds: Math.min(120, this.storage.limits.maxAccessTtlSeconds),
            ...(contentMd5Base64 !== undefined ? { contentMd5Base64 } : {}),
          })
          if (ticket.condition !== undefined) fail('unsupported-capability', 'ordinary snapshot upload returned an unexpected condition', 503)
          return { state: 'upload', object: target, ticket }
        }
        return { state: 'upload', object: target }
      }
      const existing = await this.getObject(this.database, publication.stream_id, target)
      if (!existing) fail('content-missing', 'object must be prepared')
      if (existing.verified) return { state: 'verified', object: target }
      const key = existing.object_key
      const stat = await this.storage.stat({ key })
      if (!stat.found) fail('content-missing', 'object upload incomplete')
      if (stat.sizeBytes !== target.sizeBytes || !stat.changeTag) fail('digest-mismatch', 'object length or change tag')
      let manifest: SessionManifestPage | undefined
      if (target.kind === 'page') {
        const ticket = await this.storage.createDownloadAccess({ key, expiresInSeconds: Math.min(120, this.storage.limits.maxAccessTtlSeconds), condition: { kind: 'match-change-tag', changeTag: stat.changeTag } })
        if (ticket.condition?.kind !== 'match-change-tag' || ticket.condition.changeTag !== stat.changeTag) fail('unsupported-capability', 'provider did not bind conditional read', 503)
        const response = await this.fetchObject(ticket.url, { headers: { ...ticket.headers }, signal: AbortSignal.timeout(20_000) })
        if (!ticket.successStatuses.includes(response.status)) { await response.body?.cancel(); fail('content-missing', `object read status ${response.status}`) }
        const bytes = await boundedBytes(response, target.sizeBytes)
        if (sha(bytes) !== target.sha256) fail('digest-mismatch', 'server SHA-256 differs')
        try { manifest = page(JSON.parse(Buffer.from(bytes).toString('utf8'))) } catch (error) { if (error instanceof SharedSessionError) throw error; fail('invalid-input', 'invalid manifest JSON', 400) }
      }
      await this.database.transaction(async tx => {
        await this.binding(tx, ctx, subject, true)
        if (manifest) {
          const rows = await sessionStore(tx).query<ObjectRow>('objects', [publication.stream_id, manifest.children.map(child => child.sha256)])
          const stored = new Map(rows.rows.map(row => [row.sha256, row]))
          for (const child of manifest.children) {
            const row = stored.get(child.sha256)
            if (!row?.verified || row.kind !== child.kind || row.size_bytes !== child.sizeBytes || child.kind === 'page' && row.level !== manifest.level - 1) fail('publication-pending', 'manifest child is not verified at the expected level')
          }
          await sessionStore(tx).query('edges', [publication.stream_id, target.sha256, manifest.children.map(child => child.sha256)])
        }
        const verified = await sessionStore(tx).query('verify', [publication.stream_id, target.sha256, stat.changeTag, JSON.stringify(manifest ?? null), manifest?.level ?? null, key])
        if (!verified.rowCount) fail('revision-conflict', 'session object allocation changed during verification')
      })
      return { state: 'verified', object: target }
    }

    if (action === 'shared-session.snapshot.finalize') {
      return await this.receipt(input, ctx, subject, async tx => {
        await sessionStore(tx).query('lockedBinding', [ctx.bindingId])
        await this.binding(tx, ctx, subject, true)
        const publication = await this.publication(tx, ctx, input.publicationId)
        if (!(await this.getObject(tx, publication.stream_id, publication.root))?.verified) fail('publication-pending', 'root and required subtree must be verified')
        const snapshot = this.snapshot(publication)
        await sessionStore(tx).query('snapshotCommit', [snapshot.snapshotId, ctx.bindingId, ctx.scopeRevision, snapshot.streamId, snapshot.sourceRevision, snapshot.root.sha256, JSON.stringify(snapshot)])
        await sessionStore(tx).query('ready', [publication.publication_id])
        await sessionStore(tx).query('advance', [ctx.bindingId, snapshot.snapshotId, snapshot.sourceRevision, ctx.scopeRevision])
        await sessionStore(tx).query('clearReservation', [ctx.bindingId, publication.publication_id])
        return { outcome: 'ready', snapshotRef: snapshot, association: 'pending', operationId: input.operationId }
      })
    }

    if (action === 'shared-session.snapshot.status') {
      await this.binding(this.database, ctx, subject, false)
      return { ...ctx, ...this.viewPublication(await this.publication(this.database, ctx, input.publicationId)) }
    }

    if (action === 'shared-session.operation.get') {
      const row = (await sessionStore(this.database).query<{ result: unknown }>('operation', [subject, ownerPeer(ctx), str(input.operationId, 'operationId'), ctx.bindingId, canonical(ctx.scope)])).rows[0]
      if (!row) fail('not-found', 'operation', 404)
      return { operationId: input.operationId, state: 'committed', result: row.result }
    }

    if (action === 'shared-session.binding.get') {
      const binding = await this.binding(this.database, ctx, subject, true)
      const ready = binding.latest_snapshot_id
        ? (await sessionStore(this.database).query<{ snapshot: SharedSnapshotRef }>('snapshot', [binding.latest_snapshot_id])).rows[0]?.snapshot
        : undefined
      const pending = binding.pending_publication_id ? await this.publication(this.database, ctx, binding.pending_publication_id) : undefined
      return { ...ctx, streamId: binding.stream_id, ownerId: binding.owner_id, selection: binding.selection, ...(ready ? { latestReadySnapshotRef: ready } : {}), ...(pending ? { pendingPublication: { ...ctx, ...this.viewPublication(pending) } } : {}) }
    }

    return fail('invalid-input', 'unknown shared-session action', 400)
  }
}
