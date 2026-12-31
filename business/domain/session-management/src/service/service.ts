// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import type { BusinessPrincipal, CallBusinessPlugin, PluginCaller, PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import {
  isPersonalSessionScope,
  isProjectSessionScope,
  PROJECT_SESSION_OWNER,
  SharedSessionError,
  type DerivedSessionIdentity,
  type ProjectSessionReference,
  type ProjectSessionReferences,
  type ProjectSessionTaskLinkRef,
  type SessionLineageChild,
  type SessionLineageParent,
  type SessionSelection,
  type SessionSourceIdentity,
  type SessionStorageContext as SharedSessionContext,
  type SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'
import {
  archiveSnapshotGet,
  archiveSourceGet,
  archiveTextVersionResolve,
  archiveTransferGrant,
  type ArchiveSourceResult,
} from './archive-peer.js'
import { migrateSessionManagement } from './schema.js'
import { normalizeTimestampParam, recordSnapshotGrant, sessionManagementStore } from './store.js'
import {
  handleIndexUpsert,
  handlePendingTaskLinkRegister,
  handlePersonalSessionGet,
  handlePersonalSessionTextRead,
  handleProjectDomainSet,
  handleProjectDomainStats,
  handleProjectQuery,
  handleProjectTextRead,
  handleReferencesForTask,
  handleReferenceUpdateTaskMeta,
  handleTaskLinksBatch,
  parseTaskMeta,
  recomputeBindingTaskDomains,
  reconcilePendingTaskLinks,
  textAvailability,
  toTaskLinkRef,
  type SessionIndexRow,
  type TaskRefRow,
  type UnifiedHelpers,
} from './unified.js'
import { normalizeCanonicalAdapterId, redactSessionText } from '../redact.js'

type Json = Record<string, unknown>
type Db = PluginDatabaseTransaction

interface Binding {
  binding_id: string
  owner_id: string
  owner_peer: string
  scope: unknown
  scope_revision: string
  stream_id: string
  selection: SessionSelection
  latest_snapshot_id: string | null
  latest_source_revision: string
  claimed_at: Date | null
  revoked_at: Date | null
  revoked_by: string | null
  domain_key?: string | null
  related_domain_keys?: string[] | null
  attribution_source?: string | null
}

interface LineageNode {
  node_id: string
  owner_id: string
  owner_peer: string
  adapter_id: string
  instance_id: string
  native_session_id: string
  created_at: Date
}

interface DerivationRow {
  derivation_id: string
  parent_snapshot_id: string
  parent_stream_id: string
  parent_source_revision: string
  child_node_id: string
  request_id: string | null
  origin: 'import' | 'stream-register'
  created_at: Date
}

function fail(code: ConstructorParameters<typeof SharedSessionError>[0], message: string, status?: number): never {
  throw new SharedSessionError(code, message, status)
}

const object = (value: unknown): Json => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('invalid-input', 'object required', 400)
  return value as Json
}
const str = (value: unknown, name: string, max = 256): string => {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) fail('invalid-input', name, 400)
  return value
}
const opaque = (value: unknown, name: string): string => {
  const id = str(value, name)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id)) fail('invalid-input', `${name} must be an opaque identifier`, 400)
  return id
}
const integer = (value: unknown, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): number => {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) fail('invalid-input', name, 400)
  return Number(value)
}
const digest = (value: unknown): string => {
  const result = str(value, 'sha256', 64)
  if (!/^[a-f0-9]{64}$/.test(result)) fail('invalid-input', 'sha256', 400)
  return result
}
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item)
const sha = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
const contributionId = (projectId: string, streamId: string): string => `session-${sha(JSON.stringify([projectId, streamId])).slice(0, 32)}`

function context(input: Json): SharedSessionContext {
  const raw = object(input.scope)
  const keys = Object.keys(raw).sort().join(',')
  if (raw.kind === 'project-session' && keys === 'kind,projectId') {
    return {
      scope: { kind: 'project-session', projectId: opaque(raw.projectId, 'projectId') },
      bindingId: opaque(input.bindingId, 'bindingId'),
      scopeRevision: integer(input.scopeRevision, 'scopeRevision'),
    }
  }
  if (raw.kind === 'personal-session' && keys === 'kind,sessionSpaceId') {
    return {
      scope: { kind: 'personal-session', sessionSpaceId: opaque(raw.sessionSpaceId, 'sessionSpaceId') },
      bindingId: opaque(input.bindingId, 'bindingId'),
      scopeRevision: integer(input.scopeRevision, 'scopeRevision'),
    }
  }
  fail('invalid-input', 'exact session scope required', 400)
}

const ownerPeer = (_ctx: SharedSessionContext) => PROJECT_SESSION_OWNER

const checkedChild = (value: unknown): DerivedSessionIdentity => {
  const child = object(value)
  if (Object.keys(child).sort().join(',') !== 'adapterId,instanceId,nativeSessionId') {
    fail('invalid-input', 'exact derived session identity required', 400)
  }
  return {
    adapterId: opaque(child.adapterId, 'adapterId'),
    instanceId: opaque(child.instanceId, 'instanceId'),
    nativeSessionId: opaque(child.nativeSessionId, 'nativeSessionId'),
  }
}

const lineageChild = (row: DerivationRow & { adapter_id: string; instance_id: string; native_session_id: string }): SessionLineageChild => ({
  nodeId: row.child_node_id,
  adapterId: row.adapter_id,
  instanceId: row.instance_id,
  nativeSessionId: row.native_session_id,
  requestId: row.request_id,
  origin: row.origin,
  recordedAt: new Date(row.created_at).toISOString(),
})

const lineageParent = (row: Pick<DerivationRow, 'parent_snapshot_id' | 'parent_stream_id' | 'parent_source_revision'>): SessionLineageParent => ({
  snapshotId: row.parent_snapshot_id,
  streamId: row.parent_stream_id,
  sourceRevision: Number(row.parent_source_revision),
  ...(row.parent_snapshot_id.startsWith('text-version:') ? { textVersion: row.parent_snapshot_id.slice('text-version:'.length) } : {}),
})

export class SessionManagementService {
  constructor(
    private readonly database: PluginDatabase,
    private readonly hasPeerPlugin?: (componentId: string) => boolean,
  ) {}

  async initialize(): Promise<void> {
    await migrateSessionManagement(this.database)
  }

