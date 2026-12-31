// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientPluginConfig, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import {
  forkMode as selectedMode,
  historyExcerpt,
  isValidSessionSnapshotFormat,
  type ProjectSessionContext,
  type ProjectSessionEntry,
  type ProjectSessionForkInput,
  type ProjectSessionForkReceipt,
  type ProjectSessionPage,
  type ProjectSessionTextPage,
  type SessionStorageContext,
  type SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'
import type { ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import {
  ARCHIVE_SERVER_COMPONENT_ID,
  DATA_PLATFORM_COMPONENT_ID,
  SERVER_COMPONENT_ID,
  isDataPlatformActive,
  sessionInstanceId,
  sourceAdapterFor,
} from './client-runtime.js'
import { localSourceFile } from './file-export.js'
import { SessionForkEngine, buildForkContextManifest, type ForkStep } from './fork-engine.js'
import {
  canonical,
  exact,
  id,
  loadSelectableWorkInstances,
  object,
  owner,
} from './fork-helpers.js'
import { locateLocalSessionFile } from './local-session-locator.js'
import { SessionMaterializer } from './materialize.js'
import { ProjectSessionRecords, projectRecordHash, type ProjectSessionContinuedFrom } from './project-records.js'

type FixedFork = { input: ProjectSessionForkInput; context: ProjectSessionContext; contributorId: string; originTitle?: string } & (
  { textOnly: true; forkMode: 'context-package'; snapshot: { streamId: string; sourceRevision: number; snapshotId: string } }
  | { textOnly?: false; forkMode?: 'native-import'; snapshot: SharedSnapshotRef }
)

interface LineageCacheEntry {
  value: ProjectSessionContinuedFrom | null
  checkedAt: number
}

type EnrichedProjectSessionEntry = ProjectSessionEntry & { continuedFrom?: ProjectSessionContinuedFrom }

const LINEAGE_NULL_TTL_MS = 30_000
const LINEAGE_ENRICH_CONCURRENCY = 6
const LINEAGE_CACHE_LIMIT = 512

const IMMEDIATE_INVOKE_BOUND_ACTIONS = new Set([
  'project-session.assign',
  'project-session.list',
  'project-session.query',
  'project-session.get',
  'project-session.text.read',
  'project-session.domain.set',
  'project-session.domain.stats',
  'shared-session.index.upsert',
  'project-session.claim',
  'project-session.children.get',
  'project-session.versions.list',
  'project-session.revoke',
  'project-session.references.get',
  'shared-session.lineage.origin.get',
  'project-session.read',
  'project-session.fork.prepare',
])

const PASSTHROUGH_SERVER_ACTIONS = new Set([
  'project-session.query',
  'project-session.text.read',
  'project-session.domain.set',
  'project-session.domain.stats',
  'shared-session.index.upsert',
  'project-session.claim',
  'project-session.children.get',
  'project-session.versions.list',
  'project-session.revoke',
  'project-session.references.get',
  'shared-session.lineage.origin.get',
])

export const isProjectSessionAction = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const action = (value as { action?: unknown }).action
  return typeof action === 'string' && (
    action.startsWith('project-session.')
    || action === 'shared-session.lineage.origin.get'
    || action === 'shared-session.index.upsert'
    || action === 'context.authorize'
  )
}

function validateTextSource(fixed: FixedFork, live: Record<string, unknown>) {
  if (
    !fixed.input.textVersion
    || live.bindingId !== fixed.context.bindingId
    || live.scopeRevision !== fixed.context.scopeRevision
    || live.streamId !== fixed.snapshot.streamId
    || live.ownerId !== fixed.contributorId
    || live.hasTextIndex !== true
  ) {
    throw new Error('Fixed project session changed')
  }
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++
      results[current] = await worker(items[current]!)
    }
  })
  await Promise.all(runners)
  return results
}

function findQueuedStreamId(
  sources: unknown,
  adapterId: string,
  key: string,
  sessionId: string,
): string | undefined {
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) return undefined
  for (const entry of Object.values(sources as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.streamId !== 'string' || !rec.streamId) continue
    if (!rec.identity || typeof rec.identity !== 'object' || Array.isArray(rec.identity)) continue
    const ident = rec.identity as Record<string, unknown>
    if (ident.adapterId !== adapterId) continue
    if (ident.localSourceKey === key || (ident.workspaceId === key && ident.nativeSessionId === sessionId)) {
      return rec.streamId
    }
  }
  return undefined
}

export class ProjectSessionClient {
  private readonly forkEngine: SessionForkEngine<FixedFork, ProjectSessionForkReceipt>
  private readonly lineageCache = new Map<string, LineageCacheEntry>()
  private readonly sessionMetaCache = new Map<string, { ownerId: string; title: string }>()
  private readonly hasDataPlatform: () => boolean

