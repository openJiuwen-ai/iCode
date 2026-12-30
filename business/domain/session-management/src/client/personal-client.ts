// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import {
  forkMode as selectedMode,
  historyExcerpt,
  isValidSessionSnapshotFormat,
  type PersonalSessionContext,
  type PersonalSessionDirectorySuggestion,
  type PersonalSessionEntry,
  type PersonalSessionForkInput,
  type PersonalSessionForkReceipt,
  type PersonalSessionInspectResult,
  type PersonalSessionLocation,
  type PersonalSessionPresenceResult,
  type PersonalSessionResumeResult,
  type ProjectSessionTextPage,
  type SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'
import type { ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import {
  DATA_PLATFORM_COMPONENT_ID,
  SERVER_COMPONENT_ID,
  isDataPlatformActive,
  resolveSessionInstanceId,
  sourceAdapterFor,
} from './client-runtime.js'
import { SessionForkEngine, buildForkContextManifest, type ForkStep } from './fork-engine.js'
import {
  canonical,
  exact,
  id,
  isNotFoundError,
  isUnsupportedExportCapabilityError,
  loadSelectableWorkInstances,
  object,
  owner,
  resolveExistingDirectory,
  tryExistingDirectory,
} from './fork-helpers.js'
import { findExistingLocalSessionIds, locateLocalSessionFile } from './local-session-locator.js'
import { SessionMaterializer } from './materialize.js'
import { ProjectSessionRecords, projectRecordHash } from './project-records.js'

interface PersonalDirectoryBinding {
  bindingId: string
  revision: number
  root: string
}

type FixedPersonalFork = {
  input: PersonalSessionForkInput
  directory: { kind: 'local'; bindingId: string; expectedRevision: number; root: string }
  context?: PersonalSessionContext
  contributorId: string
  originTitle?: string
} & (
  { textOnly: true; forkMode: 'context-package'; snapshot: { streamId: string; sourceRevision: number; snapshotId: string } }
  | { textOnly?: false; forkMode?: 'native-import'; context: PersonalSessionContext; snapshot: SharedSnapshotRef }
)

const IMMEDIATE_INVOKE_BOUND_ACTIONS = new Set([
  'personal-session.get',
  'personal-session.text.read',
  'personal-session.fork.prepare',
])

export const isPersonalSessionAction = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const action = record.action
  if (typeof action !== 'string') return false
  if (action.startsWith('personal-session.')) return true
  if (action === 'context.directory.resolve') return true
  if (action === 'context.authorize' && 'sessionShareId' in record && !('projectId' in record)) return true
  return false
}

function validatePersonalTextSource(
  fixed: FixedPersonalFork,
  live: Record<string, unknown>,
  subject: string,
): void {
  if (
    !fixed.input.textVersion
    || live.streamId !== fixed.snapshot.streamId
    || live.ownerId !== subject
    || live.ownerId !== fixed.contributorId
    || live.hasTextIndex !== true
  ) {
    throw new Error('Fixed personal session changed')
  }
}

export class PersonalSessionClient {
  private readonly forkEngine: SessionForkEngine<FixedPersonalFork, PersonalSessionForkReceipt>
  private readonly hasDataPlatform: () => boolean

  constructor(
    private readonly config: Pick<ClientPluginConfig, 'dataDir' | 'businessUrl' | 'dependencies' | 'launcher' | 'components'>,
    materializer: SessionMaterializer,
    hasDataPlatform?: () => boolean,
    private readonly repositories?: () => Promise<Array<{ root: string }>>,
    private readonly readCachedLocalSessionIds?: () => ReadonlySet<string>,
  ) {
    this.forkEngine = new SessionForkEngine(config, materializer)
    this.hasDataPlatform = hasDataPlatform ?? (() => isDataPlatformActive(config))
  }