  async counts(): Promise<Record<string, number>> {
    const row = (await sessionManagementStore(this.database).query<Record<string, string | number>>('counts')).rows[0] ?? {}
    return {
      sessions: Number(row.sessions ?? 0),
      activeBindings: Number(row.active_bindings ?? 0),
      grantedSnapshots: Number(row.granted_snapshots ?? 0),
      activeReferences: Number(row.active_references ?? 0),
      pendingTaskLinks: Number(row.pending_task_links ?? 0),
      derivations: Number(row.derivations ?? 0),
    }
  }

  private async binding(db: Db, ctx: SharedSessionContext, subject: string, mutation: boolean, fence = true): Promise<Binding> {
    const row = (await sessionManagementStore(db).query<Binding>('binding', [ctx.bindingId])).rows[0]
    if (!row || row.owner_peer !== ownerPeer(ctx) || canonical(row.scope) !== canonical(ctx.scope) || (mutation || isPersonalSessionScope(ctx.scope)) && row.owner_id !== subject) {
      fail('permission-denied', 'binding outside authorized scope', 403)
    }
    if (isProjectSessionScope(ctx.scope) && row.revoked_at) fail('not-found', 'project session', 404)
    if (fence && Number(row.scope_revision) !== ctx.scopeRevision) fail('revision-conflict', 'binding scope changed')
    return row
  }

  private async projectAccess(projectId: string, subject: string, callPlugin?: CallBusinessPlugin): Promise<{ manage: boolean }> {
    if (!callPlugin) fail('permission-denied', 'project access service required', 403)
    const access = object(await callPlugin('project-management-server', { action: 'project.access.resolve', projectId }))
    const permissions = access.permissions
    if (access.subject !== subject || access.projectId !== projectId || access.access !== 'member' || !permissions || typeof permissions !== 'object' || typeof (permissions as Json).manage !== 'boolean') {
      fail('permission-denied', 'project membership required', 403)
    }
    return { manage: (permissions as Json).manage === true }
  }

  private async claim(projectId: string, sessionId: string, db: Db = this.database): Promise<Binding> {
    const row = (await sessionManagementStore(db).query<Binding>('active', [sessionId, PROJECT_SESSION_OWNER, JSON.stringify({ kind: 'project-session', projectId })])).rows[0]
    if (!row) fail('not-found', 'project session', 404)
    return row
  }

  private async ensureIndexRow(tx: Db, streamId: string, src: ArchiveSourceResult): Promise<void> {
    await sessionManagementStore(tx).query('ensureSessionIndex', [
      streamId,
      src.ownerId!,
      src.ownerPeer ?? PROJECT_SESSION_OWNER,
      JSON.stringify(src.identity!),
      src.title ?? null,
      normalizeTimestampParam(tx, src.createdAt),
      src.textVersion ?? null,
      src.textRevision ?? null,
      src.syncedMs ?? null,
    ])
  }

  private async peekReceipt<T>(input: Json, ctx: SharedSessionContext, subject: string): Promise<{ hit: true; result: T } | { hit: false }> {
    const id = str(input.operationId, 'operationId')
    const requestDigest = sha(canonical(input))
    const old = (await sessionManagementStore(this.database).query<{ request_digest: string; result: T }>('receipt', [subject, ownerPeer(ctx), id])).rows[0]
    if (!old) return { hit: false }
    if (old.request_digest !== requestDigest) fail('operation-conflict', 'operationId reused with different input')
    return { hit: true, result: old.result }
  }

  private async receipt<T>(input: Json, ctx: SharedSessionContext, subject: string, body: (tx: Db) => Promise<T>): Promise<T> {
    const id = str(input.operationId, 'operationId')
    const requestDigest = sha(canonical(input))
    return this.database.transaction(async tx => {
      await sessionManagementStore(tx).query('lock', [`shared-session:${subject}:${id}`])
      const old = (await sessionManagementStore(tx).query<{ request_digest: string; result: T }>('receipt', [subject, ownerPeer(ctx), id])).rows[0]
      if (old) {
        if (old.request_digest !== requestDigest) fail('operation-conflict', 'operationId reused with different input')
        return old.result
      }
      const result = await body(tx)
      await sessionManagementStore(tx).query('saveReceipt', [subject, ownerPeer(ctx), id, ctx.bindingId, canonical(ctx.scope), requestDigest, JSON.stringify(result)])
      return result
    })
  }

  private async recordDerivation(
    db: Db,
    input: {
      ownerId: string
      ownerPeer: string
      parent: SessionLineageParent
      parentNativeSessionId: string | undefined
      child: DerivedSessionIdentity
      requestId: string | null
      origin: 'import' | 'stream-register'
      scope: unknown
      bindingId: string
    },
  ): Promise<SessionLineageChild> {
    if (!input.parentNativeSessionId || input.parentNativeSessionId === input.child.nativeSessionId) {
      fail('revision-conflict', 'fork requires a new native session identity')
    }
    const store = sessionManagementStore(db)
    await store.query('addNode', [randomUUID(), input.ownerId, input.ownerPeer, input.child.adapterId, input.child.instanceId, input.child.nativeSessionId])
    const node = (await store.query<LineageNode>('node', [input.ownerId, input.ownerPeer, input.child.adapterId, input.child.instanceId, input.child.nativeSessionId])).rows[0]
    if (!node) fail('revision-conflict', 'derived session identity cannot be recorded')
    await store.query('derive', [randomUUID(), input.ownerId, input.ownerPeer, input.parent.snapshotId, input.parent.streamId, input.parent.sourceRevision, node.node_id, input.requestId, input.origin, canonical(input.scope), input.bindingId])
    const edge = (await store.query<DerivationRow>('derivation', [node.node_id])).rows[0]
    if (!edge) fail('revision-conflict', 'derived session edge cannot be recorded')
    if (edge.parent_snapshot_id !== input.parent.snapshotId || edge.parent_stream_id !== input.parent.streamId || Number(edge.parent_source_revision) !== input.parent.sourceRevision) {
      fail('revision-conflict', 'derived session already belongs to another snapshot')
    }
    return lineageChild({ ...edge, adapter_id: node.adapter_id, instance_id: node.instance_id, native_session_id: node.native_session_id })
  }