  constructor(
    private readonly config: Pick<ClientPluginConfig, 'dataDir' | 'businessUrl' | 'dependencies' | 'launcher' | 'components'>,
    private readonly materializer: SessionMaterializer,
    hasDataPlatform?: () => boolean,
  ) {
    this.forkEngine = new SessionForkEngine(config, materializer)
    this.hasDataPlatform = hasDataPlatform ?? (() => isDataPlatformActive(config))
  }

  private rememberLineage(key: string, value: ProjectSessionContinuedFrom | null): void {
    this.lineageCache.delete(key)
    this.lineageCache.set(key, { value, checkedAt: Date.now() })
    if (this.lineageCache.size > LINEAGE_CACHE_LIMIT) {
      const oldest = this.lineageCache.keys().next().value
      if (oldest !== undefined) this.lineageCache.delete(oldest)
    }
  }

  private async enrichSessionsWithLineage(
    projectId: string,
    entries: ProjectSessionEntry[],
    identity: ClientRequestIdentity,
    records: ProjectSessionRecords,
    service: (input: unknown) => Promise<unknown>,
  ): Promise<EnrichedProjectSessionEntry[]> {
    if (!entries.length) return []
    const bySessionId = new Map<string, ProjectSessionEntry>()
    const byStreamId = new Map<string, ProjectSessionEntry>()
    for (const entry of entries) {
      bySessionId.set(entry.sessionId, entry)
      byStreamId.set(entry.streamId, entry)
      this.sessionMetaCache.set(`${projectId}:${entry.sessionId}`, { ownerId: entry.ownerId, title: entry.title })
    }
    const resolveParentMeta = async (parentSessionId?: string, parentStreamId?: string): Promise<{ ownerId?: string; title?: string }> => {
      const fromPage = (parentSessionId ? bySessionId.get(parentSessionId) : undefined) ?? (parentStreamId ? byStreamId.get(parentStreamId) : undefined)
      if (fromPage) return { ownerId: fromPage.ownerId, title: fromPage.title }
      if (!parentSessionId) return {}
      const cached = this.sessionMetaCache.get(`${projectId}:${parentSessionId}`)
      if (cached) return cached
      const parentEntry = object(await service({ action: 'project-session.get', projectId, sessionId: parentSessionId })) as unknown as ProjectSessionEntry
      if (typeof parentEntry.ownerId === 'string' && typeof parentEntry.title === 'string') {
        const meta = { ownerId: parentEntry.ownerId, title: parentEntry.title }
        this.sessionMetaCache.set(`${projectId}:${parentSessionId}`, meta)
        return meta
      }
      return {}
    }
    const now = Date.now()
    return mapWithConcurrency(entries, LINEAGE_ENRICH_CONCURRENCY, async entry => {
      const cacheKey = JSON.stringify([identity.subject, identity.serviceBindingId, projectId, entry.sessionId])
      const cached = this.lineageCache.get(cacheKey)
      if (cached) {
        if (cached.value !== null) {
          if (!cached.value.originAuthorId && cached.value.sessionId) {
            const meta = await resolveParentMeta(cached.value.sessionId, cached.value.streamId)
            if (meta.ownerId || meta.title) {
              const hydrated: ProjectSessionContinuedFrom = {
                ...cached.value,
                ...(meta.ownerId ? { originAuthorId: meta.ownerId } : {}),
                ...(meta.title ? { originTitle: meta.title } : {}),
              }
              this.rememberLineage(cacheKey, hydrated)
              return { ...entry, continuedFrom: hydrated }
            }
          }
          return { ...entry, continuedFrom: cached.value }
        }
        if (now - cached.checkedAt < LINEAGE_NULL_TTL_MS) return entry
      }
      const localRecord = await records.get<ProjectSessionContinuedFrom>('lineage', JSON.stringify([projectId, entry.sessionId]))
      if (localRecord) {
        this.rememberLineage(cacheKey, localRecord)
        return { ...entry, continuedFrom: localRecord }
      }
      const originRaw = object(await service({
        scope: entry.scope,
        bindingId: entry.bindingId,
        scopeRevision: entry.scopeRevision,
        action: 'shared-session.lineage.origin.get',
        child: {
          adapterId: entry.identity.adapterId,
          instanceId: entry.identity.instanceId,
          nativeSessionId: entry.identity.nativeSessionId,
        },
      }))
      if (!originRaw.parent || typeof originRaw.parent !== 'object' || Array.isArray(originRaw.parent)) {
        this.rememberLineage(cacheKey, null)
        return entry
      }
      const parent = object(originRaw.parent)
      const parentSessionId = typeof parent.sessionId === 'string' ? parent.sessionId : undefined
      const parentStreamId = typeof parent.streamId === 'string' ? parent.streamId : ''
      const meta = await resolveParentMeta(parentSessionId, parentStreamId)
      const continuedFrom: ProjectSessionContinuedFrom = {
        ...(parentSessionId ? { sessionId: parentSessionId } : {}),
        snapshotId: String(parent.snapshotId ?? ''),
        streamId: parentStreamId,
        sourceRevision: Number(parent.sourceRevision ?? 0),
        ...(meta.ownerId ? { originAuthorId: meta.ownerId } : {}),
        ...(meta.title ? { originTitle: meta.title } : {}),
        ...(originRaw.origin === 'import' || originRaw.origin === 'stream-register' ? { origin: originRaw.origin } : {}),
        ...(typeof originRaw.recordedAt === 'string' ? { recordedAt: originRaw.recordedAt } : {}),
      }
      this.rememberLineage(cacheKey, continuedFrom)
      return { ...entry, continuedFrom }
    })
  }