  private async readOptionalPeerContext(peer: CallClientPlugin): Promise<{
    repositories: Array<{ root: string }>
    cachedSessionIds?: Set<string>
  }> {
    if (!this.hasDataPlatform()) return { repositories: [] }
    const raw = object(await peer(DATA_PLATFORM_COMPONENT_ID, { action: 'collection.context.get' }))
    const repositories: Array<{ root: string }> = []
    if (Array.isArray(raw.repositories)) {
      for (const item of raw.repositories) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const root = (item as { root?: unknown }).root
        if (typeof root === 'string' && root) repositories.push({ root })
      }
    }
    let cachedSessionIds: Set<string> | undefined
    if (Array.isArray(raw.cachedSessionIds)) {
      cachedSessionIds = new Set<string>()
      for (const entry of raw.cachedSessionIds) {
        if (typeof entry === 'string' && entry) cachedSessionIds.add(entry)
      }
    }
    return { repositories, ...(cachedSessionIds ? { cachedSessionIds } : {}) }
  }

  private async probeLocalResume(
    sessionId: string,
    rawInstances: Array<Record<string, unknown>>,
    peer: CallClientPlugin,
  ): Promise<{ localResume: PersonalSessionInspectResult['localResume']; title?: string }> {
    let missingDirReason: string | undefined
    for (const instance of rawInstances) {
      if (instance.disabledReason) continue
      let instanceOwner: SessionOwner
      try {
        instanceOwner = owner(instance.owner)
      } catch {
        continue
      }
      let capabilities: Record<string, unknown>
      try {
        capabilities = object(await peer('agent-management', { action: 'session.export.capabilities', owner: instanceOwner }))
      } catch (error) {
        if (isUnsupportedExportCapabilityError(error)) continue
        throw error
      }
      if (!isValidSessionSnapshotFormat(capabilities.format)) continue
      const source = capabilities.source && typeof capabilities.source === 'object' && !Array.isArray(capabilities.source)
        ? capabilities.source as Record<string, unknown>
        : undefined
      const sessionsRoot = source?.sessionsRoot
      if (typeof sessionsRoot !== 'string' || !isAbsolute(sessionsRoot) || sessionsRoot.includes('\0')) continue
      const resolvedRoot = await tryExistingDirectory(sessionsRoot)
      if (!resolvedRoot) continue
      const filePath = await locateLocalSessionFile(capabilities.format, resolvedRoot, sessionId)
      if (!filePath) continue
      const inspected = object(await peer('agent-management', {
        action: 'session.snapshot.inspect',
        owner: instanceOwner,
        filePath,
      }))
      const inspectedCwd = typeof inspected.cwd === 'string' ? inspected.cwd.trim() : ''
      const inspectedTitle = typeof inspected.title === 'string' ? inspected.title.trim() : undefined
      if (!inspectedCwd) {
        missingDirReason ??= '原会话未记录工作目录'
        continue
      }
      const existingCwd = await tryExistingDirectory(inspectedCwd)
      if (!existingCwd) {
        missingDirReason ??= `原会话工作目录已不存在：${inspectedCwd}`
        continue
      }
      return {
        localResume: {
          available: true,
          owner: instanceOwner,
          instanceName: typeof instance.name === 'string' ? instance.name : instanceOwner.adapterId,
          cwd: existingCwd,
        },
        ...(inspectedTitle ? { title: inspectedTitle } : {}),
      }
    }
    return {
      localResume: {
        available: false,
        reason: missingDirReason ?? '本机未找到原会话，可能来自其他设备',
      },
    }
  }

  private async resolveBoundDirectory(
    records: ProjectSessionRecords,
    bindingId: string,
    expectedRevision: number,
  ): Promise<{ valid: boolean; root: string; binding: { bindingId: string; revision: number } }> {
    const saved = await records.get<PersonalDirectoryBinding>('personal-directory', bindingId)
    if (!saved || saved.bindingId !== bindingId || saved.revision !== expectedRevision) {
      return { valid: false, root: '', binding: { bindingId, revision: expectedRevision } }
    }
    const liveRoot = await tryExistingDirectory(saved.root)
    if (!liveRoot || liveRoot !== saved.root) {
      return { valid: false, root: saved.root, binding: { bindingId: saved.bindingId, revision: saved.revision } }
    }
    return { valid: true, root: saved.root, binding: { bindingId: saved.bindingId, revision: saved.revision } }
  }

  async call(value: unknown, call: CallClientPlugin): Promise<unknown> {
    const raw = { ...object(value) }
    const expected = raw.expectedIdentity
    delete raw.expectedIdentity
    if (Buffer.byteLength(JSON.stringify(raw)) > 32768) throw new Error('Personal session request exceeds byte budget')
    const action = String(raw.action)
    const canDeferIdentityCheck = expected !== undefined && (
      IMMEDIATE_INVOKE_BOUND_ACTIONS.has(action)
      || action === 'personal-session.fork.get'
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
    const records = new ProjectSessionRecords(this.config.dataDir, identity)

    if (action === 'personal-session.get' || action === 'personal-session.text.read') {
      return service(raw)
    }

    if (action === 'context.directory.resolve') {
      exact(raw, ['action', 'bindingId', 'expectedRevision'])
      const bindingId = id(raw.bindingId)
      const expectedRevision = Number(raw.expectedRevision)
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new Error('Invalid local directory revision')
      }
      const resolved = await this.resolveBoundDirectory(records, bindingId, expectedRevision)
      return {
        contractVersion: 1,
        subject: identity.subject,
        valid: resolved.valid,
        root: resolved.root,
        binding: resolved.binding,
      }
    }

    if (action === 'context.authorize') {
      exact(raw, ['action', 'sessionShareId', 'requestId'])
      if (!this.config.businessUrl) throw new Error('A bound service is required')
      const serviceBinding = new URL(this.config.businessUrl).href
      if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) {
        throw new Error('Account service binding changed')
      }
      const saved = await records.get<FixedPersonalFork>('personal-fork', id(raw.requestId))
      if (!saved || saved.input.sessionId !== id(raw.sessionShareId)) {
        throw new Error('Personal fork context is not prepared')
      }
      if (saved.textOnly) {
        const live = object(await service({ action: 'personal-session.get', sessionId: saved.input.sessionId }))
        validatePersonalTextSource(saved, live, identity.subject)
      } else {
        const current = object(await service({
          ...saved.context,
          action: 'shared-session.snapshot.get',
          snapshotId: saved.snapshot.snapshotId,
        }))
        if (canonical(current.snapshotRef) !== canonical(saved.snapshot) || current.contributorId !== saved.contributorId) {
          throw new Error('Fixed personal snapshot changed')
        }
      }
      return { subject: identity.subject, serviceBinding }
    }

    if (action === 'personal-session.presence') {
      exact(raw, ['action', 'sessionIds'], ['includeDerivations'])
      if (raw.includeDerivations !== undefined && typeof raw.includeDerivations !== 'boolean') throw new Error('includeDerivations must be boolean')
      if (!Array.isArray(raw.sessionIds) || raw.sessionIds.length > 500) {
        throw new Error('sessionIds must be an array of at most 500 session IDs')
      }
      const uniqueIds: string[] = []
      const seen = new Set<string>()
      for (const item of raw.sessionIds) {
        if (typeof item !== 'string' || !item.trim() || item.trim().length > 128) {
          throw new Error('sessionIds must contain non-empty session ID strings')
        }
        const trimmed = item.trim()
        if (!seen.has(trimmed)) {
          seen.add(trimmed)
          uniqueIds.push(trimmed)
        }
      }
      const locations: Record<string, PersonalSessionLocation> = {}
      const cached = this.readCachedLocalSessionIds
        ? this.readCachedLocalSessionIds()
        : (await this.readOptionalPeerContext(peer)).cachedSessionIds
      let remaining: string[] = []
      for (const sessionId of uniqueIds) {
        if (cached && (cached.has(sessionId) || cached.has(sessionId.toLowerCase()))) {
          locations[sessionId] = 'local'
        } else {
          remaining.push(sessionId)
        }
      }
      if (remaining.length > 0) {
        const workInventory = await loadSelectableWorkInstances(peer)
        for (const instance of workInventory.rawInstances) {
          if (!remaining.length) break
          if (instance.disabledReason) continue
          let instanceOwner: SessionOwner
          try {
            instanceOwner = owner(instance.owner)
          } catch {
            continue
          }
          let capabilities: Record<string, unknown>
          try {
            capabilities = object(await peer('agent-management', { action: 'session.export.capabilities', owner: instanceOwner }))
          } catch (error) {
            if (isUnsupportedExportCapabilityError(error)) continue
            throw error
          }
          if (!isValidSessionSnapshotFormat(capabilities.format)) continue
          const source = capabilities.source && typeof capabilities.source === 'object' && !Array.isArray(capabilities.source)
            ? capabilities.source as Record<string, unknown>
            : undefined
          const sessionsRoot = source?.sessionsRoot
          if (typeof sessionsRoot !== 'string' || !isAbsolute(sessionsRoot) || sessionsRoot.includes('\0')) continue
          const resolvedRoot = await tryExistingDirectory(sessionsRoot)
          if (!resolvedRoot) continue
          const matched = await findExistingLocalSessionIds(capabilities.format, resolvedRoot, remaining)
          if (matched.size > 0) {
            for (const matchedId of matched) locations[matchedId] = 'local'
            remaining = remaining.filter(sessionId => !matched.has(sessionId))
          }
        }
      }
      for (const sessionId of remaining) locations[sessionId] = 'cloud'
      const localCount = uniqueIds.reduce((count, sessionId) => count + (locations[sessionId] === 'local' ? 1 : 0), 0)
      const result: PersonalSessionPresenceResult = { locations, localCount }
      if (raw.includeDerivations === true && uniqueIds.length) {
        result.derivedAt = object(await service({ action: 'personal-session.derivations', sessionIds: uniqueIds })) as Record<string, string>
      }
      return result
    }

    if (action === 'personal-session.inspect') {
      exact(raw, ['action', 'sessionId'])
      const sessionId = id(raw.sessionId)
      const [workInventory, cloudResult, knownRepos] = await Promise.all([
        loadSelectableWorkInstances(peer),
        service({ action: 'personal-session.get', sessionId })
          .then(result => object(result) as unknown as PersonalSessionEntry)
          .catch(error => {
            if (isNotFoundError(error)) return undefined
            throw error
          }),
        this.repositories
          ? this.repositories()
          : this.readOptionalPeerContext(peer).then(ctx => ctx.repositories),
      ])
      const probe = await this.probeLocalResume(sessionId, workInventory.rawInstances, peer)
      const cloudSnapshot = cloudResult?.latestReadySnapshotRef
      const sourceCwd = cloudSnapshot?.descriptor.source?.cwd ?? cloudResult?.cwd
      const nativeFormat = cloudSnapshot?.descriptor.native?.format
      const cloud: PersonalSessionInspectResult['cloud'] = cloudResult
        ? {
            available: true,
            ...(cloudSnapshot ? { snapshot: cloudSnapshot } : {}),
            hasTextIndex: Boolean(cloudResult.hasTextIndex),
            ...(cloudResult.textVersion ? { textVersion: cloudResult.textVersion } : {}),
            ...(cloudResult.textSyncedAt ? { textSyncedAt: cloudResult.textSyncedAt } : {}),
            ...(nativeFormat ? { nativeFormat } : {}),
            ...(sourceCwd ? { sourceCwd } : {}),
            ...(cloudResult.syncedAt ? { syncedAt: cloudResult.syncedAt } : {}),
          }
        : { available: false, hasTextIndex: false }

      const seenDirs = new Set<string>()
      const directories: PersonalSessionDirectorySuggestion[] = []
      const addDirectory = (dirPath: string | undefined, source: 'original' | 'repository') => {
        if (!dirPath || seenDirs.has(dirPath)) return
        seenDirs.add(dirPath)
        directories.push({ path: dirPath, source })
      }
      if (probe.localResume.available && probe.localResume.cwd) {
        addDirectory(probe.localResume.cwd, 'original')
      }
      if (sourceCwd) {
        const existingSourceCwd = await tryExistingDirectory(sourceCwd)
        if (existingSourceCwd) addDirectory(existingSourceCwd, 'original')
      }
      for (const repo of knownRepos) {
        const existingRepoRoot = await tryExistingDirectory(repo.root)
        if (existingRepoRoot) addDirectory(existingRepoRoot, 'repository')
      }

      const result: PersonalSessionInspectResult = {
        sessionId,
        title: cloudResult?.title || probe.title || sessionId,
        localResume: probe.localResume,
        cloud,
        instances: workInventory.instances as PersonalSessionInspectResult['instances'],
        directories,
      }
      return result
    }

    if (action === 'personal-session.resume') {
      exact(raw, ['action', 'sessionId', 'owner', 'cwd'])
      const sessionId = id(raw.sessionId)
      const targetOwner = owner(raw.owner)
      const resolvedCwd = await resolveExistingDirectory(raw.cwd)
      const reply = object(await peer('agent-management', {
        action: 'work.native.return',
        owner: targetOwner,
        sessionId,
        cwd: resolvedCwd,
      }))
      const result: PersonalSessionResumeResult = {
        status: String(reply.status ?? ''),
        ...(typeof reply.message === 'string' && reply.message ? { message: reply.message } : {}),
        ...(typeof reply.instructions === 'string' && reply.instructions ? { instructions: reply.instructions } : {}),
        sessionId,
        cwd: resolvedCwd,
      }
      return result
    }

    if (!['personal-session.fork.prepare', 'personal-session.fork.get', 'personal-session.fork.load', 'personal-session.fork.open'].includes(action)) {
      throw new Error(`unknown action ${action}`)
    }
    const requestId = id(raw.requestId)
    if (!this.config.businessUrl) throw new Error('A bound service is required')
    const serviceBinding = new URL(this.config.businessUrl).href
    if (identity.serviceBindingId !== 'sha256:' + createHash('sha256').update(serviceBinding).digest('hex')) {
      throw new Error('Account service binding changed')
    }
    const authority = { subject: identity.subject, serviceBinding }
    const authorizeFixed = async (candidate: FixedPersonalFork) => {
      if (candidate.textOnly) {
        const live = object(await service({ action: 'personal-session.get', sessionId: candidate.input.sessionId }))
        validatePersonalTextSource(candidate, live, identity.subject)
        return
      }
      const current = object(await service({
        ...candidate.context,
        action: 'shared-session.snapshot.get',
        snapshotId: candidate.snapshot.snapshotId,
      }))
      if (canonical(current.snapshotRef) !== canonical(candidate.snapshot) || current.contributorId !== candidate.contributorId) {
        throw new Error('Fixed personal snapshot changed')
      }
    }

    if (action === 'personal-session.fork.get') {
      exact(raw, ['action', 'requestId'], ['sessionId'])
      const cached = await this.forkEngine.tryCachedGet(identity, 'personal', requestId, async candidate => {
        if (raw.sessionId !== undefined && id(raw.sessionId) !== candidate.input.sessionId) {
          throw new Error('Personal fork session differs from prepared request')
        }
        await authorizeFixed(candidate)
      })
      if (cached) return cached
    }

    let excerpt: ReturnType<typeof historyExcerpt> | undefined
    let fixed: FixedPersonalFork
    let preAuthorized = false
    let resolvedDirectoryRoot: string | undefined

    if (action === 'personal-session.fork.prepare') {
      exact(raw, ['action', 'sessionId', 'requestId', 'owner', 'directoryPath', 'configuration'], ['snapshotId', 'mode', 'textVersion'])
      const mode = selectedMode(raw)
      const configuration = object(raw.configuration)
      exact(configuration, ['role', 'model'])
      if (['role', 'model'].some(key => typeof configuration[key] !== 'string' || !configuration[key] || String(configuration[key]).length > 4096)) {
        throw new Error('Invalid recipient configuration')
      }
      const requestedSnapshotId = raw.snapshotId !== undefined ? id(raw.snapshotId) : undefined
      const sessionId = id(raw.sessionId)
      const [entry, directoryRoot] = await Promise.all([
        service({ action: 'personal-session.get', sessionId }).then(result => object(result) as unknown as PersonalSessionEntry),
        resolveExistingDirectory(raw.directoryPath),
      ])
      if (entry.ownerId !== identity.subject) throw new Error('Personal session does not belong to current account')
      resolvedDirectoryRoot = directoryRoot
      const dirBindingId = `pdir-${projectRecordHash(directoryRoot).slice(0, 32)}`
      await records.reserve<PersonalDirectoryBinding>('personal-directory', dirBindingId, {
        bindingId: dirBindingId,
        revision: 1,
        root: directoryRoot,
      })
      const directory = { kind: 'local' as const, bindingId: dirBindingId, expectedRevision: 1, root: directoryRoot }
      const prior = await records.get<FixedPersonalFork>('personal-fork', requestId)
      const input: PersonalSessionForkInput = {
        action: 'personal-session.fork.prepare',
        sessionId,
        requestId,
        owner: owner(raw.owner),
        directoryPath: directoryRoot,
        configuration: { role: String(configuration.role), model: String(configuration.model) },
      }
      const personalContext: PersonalSessionContext | undefined = entry.scope && entry.bindingId && entry.scopeRevision
        ? { scope: entry.scope, bindingId: entry.bindingId, scopeRevision: entry.scopeRevision }
        : undefined
      const source = {
        input,
        directory,
        ...(personalContext ? { context: personalContext } : {}),
        ...(prior?.originTitle ? { originTitle: prior.originTitle } : !prior && entry.title ? { originTitle: entry.title } : {}),
      }
      if (mode === 'native') {
        if (!personalContext) throw new Error('Personal session snapshot binding is unavailable')
        input.snapshotId = requestedSnapshotId
        const snapshot = object(await service({ ...personalContext, action: 'shared-session.snapshot.get', snapshotId: requestedSnapshotId }))
        if (typeof snapshot.contributorId !== 'string' || snapshot.contributorId !== identity.subject) {
          throw new Error('Personal snapshot owner mismatch')
        }
        const snapshotRef = snapshot.snapshotRef as SharedSnapshotRef
        const caps = object(await peer('agent-management', { action: 'session.import.capabilities', owner: input.owner }))
        if (!snapshotRef.descriptor.native?.format || caps.supported !== true || caps.format !== snapshotRef.descriptor.native.format) {
          throw new Error('Selected Agent does not support native session import')
        }
        fixed = await records.reserve<FixedPersonalFork>('personal-fork', requestId, {
          ...source,
          context: personalContext,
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
          action: 'personal-session.text.read',
          sessionId,
          view: 'qa',
          version,
          lastTurns: 16,
          maxBytes: 12288,
        }) as ProjectSessionTextPage
        excerpt = historyExcerpt(sessionId, version, page)
        const snapshot = { streamId: entry.streamId, sourceRevision: page.sourceRevision, snapshotId: 'text-version:' + version }
        fixed = await records.reserve<FixedPersonalFork>('personal-fork', requestId, {
          ...source,
          snapshot,
          contributorId: entry.ownerId,
          forkMode: 'context-package',
          textOnly: true,
        })
      }
      preAuthorized = true
    } else {
      exact(raw, ['action', 'requestId'], ['sessionId'])
      if (!identityVerified) await check()
      const saved = await records.get<FixedPersonalFork>('personal-fork', requestId)
      if (!saved) throw new Error('Personal fork request is not prepared')
      if (raw.sessionId !== undefined && id(raw.sessionId) !== saved.input.sessionId) {
        throw new Error('Personal fork session differs from prepared request')
      }
      fixed = saved
    }

    if (!preAuthorized) {
      const [, dir] = await Promise.all([
        authorizeFixed(fixed),
        this.resolveBoundDirectory(records, fixed.directory.bindingId, fixed.directory.expectedRevision),
      ])
      if (!dir.valid || !dir.root) throw new Error('Selected local work directory is unavailable')
      resolvedDirectoryRoot = dir.root
    } else if (resolvedDirectoryRoot === undefined) {
      const dir = await this.resolveBoundDirectory(records, fixed.directory.bindingId, fixed.directory.expectedRevision)
      if (!dir.valid || !dir.root) throw new Error('Selected local work directory is unavailable')
      resolvedDirectoryRoot = dir.root
    }

    const step = action.slice('personal-session.fork.'.length) as ForkStep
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
        scopeKey: 'personal',
        failureBucket: 'personal-fork-failure',
        completionBucket: 'personal-fork-completion',
        materializePrefix: 'pfork-',
        records,
        authorize: authorizeFixed,
        receiptIdentity: candidate => ({ sessionId: candidate.input.sessionId, directory: candidate.directory }),
        buildContextPlan: (reqId, candidate, ex): ContextPackagePlan => ({
          sessionShareId: candidate.input.sessionId,
          owner: candidate.input.owner,
          directory: {
            kind: 'local',
            bindingId: candidate.directory.bindingId,
            expectedRevision: candidate.directory.expectedRevision,
          },
          configuration: candidate.input.configuration,
          manifest: buildForkContextManifest(reqId, candidate, ex, 'personal-session-fork'),
        }),
        preserveCompletion: (updated, previous) => ({
          ...updated,
          ...(previous.derivation !== undefined ? { derivation: previous.derivation } : {}),
        }),
        canCompleteContext: (candidate, result) => Boolean(result.historyLoaded && result.native?.sessionId && candidate.context),
        completeContextFork: async (reqId, candidate, result, currentStep) => {
          const completion = await records.get<Pick<PersonalSessionForkReceipt, 'derivation'>>('personal-fork-completion', reqId)
          if (completion) return { ...result, ...completion }
          if (currentStep === 'get') await authorizeFixed(candidate)
          const instanceId = await resolveSessionInstanceId(this.config.dataDir, identity, peer, this.hasDataPlatform())
          const derivation = await service({
            ...candidate.context,
            action: 'shared-session.derivation.record',
            operationId: 'pfork-' + projectRecordHash(reqId),
            parentTextVersion: candidate.input.textVersion,
            child: { adapterId: sourceAdapterFor(candidate.input.owner), instanceId, nativeSessionId: result.native!.sessionId },
            requestId: reqId,
          })
          const completed = await records.reserve('personal-fork-completion', reqId, { derivation })
          return { ...result, ...completed }
        },
        completeNativeFork: async (reqId, candidate, result, native, invokedLoad) => {
          if (invokedLoad) await authorizeFixed(candidate)
          const instanceId = await resolveSessionInstanceId(this.config.dataDir, identity, peer, this.hasDataPlatform())
          const derivation = await service({
            ...candidate.context,
            action: 'shared-session.derivation.record',
            operationId: 'pfork-' + projectRecordHash(reqId),
            parentSnapshotId: candidate.snapshot.snapshotId,
            child: { adapterId: sourceAdapterFor(native.owner), instanceId, nativeSessionId: native.native.sessionId },
            requestId: reqId,
          })
          const completed = await records.reserve('personal-fork-completion', reqId, { derivation })
          return { ...result, ...completed }
        },
      },
    })
  }
}