  private async authorizeSnapshot(
    ctx: SharedSessionContext,
    snapshotId: string,
    subject: string,
    callPlugin?: CallBusinessPlugin,
  ): Promise<{ snapshot: SharedSnapshotRef; contributorId?: string }> {
    if (isProjectSessionScope(ctx.scope)) {
      await this.projectAccess(ctx.scope.projectId, subject, callPlugin)
      const binding = await this.binding(this.database, ctx, subject, false, true)
      const row = (await sessionManagementStore(this.database).query<{ snapshot: SharedSnapshotRef }>('projectSnapshot', [snapshotId, binding.stream_id, ctx.bindingId])).rows[0]
      if (!row) fail('not-found', 'snapshot', 404)
      return { snapshot: row.snapshot, contributorId: binding.owner_id }
    }
    const res = await archiveSnapshotGet(callPlugin, {
      snapshotId,
      bindingId: ctx.bindingId,
      scopeRevision: ctx.scopeRevision,
    })
    if (!res.found || !res.snapshot) {
      if (res.ownerId && res.ownerId !== subject) fail('permission-denied', 'binding outside authorized scope', 403)
      fail('not-found', 'snapshot', 404)
    }
    if (res.ownerId !== subject) fail('permission-denied', 'binding outside authorized scope', 403)
    if (res.scope !== undefined && canonical(res.scope) !== canonical(ctx.scope)) {
      fail('permission-denied', 'binding outside authorized scope', 403)
    }
    return { snapshot: res.snapshot, contributorId: res.ownerId }
  }

  private async projectClaim(input: Json, subject: string, callPlugin?: CallBusinessPlugin): Promise<unknown> {
    const projectId = opaque(input.projectId, 'projectId')
    await this.projectAccess(projectId, subject, callPlugin)
    const streamId = opaque(input.streamId, 'streamId')
    const sessionId = contributionId(projectId, streamId)
    if (input.sessionId !== undefined && input.sessionId !== sessionId) {
      fail('invalid-input', 'contribution identity is derived from project and stream', 400)
    }
    const scope = { kind: 'project-session' as const, projectId }
    const src = await archiveSourceGet(callPlugin, { streamId })
    if (!src.found || !src.identity || src.ownerId !== subject) {
      fail('permission-denied', 'only the session owner can contribute it', 403)
    }
    let latestSnapshot: SharedSnapshotRef | undefined
    let latestCreatedAt: string | null | undefined
    if (src.latestSnapshot !== undefined) {
      latestSnapshot = src.latestSnapshot ?? undefined
      latestCreatedAt = src.syncedAt
    } else {
      const snapRes = await archiveSnapshotGet(callPlugin, { streamId })
      if (snapRes.found && snapRes.snapshot) {
        latestSnapshot = snapRes.snapshot
        latestCreatedAt = snapRes.createdAt
      }
    }
    const normAdapter = normalizeCanonicalAdapterId(src.identity.adapterId)
    return await this.database.transaction(async tx => {
      const store = sessionManagementStore(tx)
      await store.query('lock', [`pending-task-link:${subject}:${normAdapter}:${src.identity!.nativeSessionId}:${projectId}`])
      await store.query('lock', [`project-session.stream:${streamId}`])
      await this.ensureIndexRow(tx, streamId, src)
      const active = (await store.query<Binding>('claims', [streamId, PROJECT_SESSION_OWNER])).rows
      if (active.some(row => canonical(row.scope) !== canonical(scope))) {
        fail('revision-conflict', 'session is contributed to another project')
      }
      const existing = (await store.query<Binding>('lockedBinding', [sessionId])).rows[0]
      await store.query('lock', [`project-session.claim:${projectId}:${sessionId}`])
      if (active.some(row => row.binding_id !== sessionId)) {
        fail('revision-conflict', 'session is contributed to another project')
      }
      if (existing && (existing.owner_id !== subject || existing.stream_id !== streamId || existing.owner_peer !== PROJECT_SESSION_OWNER || canonical(existing.scope) !== canonical(scope))) {
        fail('revision-conflict', 'contribution identity belongs to another pointer')
      }
      await store.query('claim', [
        sessionId,
        subject,
        PROJECT_SESSION_OWNER,
        canonical(scope),
        streamId,
        latestSnapshot?.snapshotId ?? null,
        latestSnapshot?.sourceRevision ?? 0,
      ])
      if (latestSnapshot) {
        await recordSnapshotGrant(tx, streamId, 'explicit:' + latestSnapshot.snapshotId, {
          bindingId: sessionId,
          snapshotId: latestSnapshot.snapshotId,
          sourceRevision: latestSnapshot.sourceRevision,
          rootSha: latestSnapshot.root.sha256,
          snapshot: latestSnapshot,
          createdAt: latestCreatedAt,
        })
      }
      await reconcilePendingTaskLinks(tx, subject, src.identity!.adapterId, src.identity!.nativeSessionId, projectId, sessionId)
      return {
        sessionId,
        projectId,
        scope,
        bindingId: sessionId,
        scopeRevision: 1,
        streamId,
        ...(latestSnapshot ? { latestReadySnapshotRef: latestSnapshot } : {}),
      }
    })
  }

  private async projectSnapshotGrant(input: Json, subject: string, callPlugin?: CallBusinessPlugin): Promise<unknown> {
    const streamId = opaque(input.streamId, 'streamId')
    const snapshotId = str(input.snapshotId, 'snapshotId')
    const captureKey = input.captureKey === undefined ? undefined : digest(input.captureKey)
    const explicitProjectId = input.explicitProjectId === undefined ? undefined : opaque(input.explicitProjectId, 'explicitProjectId')

    const snapRes = await archiveSnapshotGet(callPlugin, { snapshotId })
    if (!snapRes.found || !snapRes.snapshot) fail('not-found', 'snapshot', 404)
    if (snapRes.ownerId !== subject) fail('permission-denied', 'only the snapshot owner can grant it', 403)
    if (snapRes.snapshot.streamId !== streamId) fail('invalid-input', 'snapshot does not belong to stream', 400)

    const existingIndex = (await sessionManagementStore(this.database).query<SessionIndexRow>('sessionIndex', [streamId])).rows[0]
    let fetchedSource: ArchiveSourceResult | undefined
    if (!existingIndex) {
      const src = await archiveSourceGet(callPlugin, { streamId })
      if (!src.found || !src.identity) fail('not-found', 'source stream', 404)
      if (src.ownerId !== subject) fail('permission-denied', 'only the session owner can grant snapshots', 403)
      fetchedSource = src
    }

    return await this.database.transaction(async tx => {
      const store = sessionManagementStore(tx)
      await store.query('lock', [`project-session.stream:${streamId}`])
      if (fetchedSource) await this.ensureIndexRow(tx, streamId, fetchedSource)

      let bindingId: string | undefined
      if (explicitProjectId !== undefined) {
        const candidateId = contributionId(explicitProjectId, streamId)
        await store.query('lock', [`project-session.claim:${explicitProjectId}:${candidateId}`])
        const active = (await store.query<Binding>('active', [
          candidateId,
          PROJECT_SESSION_OWNER,
          canonical({ kind: 'project-session', projectId: explicitProjectId }),
        ])).rows[0]
        if (active?.owner_id === subject) bindingId = candidateId
      } else if (captureKey === undefined) {
        const activeClaims = (await store.query<Binding>('claims', [streamId, PROJECT_SESSION_OWNER])).rows
        const owned = activeClaims.find(row => row.owner_id === subject)
        if (owned) {
          const scopeObj = owned.scope as { projectId?: string }
          if (scopeObj?.projectId) await store.query('lock', [`project-session.claim:${scopeObj.projectId}:${owned.binding_id}`])
          bindingId = owned.binding_id
        }
      }

      const grantKey = captureKey ?? `explicit:${snapshotId}`
      const confirmed = await recordSnapshotGrant(tx, streamId, grantKey, {
        ...(bindingId ? { bindingId } : {}),
        snapshotId,
        sourceRevision: snapRes.snapshot!.sourceRevision,
        rootSha: snapRes.snapshot!.root.sha256,
        snapshot: snapRes.snapshot!,
        createdAt: snapRes.createdAt,
      })
      return {
        granted: Boolean(confirmed),
        streamId,
        snapshotId,
        ...(confirmed ? { bindingId: confirmed.binding_id, sourceRevision: Number(confirmed.source_revision) } : {}),
      }
    })
  }