  async call(value: unknown, call: CallClientPlugin, caller?: string): Promise<unknown> {
    const raw = { ...object(value) }
    const expected = raw.expectedIdentity
    delete raw.expectedIdentity
    if (Buffer.byteLength(JSON.stringify(raw)) > 32768) throw new Error('Project session request exceeds byte budget')
    const action = String(raw.action)
    const canDeferIdentityCheck = expected !== undefined && (
      IMMEDIATE_INVOKE_BOUND_ACTIONS.has(action)
      || action === 'project-session.fork.get'
    )
    let identityVerified = !canDeferIdentityCheck
    const identity = canDeferIdentityCheck
      ? checkedClientRequestIdentity(expected)
      : checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    if (!canDeferIdentityCheck && expected !== undefined && canonical(checkedClientRequestIdentity(expected)) !== canonical(identity)) {
      throw new Error('account-request-identity-changed')
    }
    const check = async () => {
      if (canonical(checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))) !== canonical(identity)) {
        throw new Error('account-request-identity-changed')
      }
      identityVerified = true
    }
    const peer: CallClientPlugin = async (component, input) => {
      if (component === 'account-access') return call(component, input)
      await check()
      const result = await call(component, input)
      await check()
      return result
    }
    const service = async (input: unknown) => call('account-access', {
      action: 'invoke-bound',
      expectedIdentity: identity,
      componentId: SERVER_COMPONENT_ID,
      input,
      timeoutMs: 10000,
    })
    const archiveService = async (input: unknown) => call('account-access', {
      action: 'invoke-bound',
      expectedIdentity: identity,
      componentId: ARCHIVE_SERVER_COMPONENT_ID,
      input,
      timeoutMs: 10000,
    })
    const records = new ProjectSessionRecords(this.config.dataDir, identity)

    const nativeSource = async (sessionId: string, selected: SessionOwner) => {
      const capabilities = object(await call('agent-management', { action: 'session.export.capabilities', owner: selected }))
      const source = object(capabilities.source)
      if (canonical(owner(source.nativeOwner)) !== canonical(selected)) throw new Error('source-owner-changed')
      if (!isValidSessionSnapshotFormat(capabilities.format)) throw new Error('unsupported-capability: valid snapshot format required')
      const format = capabilities.format
      const hasSessionsRoot = typeof source.sessionsRoot === 'string' && isAbsolute(source.sessionsRoot) && !source.sessionsRoot.includes('\0')
      if (format === 'icode-session-json') {
        if (!hasSessionsRoot) throw new Error('source-owner-unavailable: verified native session root required')
        const root = await realpath(source.sessionsRoot as string)
        const file = await locateLocalSessionFile(format, root, sessionId)
        if (!file) throw new Error('source-session-unavailable')
        const localFile = await localSourceFile(file)
        const key = createHash('sha256').update(localFile.path).digest('hex')
        return { root, key, file: localFile.path, localFile }
      }
      if (format === 'codex-rollout-jsonl' && hasSessionsRoot) {
        const root = await realpath(source.sessionsRoot as string)
        const file = await locateLocalSessionFile(format, root, sessionId)
        if (!file) throw new Error('source-session-unavailable')
        const canonicalFile = await realpath(file)
        const key = createHash('sha256').update(canonicalFile).digest('hex')
        return { root, key, file: canonicalFile, localFile: undefined }
      }
      const key = createHash('sha256').update(JSON.stringify([selected.adapterId, selected.instanceId, sessionId])).digest('hex')
      return { root: hasSessionsRoot ? await realpath(source.sessionsRoot as string) : undefined, key, file: undefined, localFile: undefined }
    }

    const assign = async (projectId: string, sessionId: string, selected: SessionOwner): Promise<{ context: ProjectSessionContext; instanceId: string }> => {
      const adapterId = sourceAdapterFor(selected)
      const dpActive = this.hasDataPlatform()
      const [native, dpState] = await Promise.all([
        nativeSource(sessionId, selected),
        dpActive
          ? Promise.all([
              call(DATA_PLATFORM_COMPONENT_ID, { action: 'collection.context.get' }).then(object),
              call(DATA_PLATFORM_COMPONENT_ID, { action: 'shared-session.queue.status', expectedIdentity: identity }).then(object),
            ])
          : Promise.resolve(undefined),
        service({ action: 'project-session.list', projectId, limit: 1 }),
      ])
      const { key, file } = native
      const inspectedPromise = file
        ? call('agent-management', { action: 'session.snapshot.inspect', owner: selected, filePath: file }).then(object)
        : Promise.resolve(undefined)

      const consentEnabled = dpState ? dpState[0].consentEnabled === true : false
      let instanceId: string
      let existingStreamId: string | undefined
      if (dpState) {
        const queueStatus = dpState[1]
        const sourceIdentity = object(queueStatus.sourceIdentity)
        if (typeof sourceIdentity.instanceId !== 'string' || !/^[a-f0-9-]{36}$/.test(sourceIdentity.instanceId)) {
          throw new Error('Invalid sourceIdentity.instanceId in shared-session queue status')
        }
        instanceId = sourceIdentity.instanceId
        existingStreamId = findQueuedStreamId(queueStatus.sources, adapterId, key, sessionId)
      } else {
        instanceId = await sessionInstanceId(this.config.dataDir)
      }
      if (!existingStreamId) {
        existingStreamId = (await records.get<{ streamId: string }>('stream', key))?.streamId
      }

      const ownerScope: SessionStorageContext = {
        scope: { kind: 'personal-session', sessionSpaceId: `report-${key}` },
        bindingId: `report-${instanceId}-${key}`,
        scopeRevision: 1,
      }
      const inspected = await inspectedPromise
      const resolvedTitle = inspected ? String(inspected.title ?? '').trim().slice(0, 256) : ''
      const publicIdentity = { instanceId, nativeSessionId: sessionId, workspaceId: key, adapterId }

      const registerAndClaim = async (streamId: string): Promise<{ context: ProjectSessionContext; claimed: Record<string, unknown> }> => {
        await archiveService({
          ...ownerScope,
          action: 'shared-session.source.register',
          operationId: `source:${projectRecordHash([streamId, ownerScope.bindingId, 1, resolvedTitle])}`,
          streamId,
          identity: publicIdentity,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
        })
        const claimed = object(await service({ action: 'project-session.claim', projectId, streamId }))
        const context: ProjectSessionContext = {
          scope: { kind: 'project-session', projectId },
          bindingId: id(claimed.sessionId),
          scopeRevision: 1,
        }
        if (claimed.projectId !== projectId || typeof claimed.streamId !== 'string' || !claimed.streamId) {
          throw new Error('Project claim identity changed')
        }
        await records.reserve('assignment', key, context)
        return { context, claimed }
      }

      const drainAndGrant = async (streamId: string, captureOutcome: unknown, claimed: Record<string, unknown>): Promise<void> => {
        const drainResult = object(await call(DATA_PLATFORM_COMPONENT_ID, {
          action: 'shared-session.drain',
          expectedIdentity: identity,
        }))
        const snapshotMayBeReady = captureOutcome !== 'capturing'
          && (Number(drainResult.completed ?? 0) > 0 || Number(drainResult.remaining ?? 0) === 0)
        if (!snapshotMayBeReady) return
        const bindingState = object(await archiveService({
          ...ownerScope,
          action: 'shared-session.binding.get',
        }))
        const latestReady = bindingState.latestReadySnapshotRef
          && typeof bindingState.latestReadySnapshotRef === 'object'
          && !Array.isArray(bindingState.latestReadySnapshotRef)
          ? bindingState.latestReadySnapshotRef as { snapshotId?: unknown; streamId?: unknown }
          : undefined
        const claimedReady = claimed.latestReadySnapshotRef
          && typeof claimed.latestReadySnapshotRef === 'object'
          && !Array.isArray(claimed.latestReadySnapshotRef)
          ? claimed.latestReadySnapshotRef as { snapshotId?: unknown }
          : undefined
        if (
          typeof latestReady?.snapshotId === 'string'
          && latestReady.snapshotId
          && latestReady.streamId === streamId
          && claimedReady?.snapshotId !== latestReady.snapshotId
        ) {
          await service({
            action: 'project-session.snapshot.grant',
            streamId,
            snapshotId: latestReady.snapshotId,
            explicitProjectId: projectId,
          })
        }
      }

      if (dpActive && consentEnabled) {
        if (existingStreamId) {
          const { context, claimed } = await registerAndClaim(existingStreamId)
          const captureReceipt = object(await call(DATA_PLATFORM_COMPONENT_ID, {
            action: 'shared-session.capture',
            explicitProjectId: projectId,
            streamId: existingStreamId,
            ...ownerScope,
            nativeOwner: selected,
            expectedIdentity: identity,
            sessionId,
            workspaceId: key,
            selection: 'entire-session',
            refresh: true,
          }))
          await drainAndGrant(existingStreamId, captureReceipt.outcome, claimed)
          return { context, instanceId }
        }
        const captureReceipt = object(await call(DATA_PLATFORM_COMPONENT_ID, {
          action: 'shared-session.capture',
          explicitProjectId: projectId,
          ...ownerScope,
          nativeOwner: selected,
          expectedIdentity: identity,
          sessionId,
          workspaceId: key,
          selection: 'entire-session',
          refresh: true,
        }))
        let streamId = typeof captureReceipt.streamId === 'string' && captureReceipt.streamId ? captureReceipt.streamId : undefined
        if (!streamId) {
          const refreshedStatus = object(await call(DATA_PLATFORM_COMPONENT_ID, {
            action: 'shared-session.queue.status',
            expectedIdentity: identity,
          }))
          streamId = findQueuedStreamId(refreshedStatus.sources, adapterId, key, sessionId)
        }
        if (!streamId) throw new Error('Shared session capture did not return a source stream identifier')
        const { context, claimed } = await registerAndClaim(streamId)
        await drainAndGrant(streamId, captureReceipt.outcome, claimed)
        return { context, instanceId }
      }

      const streamId = existingStreamId ?? (await records.getOrCreate('stream', key, () => ({ streamId: randomUUID() }))).streamId
      const { context } = await registerAndClaim(streamId)
      return { context, instanceId }
    }

    if (action === 'project-session.assign') {
      exact(raw, ['action', 'projectId', 'sessionId', 'nativeOwner'], ['continuedFromText'])
      const projectId = id(raw.projectId)
      const child = id(raw.sessionId)
      const nativeOwner = owner(raw.nativeOwner)
      if (raw.continuedFromText === undefined) return (await assign(projectId, child, nativeOwner)).context
      if (caller !== 'team-collaboration') throw new Error('Task continuation is required')
      const parent = object(raw.continuedFromText)
      exact(parent, ['sessionId', 'textVersion', 'requestId'])
      const requestId = id(parent.requestId)
      const textVersion = id(parent.textVersion)
      const source = await service({ action: 'project-session.get', projectId, sessionId: id(parent.sessionId) }) as ProjectSessionEntry
      const { context, instanceId } = await assign(projectId, child, nativeOwner)
      const derivation = await service({
        scope: source.scope,
        bindingId: source.bindingId,
        scopeRevision: source.scopeRevision,
        action: 'shared-session.derivation.record',
        operationId: 'fork-' + projectRecordHash(requestId),
        requestId,
        parentTextVersion: textVersion,
        child: { adapterId: sourceAdapterFor(nativeOwner), instanceId, nativeSessionId: child },
      })
      return { ...context, derivation }
    }

    if (action === 'project-session.assignment.get') {
      exact(raw, ['action', 'sessionId', 'nativeOwner'])
      const source = await nativeSource(id(raw.sessionId), owner(raw.nativeOwner))
      return await records.get<ProjectSessionContext>('assignment', source.key) ?? null
    }

    if (action === 'project-session.list') {
      const page = object(await service(raw)) as unknown as ProjectSessionPage
      if (!Array.isArray(page.sessions)) return page
      const enriched = await this.enrichSessionsWithLineage(id(raw.projectId), page.sessions, identity, records, service)
      return { ...page, sessions: enriched }
    }

    if (action === 'project-session.get') {
      const entry = object(await service(raw)) as unknown as ProjectSessionEntry
      const [enriched] = await this.enrichSessionsWithLineage(id(raw.projectId), [entry], identity, records, service)
      return enriched
    }

    if (PASSTHROUGH_SERVER_ACTIONS.has(action)) return service(raw)

    if (action === 'project-session.options') {
      exact(raw, ['action', 'projectId'], ['owner', 'cursor', 'bindingId'])
      const projectId = id(raw.projectId)
      const [inventory, { instances }] = await Promise.all([
        peer('project-management', { action: 'binding.list', projectId, expectedIdentity: identity }).then(object),
        loadSelectableWorkInstances(peer),
      ])
      const selected = instances.find(item => item.selected && !item.disabledReason)
      const selection = object(inventory.selection)
      const bindingId = raw.bindingId ?? selection.bindingId
      let sources: unknown[] = []
      let cursor: unknown
      if (selected && bindingId) {
        const resolved = object(await peer('project-management', { action: 'binding.resolve', projectId, bindingId, expectedIdentity: identity }))
        if (resolved.valid === true) {
          const native = object(await peer('agent-management', {
            action: 'work.native.list',
            owner: selected.owner,
            cwd: resolved.root,
            ...(raw.cursor === undefined ? {} : { cursor: raw.cursor }),
          }))
          if (!Array.isArray(native.sessions)) throw new Error('Invalid native session inventory')
          sources = native.sessions.map(value => {
            const item = object(value)
            return { ...item, sessionId: item.id, workspaceId: bindingId, owner: selected.owner }
          })
          cursor = native.cursor
        }
      }
      return { instances, bindings: inventory.bindings, selection: inventory.selection, sources, ...(cursor === undefined ? {} : { cursor }) }
    }

    if (action === 'project-session.read') {
      exact(raw, ['action', 'projectId', 'sessionId', 'snapshotId'], ['offset', 'limit'])
      const entry = await service({ action: 'project-session.get', projectId: id(raw.projectId), sessionId: id(raw.sessionId) }) as ProjectSessionEntry
      const snapshot = object(await service({
        action: 'shared-session.snapshot.get',
        scope: entry.scope,
        bindingId: entry.bindingId,
        scopeRevision: entry.scopeRevision,
        snapshotId: id(raw.snapshotId),
      })).snapshotRef as SharedSnapshotRef
      const materialized = await this.materializer.prepare({
        action: 'shared-session.materialize',
        requestId: 'read-' + projectRecordHash([raw.projectId, raw.sessionId, raw.snapshotId]),
        snapshotRef: snapshot,
        context: { scope: entry.scope, bindingId: entry.bindingId, scopeRevision: entry.scopeRevision },
        expectedIdentity: identity,
      }, peer)
      if (materialized.state !== 'ready') return { state: 'preparing' }
      const format = snapshot.descriptor.native?.format
      if (!format) throw new Error('unsupported-format: snapshot native format is unavailable')
      const page = object(await peer('agent-management', {
        action: 'session.snapshot.read-messages',
        format,
        filePath: materialized.snapshot.path,
        offset: Number(raw.offset ?? 0),
        limit: Number(raw.limit ?? 30),
      }))
      return { state: 'ready', ...page }
    }

    if (action === 'context.authorize') {
      exact(raw, ['action', 'projectId', 'requestId'])
      if (!this.config.businessUrl) throw new Error('A bound service is required')
      const serviceBinding = new URL(this.config.businessUrl).href
      if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) {
        throw new Error('Account service binding changed')
      }
      const saved = await records.get<FixedFork>('fork', id(raw.requestId))
      if (!saved || saved.input.projectId !== id(raw.projectId)) throw new Error('Project fork context is not prepared')
      if (saved.textOnly) {
        const live = object(await service({ action: 'project-session.get', projectId: id(raw.projectId), sessionId: saved.input.sessionId }))
        validateTextSource(saved, live)
      } else {
        const current = object(await service({ ...saved.context, action: 'shared-session.snapshot.get', snapshotId: saved.snapshot.snapshotId }))
        if (canonical(current.snapshotRef) !== canonical(saved.snapshot) || current.contributorId !== saved.contributorId) {
          throw new Error('Fixed project snapshot changed')
        }
      }
      return { subject: identity.subject, serviceBinding }
    }

    if (!['project-session.fork.prepare', 'project-session.fork.get', 'project-session.fork.load', 'project-session.fork.open'].includes(action)) {
      throw new Error('Unsupported project session action')
    }
    const projectId = id(raw.projectId)
    const requestId = id(raw.requestId)
    if (!this.config.businessUrl) throw new Error('A bound service is required')
    const serviceBinding = new URL(this.config.businessUrl).href
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) {
      throw new Error('Account service binding changed')
    }
    const authority = { subject: identity.subject, serviceBinding }
    const authorizeFixed = async (candidate: FixedFork) => {
      if (candidate.textOnly) {
        const live = object(await service({ action: 'project-session.get', projectId, sessionId: candidate.input.sessionId }))
        validateTextSource(candidate, live)
        return
      }
      const current = object(await service({ ...candidate.context, action: 'shared-session.snapshot.get', snapshotId: candidate.snapshot.snapshotId }))
      if (
        canonical(current.snapshotRef) !== canonical(candidate.snapshot)
        || current.contributorId !== candidate.contributorId
        || candidate.context.scope.projectId !== projectId
      ) {
        throw new Error('Fixed project snapshot changed')
      }
    }

    if (action === 'project-session.fork.get') {
      exact(raw, ['action', 'projectId', 'requestId'])
      const cached = await this.forkEngine.tryCachedGet(identity, projectId, requestId, authorizeFixed)
      if (cached) return cached
    }

    let excerpt: ReturnType<typeof historyExcerpt> | undefined
    let fixed: FixedFork
    let preAuthorized = false
    let resolvedDirectoryRoot: string | undefined

    if (action === 'project-session.fork.prepare') {
      exact(raw, ['action', 'projectId', 'sessionId', 'requestId', 'owner', 'directory', 'configuration'], ['snapshotId', 'mode', 'textVersion'])
      const mode = selectedMode(raw)
      const directory = object(raw.directory)
      const configuration = object(raw.configuration)
      exact(directory, ['bindingId', 'expectedRevision'])
      exact(configuration, ['role', 'model'])
      if (
        !Number.isSafeInteger(directory.expectedRevision)
        || Number(directory.expectedRevision) < 1
        || ['role', 'model'].some(key => typeof configuration[key] !== 'string' || !configuration[key] || String(configuration[key]).length > 4096)
      ) {
        throw new Error('Invalid recipient directory or configuration')
      }
      const requestedSnapshotId = raw.snapshotId !== undefined ? id(raw.snapshotId) : undefined
      const sessionId = id(raw.sessionId)
      const [entry, resolvedDir] = await Promise.all([
        service({ action: 'project-session.get', projectId, sessionId }) as Promise<ProjectSessionEntry>,
        peer('project-management', {
          action: 'binding.resolve',
          projectId,
          bindingId: id(directory.bindingId),
          expectedRevision: Number(directory.expectedRevision),
          expectedIdentity: identity,
        }).then(object),
      ])
      if (resolvedDir.valid !== true || typeof resolvedDir.root !== 'string' || !resolvedDir.root) {
        throw new Error('Project work directory is unavailable')
      }
      resolvedDirectoryRoot = resolvedDir.root
      const context: ProjectSessionContext = { scope: entry.scope, bindingId: entry.bindingId, scopeRevision: entry.scopeRevision }
      if (entry.taskRefs?.length && caller !== 'team-collaboration') {
        throw new Error('Use task session fork prepare with the associated task or node')
      }
      const prior = await records.get<FixedFork>('fork', requestId)
      const input: ProjectSessionForkInput = {
        action: 'project-session.fork.prepare',
        projectId,
        requestId,
        sessionId,
        owner: owner(raw.owner),
        directory: { bindingId: id(directory.bindingId), expectedRevision: Number(directory.expectedRevision) },
        configuration: { role: String(configuration.role), model: String(configuration.model) },
      }
      const source = {
        input,
        context,
        ...(prior?.originTitle ? { originTitle: prior.originTitle } : !prior && entry.title ? { originTitle: entry.title } : {}),
      }
      if (mode === 'native') {
        input.snapshotId = requestedSnapshotId
        const snapshot = object(await service({ ...context, action: 'shared-session.snapshot.get', snapshotId: requestedSnapshotId }))
        if (typeof snapshot.contributorId !== 'string' || !snapshot.contributorId) throw new Error('Source contributor is unavailable')
        const snapshotRef = snapshot.snapshotRef as SharedSnapshotRef
        const caps = object(await peer('agent-management', { action: 'session.import.capabilities', owner: input.owner }))
        if (!snapshotRef.descriptor.native?.format || caps.supported !== true || caps.format !== snapshotRef.descriptor.native.format) {
          throw new Error('Selected Agent does not support native session import')
        }
        fixed = await records.reserve<FixedFork>('fork', requestId, {
          ...source,
          snapshot: snapshotRef,
          contributorId: snapshot.contributorId,
          forkMode: 'native-import',
        })
      } else {
        if (!entry.hasTextIndex) throw new Error('Conversation is not ready')
        const version = id(raw.textVersion ?? prior?.input.textVersion ?? entry.textVersion)
        input.mode = 'qa'
        input.textVersion = version
        const page = await service({
          action: 'project-session.text.read',
          projectId,
          sessionId,
          view: 'qa',
          version,
          lastTurns: 16,
          maxBytes: 12288,
        }) as ProjectSessionTextPage
        excerpt = historyExcerpt(sessionId, version, page)
        const snapshot = { streamId: entry.streamId, sourceRevision: page.sourceRevision, snapshotId: 'text-version:' + version }
        fixed = await records.reserve<FixedFork>('fork', requestId, {
          ...source,
          snapshot,
          contributorId: entry.ownerId,
          forkMode: 'context-package',
          textOnly: true,
        })
      }
      preAuthorized = true
    } else {
      exact(raw, ['action', 'projectId', 'requestId'])
      if (!identityVerified) await check()
      const saved = await records.get<FixedFork>('fork', requestId)
      if (!saved || saved.input.projectId !== projectId) throw new Error('Project fork request is not prepared')
      fixed = saved
    }

    if (!preAuthorized && resolvedDirectoryRoot === undefined) {
      const [, dir] = await Promise.all([
        authorizeFixed(fixed),
        peer('project-management', { action: 'binding.resolve', projectId, ...fixed.input.directory, expectedIdentity: identity }).then(object),
      ])
      if (dir.valid !== true || typeof dir.root !== 'string' || !dir.root) throw new Error('Project work directory is unavailable')
      resolvedDirectoryRoot = dir.root
    } else {
      if (!preAuthorized) await authorizeFixed(fixed)
      if (resolvedDirectoryRoot === undefined) {
        const dir = object(await peer('project-management', {
          action: 'binding.resolve',
          projectId,
          ...fixed.input.directory,
          expectedIdentity: identity,
        }))
        if (dir.valid !== true || typeof dir.root !== 'string' || !dir.root) throw new Error('Project work directory is unavailable')
        resolvedDirectoryRoot = dir.root
      }
    }

    const step = action.slice('project-session.fork.'.length) as ForkStep
    const recordProjectLineage = async (
      candidate: FixedFork,
      context: ProjectSessionContext,
      derivation: unknown,
      origin: 'stream-register' | 'import',
      fallbackTimestamp: string,
    ): Promise<void> => {
      const continuedFrom: ProjectSessionContinuedFrom = {
        sessionId: candidate.input.sessionId,
        snapshotId: candidate.snapshot.snapshotId,
        streamId: candidate.snapshot.streamId,
        sourceRevision: candidate.snapshot.sourceRevision,
        originAuthorId: candidate.contributorId,
        ...(candidate.originTitle ? { originTitle: candidate.originTitle } : {}),
        origin,
        recordedAt: typeof (derivation as { recordedAt?: unknown })?.recordedAt === 'string'
          ? (derivation as { recordedAt: string }).recordedAt
          : fallbackTimestamp,
      }
      await records.reserve('lineage', JSON.stringify([projectId, context.bindingId]), continuedFrom)
      this.rememberLineage(JSON.stringify([identity.subject, identity.serviceBindingId, projectId, context.bindingId]), continuedFrom)
    }

    return await this.forkEngine.execute({
      step,
      requestId,
      identity,
      authority,
      fixed,
      directoryRoot: resolvedDirectoryRoot,
      excerpt,
      peer,
      adapter: {
        scopeKey: projectId,
        failureBucket: 'fork-failure',
        completionBucket: 'fork-completion',
        materializePrefix: 'fork-',
        records,
        authorize: authorizeFixed,
        receiptIdentity: candidate => ({ projectId, directory: candidate.input.directory }),
        buildContextPlan: (reqId, candidate, ex): ContextPackagePlan => ({
          projectId,
          owner: candidate.input.owner,
          directory: candidate.input.directory,
          configuration: candidate.input.configuration,
          manifest: buildForkContextManifest(reqId, candidate, ex, 'project-session-fork', { projectId }),
        }),
        preserveCompletion: (updated, previous) => ({
          ...updated,
          ...(previous.projectSessionId ? { projectSessionId: previous.projectSessionId } : {}),
          ...(previous.context ? { context: previous.context } : {}),
          ...(previous.derivation !== undefined ? { derivation: previous.derivation } : {}),
        }),
        canCompleteContext: (_candidate, result) => Boolean(result.historyLoaded && result.native?.sessionId),
        completeContextFork: async (reqId, candidate, result, currentStep) => {
          const completion = await records.get<Pick<ProjectSessionForkReceipt, 'projectSessionId' | 'context' | 'derivation'>>('fork-completion', reqId)
          if (completion) return { ...result, ...completion }
          if (currentStep === 'get') await authorizeFixed(candidate)
          const { context, instanceId } = await assign(projectId, result.native!.sessionId, candidate.input.owner)
          const derivation = await service({
            ...candidate.context,
            action: 'shared-session.derivation.record',
            operationId: 'fork-' + projectRecordHash(reqId),
            parentTextVersion: candidate.input.textVersion,
            child: { adapterId: sourceAdapterFor(candidate.input.owner), instanceId, nativeSessionId: result.native!.sessionId },
            requestId: reqId,
          })
          const completed = await records.reserve('fork-completion', reqId, {
            projectSessionId: context.bindingId,
            context,
            derivation,
          })
          await recordProjectLineage(candidate, context, derivation, 'stream-register', '1970-01-01T00:00:00.000Z')
          return { ...result, ...completed }
        },
        completeNativeFork: async (reqId, candidate, result, native, invokedLoad) => {
          if (invokedLoad) await authorizeFixed(candidate)
          const { context, instanceId } = await assign(projectId, native.native.sessionId, native.owner)
          const derivation = await service({
            ...candidate.context,
            action: 'shared-session.derivation.record',
            operationId: 'fork-' + projectRecordHash(reqId),
            parentSnapshotId: candidate.snapshot.snapshotId,
            child: { adapterId: sourceAdapterFor(native.owner), instanceId, nativeSessionId: native.native.sessionId },
            requestId: reqId,
          })
          const completed = await records.reserve('fork-completion', reqId, { projectSessionId: context.bindingId, context, derivation })
          await recordProjectLineage(candidate, context, derivation, 'import', new Date().toISOString())
          return { ...result, ...completed }
        },
      },
    })
  }
}