  private async projectReferences(projectId: string, sessionId: string, db: Db = this.database): Promise<ProjectSessionReferences> {
    const scope = { kind: 'project-session' as const, projectId }
    const root = await this.claim(projectId, sessionId, db)
    const source = (await sessionManagementStore(db).query<{ title: string | null }>('title', [root.stream_id])).rows[0]
    const derived = async (streamId: string, depth: number): Promise<ProjectSessionReference[]> => {
      const rows = (await sessionManagementStore(db).query<{ session_id: string; owner_id: string; title: string | null; created_at: Date }>('dependentSessions', [streamId, canonical(scope), PROJECT_SESSION_OWNER])).rows
      const out: ProjectSessionReference[] = []
      for (const row of rows) {
        const child = await this.claim(projectId, row.session_id, db)
        out.push({
          kind: 'derived',
          sessionId: row.session_id,
          ...(row.title ? { title: row.title } : {}),
          contributorId: row.owner_id,
          createdAt: new Date(row.created_at).toISOString(),
          references: depth < 16 ? await derived(child.stream_id, depth + 1) : [],
        })
      }
      return out
    }
    const references = await derived(root.stream_id, 0)
    const links = (await sessionManagementStore(db).query<{ label: string; task_id: string | null; node_id: string | null; link_id: string | null; created_by: string; created_at: Date }>('references', [projectId, sessionId])).rows
    for (const link of links) {
      references.push({
        kind: 'task-link',
        label: link.label,
        ...(link.task_id ? { taskId: link.task_id } : {}),
        ...(link.node_id ? { nodeId: link.node_id } : {}),
        ...(link.link_id ? { linkId: link.link_id } : {}),
        contributorId: link.created_by,
        createdAt: new Date(link.created_at).toISOString(),
        references: [],
      })
    }
    return { sessionId, ...(source?.title ? { title: source.title } : {}), references, revocable: references.length === 0 }
  }

  private async projectRevoke(input: Json, subject: string, callPlugin?: CallBusinessPlugin): Promise<unknown> {
    const projectId = opaque(input.projectId, 'projectId')
    const access = await this.projectAccess(projectId, subject, callPlugin)
    const sessionId = opaque(input.sessionId, 'sessionId')
    const outcome = await this.database.transaction(async tx => {
      await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${sessionId}`])
      const root = await this.claim(projectId, sessionId, tx)
      if (root.owner_id !== subject && !access.manage) {
        fail('permission-denied', 'only the contributor or the project business owner can revoke', 403)
      }
      const references = await this.projectReferences(projectId, sessionId, tx)
      if (!references.revocable) return { revoked: false as const, references }
      const revokedRow = (await sessionManagementStore(tx).query<{ revoked_at: Date }>('revoke', [sessionId, subject])).rows[0]
      await sessionManagementStore(tx).query('clearGrants', [sessionId])
      const revokedAt = revokedRow ? new Date(revokedRow.revoked_at).toISOString() : new Date().toISOString()
      return { revoked: true as const, revokedAt, references }
    })
    if (outcome.revoked) {
      return { revoked: true, revokedAt: outcome.revokedAt, references: outcome.references }
    }
    return { revoked: false, references: outcome.references }
  }

  async referenceAdd(input: Json, caller?: PluginCaller): Promise<unknown> {
    if (caller?.componentId !== 'team-collaboration-server') {
      fail('permission-denied', 'task link references are registered by the collaboration service', 403)
    }
    const projectId = opaque(input.projectId, 'projectId')
    const sessionId = opaque(input.sessionId, 'sessionId')
    const referenceId = opaque(input.referenceId, 'referenceId')
    const taskId = input.taskId === undefined ? null : opaque(input.taskId, 'taskId')
    const nodeId = input.nodeId === undefined ? null : opaque(input.nodeId, 'nodeId')
    const roundId = input.roundId === undefined || input.roundId === null ? null : opaque(input.roundId, 'roundId')
    const linkId = input.linkId === undefined ? null : opaque(input.linkId, 'linkId')
    const taskMeta = parseTaskMeta(input.taskMeta)
    return await this.database.transaction(async tx => {
      if (linkId) await sessionManagementStore(tx).query('lock', [`project-session.link:${linkId}`])
      await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${sessionId}`])
      if (linkId) {
        const byLink = (await sessionManagementStore(tx).query<{
          reference_id: string
          project_id: string
          session_id: string
          task_id: string | null
          node_id: string | null
          round_id: string | null
          created_at: Date
          removed_at: Date | null
        }>('referenceByLinkId', [linkId])).rows[0]
        if (byLink) {
          if (byLink.project_id !== projectId || (byLink.task_id ?? null) !== taskId || (byLink.node_id ?? null) !== nodeId) {
            fail('revision-conflict', 'session association belongs to another task scope', 409)
          }
          if (byLink.removed_at || byLink.session_id !== sessionId || (byLink.round_id ?? null) !== roundId) {
            fail('revision-conflict', 'session association identity changed', 409)
          }
          return {
            referenceId: byLink.reference_id,
            outcome: 'existing',
            sessionId: byLink.session_id,
            roundId: byLink.round_id ?? null,
            linkId,
            createdAt: new Date(byLink.created_at).toISOString(),
          }
        }
      }
      await this.claim(projectId, sessionId, tx)
      const active = (await sessionManagementStore(tx).query<{ created_at: Date; removed_at: Date | null }>('reference', [referenceId])).rows[0]
      await sessionManagementStore(tx).query('link', [
        referenceId,
        projectId,
        sessionId,
        str(input.label, 'label'),
        taskId,
        nodeId,
        roundId,
        linkId,
        str(input.createdBy, 'createdBy'),
        taskMeta?.taskTitle ?? null,
        taskMeta?.displayKey ?? null,
        taskMeta?.nodeTitle ?? null,
        taskMeta?.primaryDomain ?? null,
        JSON.stringify(taskMeta?.relatedDomains ?? []),
      ])
      await recomputeBindingTaskDomains(tx, projectId, sessionId)
      const outcome = active && !active.removed_at ? 'existing' : 'registered'
      if (!linkId) return { referenceId, outcome }
      const saved = (await sessionManagementStore(tx).query<{ created_at: Date }>('reference', [referenceId])).rows[0]
      return {
        referenceId,
        outcome,
        sessionId,
        roundId,
        linkId,
        createdAt: new Date(saved?.created_at ?? Date.now()).toISOString(),
      }
    })
  }

  async referenceRemove(input: Json, caller?: PluginCaller): Promise<unknown> {
    if (caller?.componentId !== 'team-collaboration-server') {
      fail('permission-denied', 'task link references are registered by the collaboration service', 403)
    }
    const projectId = opaque(input.projectId, 'projectId')
    const linkId = input.linkId === undefined ? undefined : opaque(input.linkId, 'linkId')
    if (linkId) {
      const taskId = opaque(input.taskId, 'taskId')
      const nodeId = input.nodeId === undefined || input.nodeId === null ? null : opaque(input.nodeId, 'nodeId')
      return await this.database.transaction(async tx => {
        await sessionManagementStore(tx).query('lock', [`project-session.link:${linkId}`])
        const row = (await sessionManagementStore(tx).query<{
          reference_id: string
          project_id: string
          session_id: string
          task_id: string | null
          node_id: string | null
          round_id: string | null
          created_at: Date
        }>('referenceByLinkId', [linkId])).rows[0]
        if (!row) fail('not-found', 'project session association not found', 404)
        if (row.project_id !== projectId || (row.task_id ?? null) !== taskId || (row.node_id ?? null) !== nodeId) {
          fail('revision-conflict', 'session association belongs to another task scope', 409)
        }
        await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${row.session_id}`])
        await sessionManagementStore(tx).query('unlink', [row.reference_id, projectId])
        await recomputeBindingTaskDomains(tx, projectId, row.session_id)
        return {
          referenceId: row.reference_id,
          sessionId: row.session_id,
          roundId: row.round_id ?? null,
          linkId,
          createdAt: new Date(row.created_at).toISOString(),
          outcome: 'removed',
        }
      })
    }
    const referenceId = opaque(input.referenceId, 'referenceId')
    await this.database.transaction(async tx => {
      const refRow = (await sessionManagementStore(tx).query<{ session_id: string }>('referenceSession', [referenceId, projectId])).rows[0]
      if (refRow?.session_id) {
        await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${refRow.session_id}`])
      }
      await sessionManagementStore(tx).query('unlink', [referenceId, projectId])
      if (refRow?.session_id) {
        await recomputeBindingTaskDomains(tx, projectId, refRow.session_id)
      }
    })
    return { referenceId: input.referenceId, outcome: 'removed' }
  }

  private async projectDirectory(input: Json, subject: string, callPlugin?: CallBusinessPlugin): Promise<unknown> {
    const projectId = opaque(input.projectId, 'projectId')
    await this.projectAccess(projectId, subject, callPlugin)
    const scope = { kind: 'project-session', projectId }
    if (input.action === 'project-session.revoke') return await this.projectRevoke(input, subject, callPlugin)
    if (input.action === 'project-session.references.get') return await this.projectReferences(projectId, opaque(input.sessionId, 'sessionId'))
    if (input.action === 'project-session.children.get') {
      const root = await this.claim(projectId, opaque(input.sessionId, 'sessionId'))
      const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 100)
      const after = input.after === undefined ? '' : opaque(input.after, 'after')
      const rows = (await sessionManagementStore(this.database).query<DerivationRow & { adapter_id: string; instance_id: string; native_session_id: string; session_id: string | null }>('children', [root.stream_id, PROJECT_SESSION_OWNER, canonical(scope), after, limit + 1])).rows
      return {
        children: rows.slice(0, limit).map(row => ({
          ...lineageChild(row),
          parentSourceRevision: Number(row.parent_source_revision),
          ...(row.session_id ? { sessionId: row.session_id } : {}),
        })),
        ...(rows.length > limit ? { next: rows[limit - 1]!.derivation_id } : {}),
      }
    }
    if (input.action === 'project-session.versions.list') {
      const root = await this.claim(projectId, opaque(input.sessionId, 'sessionId'))
      const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 100)
      const before = input.before === undefined ? Number.MAX_SAFE_INTEGER : integer(input.before, 'before')
      const rows = (await sessionManagementStore(this.database).query<{ snapshot: SharedSnapshotRef; created_at: Date }>('versions', [root.stream_id, before, limit + 1, root.binding_id])).rows
      return {
        versions: rows.slice(0, limit).map(row => ({ snapshotRef: row.snapshot, syncedAt: new Date(row.created_at).toISOString() })),
        ...(rows.length > limit ? { next: rows[limit - 1]!.snapshot.sourceRevision } : {}),
      }
    }

    const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 100)
    const afterRaw = input.after === undefined ? '' : opaque(input.after, 'after')
    const sessionId = input.action === 'project-session.get' ? opaque(input.sessionId, 'sessionId') : undefined
    let cursorTs: string | null = null
    let cursorBindingId: string | null = null
    if (afterRaw) {
      if (afterRaw.startsWith('p:')) {
        let decoded: unknown
        try { decoded = JSON.parse(Buffer.from(afterRaw.slice(2), 'base64url').toString('utf8')) }
        catch { fail('invalid-input', 'invalid project session cursor', 400) }
        if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== 1 || typeof decoded[1] !== 'string' || typeof decoded[2] !== 'string' || Number.isNaN(Date.parse(decoded[1]))) {
          fail('invalid-input', 'invalid project session cursor', 400)
        }
        cursorTs = decoded[1]
        cursorBindingId = decoded[2]
      } else {
        fail('invalid-input', 'invalid project session cursor', 400)
      }
    }
    type ProjectRow = Binding & {
      identity: SessionSourceIdentity
      source_title: string | null
      title: string
      cwd: string | null
      touched_files: string[]
      turn_count: number
      latest_preview: string
      meaningful: boolean
      text_version: string | null
      text_revision: string | number | null
      synced_ms: string | number | null
      updated_at: Date | null
      snapshot: SharedSnapshotRef | null
      synced_at: Date | null
      sort_ts_iso: string
    }
    const rows = (await sessionManagementStore(this.database).query<ProjectRow>('projects', [PROJECT_SESSION_OWNER, canonical(scope), sessionId ?? null, cursorTs, cursorBindingId, limit + 1])).rows
    const pageRows = rows.slice(0, limit)
    const includeListEnrichment = !sessionId
    const sessionIds = pageRows.map(row => row.binding_id)
    const streamIds = includeListEnrichment ? pageRows.map(row => row.stream_id) : []
    const [refRows, childRows] = await Promise.all([
      sessionIds.length > 0
        ? sessionManagementStore(this.database).query<TaskRefRow>('links', [projectId, sessionIds])
        : Promise.resolve({ rows: [] as TaskRefRow[] }),
      streamIds.length > 0
        ? sessionManagementStore(this.database).query<{ parent_stream_id: string; cnt: string }>('childCounts', [streamIds, canonical(scope), PROJECT_SESSION_OWNER])
        : Promise.resolve({ rows: [] as Array<{ parent_stream_id: string; cnt: string }> }),
    ])
    const refsBySession = new Map<string, ProjectSessionTaskLinkRef[]>()
    for (const r of refRows.rows) {
      const list = refsBySession.get(r.session_id) ?? []
      list.push(toTaskLinkRef(r))
      refsBySession.set(r.session_id, list)
    }
    const childCountByStream = new Map<string, number>(childRows.rows.map(r => [r.parent_stream_id, Number(r.cnt)]))
    const entries = pageRows.map(row => {
      const taskRefs = refsBySession.get(row.binding_id)
      const childCount = childCountByStream.get(row.stream_id) ?? 0
      const isIndexed = row.updated_at != null
      return {
        sessionId: row.binding_id,
        scope,
        bindingId: row.binding_id,
        scopeRevision: Number(row.scope_revision),
        streamId: row.stream_id,
        ownerId: row.owner_id,
        selection: row.selection,
        identity: row.identity,
        title: (isIndexed && row.title ? row.title : undefined) ?? redactSessionText(row.source_title ?? row.identity.nativeSessionId).text,
        ...(row.claimed_at ? { claimedAt: new Date(row.claimed_at).toISOString() } : {}),
        ...(row.snapshot ? { latestReadySnapshotRef: row.snapshot, syncedAt: new Date(row.synced_at!).toISOString() } : {}),
        ...(taskRefs?.length ? { taskRefs } : {}),
        ...(childCount > 0 ? { childCount } : {}),
        ...(isIndexed ? {
          ...textAvailability(row, row.turn_count),
          turnCount: row.turn_count,
          latestPreview: row.latest_preview,
          touchedFiles: row.touched_files,
          meaningful: row.meaningful || Boolean(row.snapshot) || !!taskRefs?.length,
          ...(row.cwd ? { cwd: row.cwd } : {}),
        } : {}),
        ...(row.domain_key !== undefined ? { domainKey: row.domain_key } : {}),
        ...(Array.isArray(row.related_domain_keys) && row.related_domain_keys.length > 0 ? { relatedDomainKeys: row.related_domain_keys } : {}),
        ...(row.attribution_source ? { attributionSource: row.attribution_source } : {}),
      }
    })
    if (sessionId) {
      if (!entries[0]) fail('not-found', 'project session', 404)
      return entries[0]
    }
    const lastRow = pageRows.at(-1)
    const nextCursor = rows.length > limit && lastRow
      ? `p:${Buffer.from(JSON.stringify([1, lastRow.sort_ts_iso, lastRow.binding_id])).toString('base64url')}`
      : undefined
    return { sessions: entries, ...(nextCursor ? { next: nextCursor } : {}) }
  }

  private async derivationRecord(
    input: Json,
    ctx: SharedSessionContext,
    subject: string,
    callPlugin?: CallBusinessPlugin,
  ): Promise<unknown> {
    const child = checkedChild(input.child)
    const origin: 'import' | 'stream-register' = input.origin === undefined
      ? 'import'
      : (input.origin === 'import' || input.origin === 'stream-register' ? input.origin : fail('invalid-input', 'origin', 400))
    const requestId = origin === 'stream-register'
      ? (input.requestId === undefined || input.requestId === null ? null : str(input.requestId, 'requestId'))
      : str(input.requestId, 'requestId')

    const existingReceipt = await this.peekReceipt<unknown>(input, ctx, subject)
    if (existingReceipt.hit) return existingReceipt.result

    let parent: SessionLineageParent
    let parentNativeSessionId: string | undefined

    if (isProjectSessionScope(ctx.scope)) {
      const claim = await this.binding(this.database, ctx, subject, false)
      const index = (await sessionManagementStore(this.database).query<SessionIndexRow>('sessionIndex', [claim.stream_id])).rows[0]
      parentNativeSessionId = index?.identity.nativeSessionId
      if (input.parentTextVersion !== undefined) {
        if (input.parentSnapshotId !== undefined) fail('invalid-input', 'choose one history source', 400)
        const textVersion = str(input.parentTextVersion, 'parentTextVersion', 80)
        const sourceRevision = await archiveTextVersionResolve(callPlugin, { streamId: claim.stream_id, version: textVersion })
        parent = { textVersion, snapshotId: `text-version:${textVersion}`, streamId: claim.stream_id, sourceRevision }
      } else {
        const parentSnapshotId = str(input.parentSnapshotId, 'parentSnapshotId')
        const granted = (await sessionManagementStore(this.database).query<{ snapshot: SharedSnapshotRef; source_revision: string | number }>('projectSnapshot', [parentSnapshotId, claim.stream_id, ctx.bindingId])).rows[0]
        if (granted) {
          parent = { snapshotId: parentSnapshotId, streamId: claim.stream_id, sourceRevision: Number(granted.source_revision) }
        } else {
          const other = (await sessionManagementStore(this.database).query<{ stream_id: string }>('snapshotStreamById', [parentSnapshotId])).rows[0]
          if (other && other.stream_id !== claim.stream_id) fail('permission-denied', 'fork must remain in the source session', 403)
          fail('not-found', 'parent snapshot', 404)
        }
      }
    } else if (origin === 'stream-register') {
      const parentSnapshotId = str(input.parentSnapshotId, 'parentSnapshotId')
      const snapRes = await archiveSnapshotGet(callPlugin, { snapshotId: parentSnapshotId })
      if (!snapRes.found || !snapRes.snapshot) fail('not-found', 'parent snapshot', 404)
      if (snapRes.ownerId !== subject) fail('permission-denied', 'continuation must reference an owned snapshot', 403)
      parent = { snapshotId: parentSnapshotId, streamId: snapRes.snapshot.streamId, sourceRevision: snapRes.snapshot.sourceRevision }
      const localIndex = (await sessionManagementStore(this.database).query<SessionIndexRow>('sessionIndex', [parent.streamId])).rows[0]
      if (localIndex?.identity.nativeSessionId) {
        parentNativeSessionId = localIndex.identity.nativeSessionId
      } else {
        const parentSource = await archiveSourceGet(callPlugin, { streamId: parent.streamId })
        parentNativeSessionId = parentSource.identity?.nativeSessionId
      }
    } else {
      const src = await archiveSourceGet(callPlugin, { ownerId: subject, idOrNative: ctx.bindingId })
      if (!src.found || src.ownerId !== subject || src.bindingId !== ctx.bindingId || !src.streamId || !src.identity) {
        fail('permission-denied', 'binding outside authorized scope', 403)
      }
      if (!src.scope || canonical(src.scope) !== canonical(ctx.scope)) {
        fail('permission-denied', 'binding outside authorized scope', 403)
      }
      if (Number(src.scopeRevision) !== ctx.scopeRevision) {
        fail('revision-conflict', 'binding scope changed')
      }
      parentNativeSessionId = src.identity.nativeSessionId
      if (input.parentTextVersion !== undefined) {
        if (input.parentSnapshotId !== undefined) fail('invalid-input', 'choose one history source', 400)
        const textVersion = str(input.parentTextVersion, 'parentTextVersion', 80)
        const sourceRevision = await archiveTextVersionResolve(callPlugin, { streamId: src.streamId, version: textVersion })
        parent = { textVersion, snapshotId: `text-version:${textVersion}`, streamId: src.streamId, sourceRevision }
      } else {
        const parentSnapshotId = str(input.parentSnapshotId, 'parentSnapshotId')
        const snapRes = await archiveSnapshotGet(callPlugin, { snapshotId: parentSnapshotId })
        if (!snapRes.found || !snapRes.snapshot) fail('not-found', 'parent snapshot', 404)
        if (snapRes.ownerId !== subject) fail('permission-denied', 'binding outside authorized scope', 403)
        if (snapRes.snapshot.streamId !== src.streamId) fail('permission-denied', 'fork must remain in the source session', 403)
        if (snapRes.snapshot.bindingId !== ctx.bindingId || snapRes.snapshot.scopeRevision !== ctx.scopeRevision) {
          fail('not-found', 'parent snapshot', 404)
        }
        parent = { snapshotId: parentSnapshotId, streamId: snapRes.snapshot.streamId, sourceRevision: snapRes.snapshot.sourceRevision }
      }
    }

    return await this.receipt(input, ctx, subject, async tx => {
      if (isProjectSessionScope(ctx.scope)) {
        await sessionManagementStore(tx).query('lockedBinding', [ctx.bindingId])
        const claim = await this.binding(tx, ctx, subject, false)
        if (claim.stream_id !== parent.streamId) fail('permission-denied', 'fork must remain in the source session', 403)
        if (input.parentTextVersion === undefined) {
          const stillGranted = (await sessionManagementStore(tx).query('projectSnapshot', [parent.snapshotId, claim.stream_id, ctx.bindingId])).rows.length > 0
          if (!stillGranted) fail('not-found', 'parent snapshot', 404)
        }
      }
      const recorded = await this.recordDerivation(tx, {
        ownerId: subject,
        ownerPeer: ownerPeer(ctx),
        parent,
        parentNativeSessionId,
        child,
        requestId,
        origin,
        scope: ctx.scope,
        bindingId: ctx.bindingId,
      })
      return {
        child: {
          nodeId: recorded.nodeId,
          adapterId: recorded.adapterId,
          instanceId: recorded.instanceId,
          nativeSessionId: recorded.nativeSessionId,
        },
        parent,
        requestId,
        origin: recorded.origin,
        recordedAt: recorded.recordedAt,
      }
    })
  }

  private unifiedHelpers(): UnifiedHelpers {
    return {
      projectAccess: (projectId, subject, callPlugin) => this.projectAccess(projectId, subject, callPlugin),
      contributionId: (projectId, streamId) => contributionId(projectId, streamId),
      ...(this.hasPeerPlugin ? { hasPeerPlugin: this.hasPeerPlugin } : {}),
    }
  }

  async call(
    value: unknown,
    principal?: BusinessPrincipal,
    rawCallPlugin?: CallBusinessPlugin,
    caller?: PluginCaller,
  ): Promise<unknown> {
    if (!principal?.subject) fail('permission-denied', 'authenticated principal required', 403)
    const callPlugin = rawCallPlugin && Object.assign(
      (target: string, payload: unknown) => rawCallPlugin(target, payload),
      { hasPeerPlugin: this.hasPeerPlugin },
    )
    const subject = principal.subject
    const outer = object(value)
    const action = str(outer.action, 'action')

    if (action === 'shared-session.index.upsert') {
      return await handleIndexUpsert(this.database, outer, subject, callPlugin, this.unifiedHelpers())
    }
    if (action === 'project-session.query') {
      return await handleProjectQuery(this.database, outer, subject, callPlugin, this.unifiedHelpers())
    }
    if (action === 'project-session.text.read') {
      return await handleProjectTextRead(this.database, outer, subject, callPlugin, this.unifiedHelpers())
    }
    if (action === 'personal-session.derivations') {
      if (!Array.isArray(outer.sessionIds) || outer.sessionIds.length > 500) fail('invalid-input', 'sessionIds', 400)
      const sessionIds = outer.sessionIds.map(item => str(item, 'sessionId', 128))
      if (!sessionIds.length) return {}
      const result = await sessionManagementStore(this.database).query<{ native_session_id: string; recorded_at: Date }>(
        'personalDerivations', [subject, PROJECT_SESSION_OWNER, sessionIds],
      )
      return Object.fromEntries(result.rows.map(row => [row.native_session_id, row.recorded_at.toISOString()]))
    }
    if (action === 'personal-session.get') {
      return await handlePersonalSessionGet(this.database, outer, subject, callPlugin)
    }
    if (action === 'personal-session.text.read') {
      return await handlePersonalSessionTextRead(outer, subject, callPlugin)
    }
    if (action === 'project-session.domain.set') {
      return await handleProjectDomainSet(this.database, outer, subject, callPlugin, this.unifiedHelpers())
    }
    if (action === 'project-session.domain.stats') {
      return await handleProjectDomainStats(this.database, outer, subject, callPlugin, this.unifiedHelpers())
    }
    if (action === 'project-session.pending-task-link.register') {
      return await handlePendingTaskLinkRegister(this.database, outer, subject, caller, callPlugin, this.unifiedHelpers())
    }
    if (action === 'project-session.task-links.batch') {
      return await handleTaskLinksBatch(this.database, outer, subject, caller, callPlugin, this.unifiedHelpers())
    }
    if (action === 'project-session.references.for-task') {
      return await handleReferencesForTask(this.database, outer, caller)
    }
    if (action === 'project-session.reference.update-task-meta') {
      return await handleReferenceUpdateTaskMeta(this.database, outer, caller)
    }
    if (action === 'project-session.claim') {
      return await this.projectClaim(outer, subject, callPlugin)
    }
    if (action === 'project-session.snapshot.grant') {
      return await this.projectSnapshotGrant(outer, subject, callPlugin)
    }
    if (action === 'project-session.reference.add') {
      return await this.referenceAdd(outer, caller)
    }
    if (action === 'project-session.reference.remove') {
      return await this.referenceRemove(outer, caller)
    }
    if (
      action === 'project-session.list'
      || action === 'project-session.get'
      || action === 'project-session.versions.list'
      || action === 'project-session.children.get'
      || action === 'project-session.revoke'
      || action === 'project-session.references.get'
    ) {
      return await this.projectDirectory(outer, subject, callPlugin)
    }

    const ctx = context(outer)
    if (isProjectSessionScope(ctx.scope)) {
      await this.projectAccess(ctx.scope.projectId, subject, callPlugin)
    }

    if (action === 'shared-session.derivation.record') {
      return await this.derivationRecord(outer, ctx, subject, callPlugin)
    }

    if (action === 'shared-session.lineage.origin.get') {
      const child = checkedChild(outer.child)
      const edge = (await sessionManagementStore(this.database).query<DerivationRow>('parentEdge', [
        ownerPeer(ctx),
        child.adapterId,
        child.instanceId,
        child.nativeSessionId,
        isPersonalSessionScope(ctx.scope) ? subject : null,
        isProjectSessionScope(ctx.scope) ? canonical(ctx.scope) : null,
      ])).rows[0]
      const parentClaim = edge
        ? (await sessionManagementStore(this.database).query<{ binding_id: string }>('parentClaim', [canonical(ctx.scope), edge.parent_stream_id])).rows[0]
        : undefined
      return {
        child,
        parent: edge ? { ...lineageParent(edge), ...(parentClaim ? { sessionId: parentClaim.binding_id } : {}) } : null,
        ...(edge ? { requestId: edge.request_id, origin: edge.origin, recordedAt: new Date(edge.created_at).toISOString() } : {}),
      }
    }

    if (action === 'shared-session.lineage.children.get') {
      const snapshotId = str(outer.snapshotId, 'snapshotId')
      const { snapshot } = await this.authorizeSnapshot(ctx, snapshotId, subject, callPlugin)
      const limit = outer.limit === undefined ? 50 : integer(outer.limit, 'limit', 1, 100)
      const after = outer.after === undefined ? '' : opaque(outer.after, 'after')
      const rows = (await sessionManagementStore(this.database).query<DerivationRow & { adapter_id: string; instance_id: string; native_session_id: string; session_id: string | null }>('snapshotChildren', [
        snapshotId,
        snapshot.streamId,
        ownerPeer(ctx),
        canonical(ctx.scope),
        after,
        limit + 1,
      ])).rows
      return {
        snapshotId: snapshot.snapshotId,
        children: rows.slice(0, limit).map(row => ({ ...lineageChild(row), ...(row.session_id ? { sessionId: row.session_id } : {}) })),
        truncated: rows.length > limit,
        ...(rows.length > limit ? { next: rows[limit - 1]!.derivation_id } : {}),
      }
    }

    if (action === 'shared-session.snapshot.get') {
      const snapshotId = str(outer.snapshotId, 'snapshotId')
      const { snapshot, contributorId } = await this.authorizeSnapshot(ctx, snapshotId, subject, callPlugin)
      const grant = await archiveTransferGrant(callPlugin, {
        subject,
        streamId: snapshot.streamId,
        snapshotId: snapshot.snapshotId,
      })
      return {
        snapshotRef: snapshot,
        contributorId,
        transferGrant: {
          grantId: grant.grantId,
          expiresAt: grant.expiresAt,
        },
      }
    }

    if (action === 'shared-session.transfer.authorize') {
      const snapshotId = str(outer.snapshotId, 'snapshotId')
      const { snapshot } = await this.authorizeSnapshot(ctx, snapshotId, subject, callPlugin)
      return await archiveTransferGrant(callPlugin, {
        subject,
        streamId: snapshot.streamId,
        snapshotId: snapshot.snapshotId,
      })
    }

    if (action === 'shared-session.operation.get') {
      const row = (await sessionManagementStore(this.database).query<{ result: unknown }>('operation', [
        subject,
        ownerPeer(ctx),
        str(outer.operationId, 'operationId'),
        ctx.bindingId,
        canonical(ctx.scope),
      ])).rows[0]
      if (!row) fail('not-found', 'operation', 404)
      return { operationId: outer.operationId, state: 'committed', result: row.result }
    }

    if (action === 'shared-session.binding.get') {
      if (!isProjectSessionScope(ctx.scope)) {
        fail('permission-denied', 'personal bindings are served by data-platform-server', 403)
      }
      const binding = await this.binding(this.database, ctx, subject, false)
      const ready = binding.latest_snapshot_id
        ? (await sessionManagementStore(this.database).query<{ snapshot: SharedSnapshotRef }>('projectSnapshot', [binding.latest_snapshot_id, binding.stream_id, ctx.bindingId])).rows[0]?.snapshot
        : undefined
      return {
        ...ctx,
        streamId: binding.stream_id,
        ownerId: binding.owner_id,
        selection: binding.selection,
        ...(ready ? { latestReadySnapshotRef: ready } : {}),
      }
    }

    return fail('invalid-input', 'unknown session-management action', 400)
  }
}
