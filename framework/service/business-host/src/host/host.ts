// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ResourceMeter, type CallSample, type ResourceTransfer } from '../runtime/resource-meter.js'
import { safeContentError } from '../../../../shared/http/content-stream.js'
import { ContentStreamError, type ContentDownloadPlan, type ContentDownloadPlanItemRequest, type ContentReference, type ContentObjectDescriptor, type ContentUploadObjectDescriptor, type ContentUploadPlan, type ContentUploadPlanItemRequest } from '../../../../shared/plugin-contracts/content-stream.js'
import { checkedContentReference, checkedContentResolution, checkedContentUploadResolution, checkedContentStreamDeclaration } from '../../../../shared/plugin-validation/content-stream.js'
import type { DownloadAccess, UploadAccess } from '../../../../shared/plugin-contracts/object-storage.js'
import type { PluginIsolationObservation } from '../../../../shared/plugin-contracts/isolation-observation.js'
import { dependencyOrder } from '../../../../shared/plugin-validation/dependency-order.js'
import type { RuntimeConfigValues } from '../../../../shared/plugin-contracts/configuration.js'
import type { ServerInstallationServices, ServerDeploymentExecution, ServerActivationOperation } from '../contracts/installation.js'
import type { InstalledToolState, ToolInventory, ToolReceipt } from '../../../../shared/component-contracts/tool-inventory.js'
import type { ServerArtifact } from '../../../../../operations/applications/deployment/contracts/server-artifact.js'
import type { ServiceDeploymentRequest } from '../../../../../operations/applications/deployment/contracts/service-deployment.js'
import type { BusinessPrincipal, ServerAuthorization, ManagementSnapshot, PluginCaller, ServerPluginCodeHub, ServerPluginGitCode, ServerPluginGitHub, ServerPluginScm, ServerWebhookRequest, ServerWebhookResponse } from '../../../../shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../shared/plugin-contracts/calls.js'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { ComponentInstallation, ComponentState } from '../../../../shared/component-contracts/component-state.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

import { pluginDependencyError, checkPluginCall, checkDependencies } from '../../../../shared/plugin-validation/runtime-policy.js'
import { checkedDependencyDeclarations } from '../../../../shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../../shared/dependencies/dependencies.js'
import { checkedApiTokenDelegationDeclarations, checkedApiTokenRegistrySnapshot, checkedApiTokenScopeDeclarations, type ApiTokenRegisteredDelegation, type ApiTokenRegisteredScope, type ApiTokenRegistrySnapshot } from '../../../../shared/plugin-contracts/api-tokens.js'
import { assertUniqueExtensionImplementations, checkedExtensionRegistrySnapshot, type ExtensionProviderEntry, type ExtensionRegistrySnapshot } from '../../../../shared/plugin-contracts/extensions.js'
import { stageSideloadServerFiles } from '../../../../shared/plugin-sideload/sideload.js'
import { within } from '../../../../shared/deadline/deadline.js'
import { IsolatedPlugin, type PluginDatabaseTarget } from '../../../../shared/plugin-isolation/isolated-plugin.js'
import { withinPluginExecution } from '../../../../shared/plugin-isolation/execution.js'
import type { PluginDatabases } from '../database/plugin-database.js'
import type { PluginObjectStorages } from '../object-storage/gateway.js'
import type { PluginObjectStorageTarget } from '../../../../shared/plugin-contracts/object-storage.js'
import type { ArtifactStream } from '../../../../shared/http/http.js'
import type { BackgroundJobBatch, BackgroundJobService } from '../contracts/background-jobs.js'
import type { DependencyInitializationService } from '../../../../shared/plugin-contracts/dependency-initialization.js'
import { assertSafeInitializationApply, initializationConfig, initializeBundleDependencies, validateInitializationInventory } from './dependency-initialization.js'

const observationHeaders = (context: Context) => context.observe?.headers() ?? {}

export class SnapshotUnavailableError extends Error {
  constructor(readonly componentId: string, readonly reason: 'not-loaded' | 'changing' | 'closing' | 'restoring' | 'unsupported') { super(`management snapshot unavailable for ${componentId}: ${reason}`) }
}

interface ServerService extends DependencyInitializationService {
  version: string
  health(): unknown
  call(input: unknown, options?: { principal?: BusinessPrincipal; callPlugin?: CallBusinessPlugin; caller?: PluginCaller; signal?: AbortSignal; timeoutMs?: number; transfer?: ResourceTransfer }): Promise<unknown>
  background?(input: unknown, principal: BusinessPrincipal, callPlugin: CallBusinessPlugin, signal?: AbortSignal): Promise<unknown>
  authorize?(request: ServerAuthorization, signal?: AbortSignal): Promise<BusinessPrincipal | null>
  managementSnapshot?: ManagementSnapshot
  artifact?(artifactId: string): Promise<{ path: string; contentType?: string; fileName: string; sha256: string }>
  configure?(values: RuntimeConfigValues): Promise<unknown>
  webhook?(request: ServerWebhookRequest): Promise<ServerWebhookResponse>
}

interface LoadedServerBundle {
  recovery?: Promise<void>
  calledDependencies?: Set<string>
  rejectedDependency?: string
  sideload?: true
  ephemeralCleanup?: () => Promise<void>
  release: ReleaseManifest
  artifact: ServerArtifact
  fiber: IsolatedPlugin
  database?: PluginDatabaseTarget
  objectStorage?: PluginObjectStorageTarget
  service: ServerService
  bytes: Buffer
  active: number
  drained: Set<() => void>
}

type ServerRevision = Pick<LoadedServerBundle, 'release' | 'bytes'>

const name = /^[a-z0-9][a-z0-9-]{0,127}$/
const SERVER_CONFIG_HOST_APIS = new Set(['server-v2', 'server-v3', 'server-v4', 'server-v5'])

function buildApiTokenRegistrySnapshot(artifacts: readonly ServerArtifact[], revision: number): ApiTokenRegistrySnapshot {
  const scopes: ApiTokenRegisteredScope[] = []
  const delegations: ApiTokenRegisteredDelegation[] = []
  for (const artifact of artifacts) {
    const sourceKind = artifact.sourceKind ? { sourceKind: artifact.sourceKind } : {}
    for (const scope of checkedApiTokenScopeDeclarations(
      artifact.apiTokenScopes,
      artifact.sourceKind === 'third-party'
        ? { sourceKind: 'third-party', componentId: artifact.componentId, scopeId: artifact.pluginScope?.id }
        : undefined,
    )) {
      scopes.push({ ...scope, componentId: artifact.componentId, ...sourceKind })
    }
    for (const delegation of checkedApiTokenDelegationDeclarations(artifact.apiTokenDelegations)) {
      delegations.push({ ...delegation, callerComponentId: artifact.componentId, ...sourceKind })
    }
  }
  scopes.sort((left, right) => left.id.localeCompare(right.id))
  delegations.sort((left, right) =>
    left.callerComponentId.localeCompare(right.callerComponentId)
    || left.targetComponentId.localeCompare(right.targetComponentId)
    || Number(left.requireProjectIdMatch !== false) - Number(right.requireProjectIdMatch !== false)
    || left.actions.join(',').localeCompare(right.actions.join(',')),
  )
  return checkedApiTokenRegistrySnapshot({ contractVersion: 1, revision, scopes, delegations })
}

export class ServerBundleHost {
  private readonly resources?: ResourceMeter
  private backgroundJobs?: BackgroundJobService
  private backgroundJobsFactory?: () => Promise<BackgroundJobService>
  private backgroundJobsStarting?: Promise<BackgroundJobService>
  private deploymentExecutor?: ServerDeploymentExecution
  private deploymentOperations?: Set<string>
  private deploymentComponents?: Set<string>
  private loaded = new Map<string, LoadedServerBundle>()
  private previous = new Map<string, ServerRevision>()
  private persistedShadowed = new Map<string, { current: ServerRevision; previous?: ServerRevision }>()
  private apiTokenRegistryRevision = 0
  private apiTokenRegistry: ApiTokenRegistrySnapshot = buildApiTokenRegistrySnapshot([], 0)
  private extensionSnapshotKey = ''
  private extensionSnapshotRevision = 0
  private cleanupErrors = new Map<string, { version: string; message: string }>()
  private toolReceipts = new Map<string, ToolReceipt[]>()

  private changes = new Map<string, Promise<void>>()
  private changing = new Set<string>()
  private get dataDir() { return this.installations.dataDir }
  private get installationInventory() { return this.installations.inventory }
  private closing = false
  private closePromise?: Promise<void>
  private restoring?: Promise<void>
  private initializationInventory?: ServerArtifact[]
  private get operations() { return this.installationInventory.operations }
  private get pendingOperations() { return this.installationInventory.pendingOperations }
  private operationRequests = new Map<string, { intent: ComponentOperationIntent; result: Promise<ComponentOperationRecord> }>()
  private get operationProofs() { return this.installationInventory.proofs }

  constructor(
    private context: Context,
    private installations: ServerInstallationServices,
    private createObservation: (context: Context) => PluginIsolationObservation,
    _publicKey?: string,
    private drainTimeoutMs = 5_000,
    private executionTimeoutMs = 30_000,
    private lifecycleTimeoutMs = 5_000,
    private databases?: PluginDatabases,
    private objectStorages?: PluginObjectStorages,
    private github?: ServerPluginGitHub,
    private codehub?: ServerPluginCodeHub,
    private runQuietOkSpan?: <T>(name: string, attributes: Record<string, string | number | boolean | undefined>, work: () => Promise<T>) => Promise<T>,
    private gitcode?: ServerPluginGitCode,
    private pluginSecrets?: Readonly<Record<string, Readonly<Record<string, string>>>>,
  ) {
    if (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs <= 0) throw new Error('invalid drain timeout')
    if (!Number.isFinite(executionTimeoutMs) || executionTimeoutMs <= 0) throw new Error('invalid plugin execution timeout')
    if (!Number.isFinite(lifecycleTimeoutMs) || lifecycleTimeoutMs <= 0) throw new Error('invalid plugin lifecycle timeout')
    if (context.observe && context.observe.enabled !== false) this.resources = new ResourceMeter(context.observe)
  }

  setBackgroundJobsFactory(factory: () => Promise<BackgroundJobService>) {
    if (this.backgroundJobsFactory) throw new Error('background job factory already configured')
    this.backgroundJobsFactory = factory
  }
  hasBackgroundCapabilities() { return [...this.loaded.values()].some(bundle => bundle.artifact.sourceKind !== 'third-party' && bundle.release.sourceKind !== 'third-party' && !!bundle.artifact.backgroundJobs) }
  async ensureBackgroundJobs(): Promise<BackgroundJobService> {
    if (this.backgroundJobs) return this.backgroundJobs
    if (!this.backgroundJobsFactory || this.closing) throw new Error('background job capability unavailable')
    this.backgroundJobsStarting ??= this.backgroundJobsFactory().then(jobs => { this.backgroundJobs = jobs; return jobs }).finally(() => { this.backgroundJobsStarting = undefined })
    return this.backgroundJobsStarting
  }
  async runBackgroundBatch(batch: BackgroundJobBatch): Promise<{ more: boolean; cancelled?: boolean }> {
    return withinPluginExecution(batch.execution, () => this.context.observe.run('service.background.batch', { componentId: batch.componentId, jobId: batch.jobId }, () => this.invoke(batch.authorizer, async authority => {
      if (!authority.service.authorize) throw new Error('background authorizer unavailable')
      const authorize = async (componentId: string, input: unknown, caller?: PluginCaller) => {
        const principal = await authority.service.authorize!({ credential: batch.credential, componentId, input, ...(caller ? { caller } : {}) }, batch.signal)
        if (!principal || principal.subject !== batch.subject) throw Object.assign(new Error('background authorization changed'), { status: 401 })
      }
      await authorize(batch.componentId, batch.payload)
      const result = await this.invokeBusiness(batch.componentId, batch.payload, { subject: batch.subject }, [], authorize, batch.signal, true)
      if (!result || typeof result !== 'object' || typeof (result as { more?: unknown }).more !== 'boolean' || ((result as { cancelled?: unknown }).cancelled !== undefined && typeof (result as { cancelled?: unknown }).cancelled !== 'boolean')) throw new Error('invalid background batch response')
      return result as { more: boolean; cancelled?: boolean }
    }))) as Promise<{ more: boolean; cancelled?: boolean }>
  }

  private deployments() {
    return this.deploymentExecutor ??= this.installations.deployment({
      observe: this.context.observe, components: () => this.components(false), validate: (release, bytes) => { this.validateRelease(release, bytes) },
      requiresColdActivation: revisions => this.requiresColdActivation(revisions),
      activate: operations => this.activateDeployment(operations),
      begin: async (operations, components) => {
        if (this.closing || this.restoring || this.changes.size) throw new Error('Service host is busy')
        if (this.deploymentOperations && (operations.size !== this.deploymentOperations.size || [...operations].some(id => !this.deploymentOperations!.has(id)))) throw new Error('another Service deployment owns the host')
        this.deploymentOperations = operations
        this.deploymentComponents = components
        try { await Promise.all([...components].map(id => this.loaded.get(id)).filter((bundle): bundle is LoadedServerBundle => bundle !== undefined).map(bundle => this.drain(bundle))) }
        catch (error) { this.deploymentOperations = undefined; this.deploymentComponents = undefined; throw error }
      },
      end: () => { this.deploymentOperations = undefined; this.deploymentComponents = undefined },
      recoverOperation: async id => {
        const recorded = this.operations.get(id)
        if (!recorded || recorded.status !== 'pending-confirmation') return
        const proof = this.operationProofs.get(recorded.componentId)
        if (proof?.id === id) await this.saveOperation({ ...proof, status: 'completed', updatedAt: new Date().toISOString() })
        else await this.saveOperation({ ...recorded, status: 'failed', error: 'Service restarted before this operation committed an installation', updatedAt: new Date().toISOString() })
      },
      execute: (intent, release, bytes) => this.executeOperation(intent, release, bytes),
    })
  }
  prepareDeployment(request: ServiceDeploymentRequest) { return this.context.observe.run('service.deployment.prepare', { componentId: 'teams-business-host' }, () => this.deployments().prepare(request)) }
  executeDeployment(preparationId: string) { return this.deployments().execute(preparationId) }
  admitDeployment(preparationId: string) { return this.context.observe.run('service.deployment.admit', { componentId: 'teams-business-host', preparationId }, () => this.deployments().admit(preparationId)) }
  restoreDeployment(preparationId: string) { return this.deployments().restore(preparationId) }
  deployment(preparationId: string) { return this.deployments().query(preparationId) }

  private requiresColdActivation(revisions: ServerRevision[]): boolean {
    const inventory = new Map([...this.loaded].map(([id, bundle]) => [id, bundle.artifact]))
    for (const revision of revisions) inventory.set(revision.release.componentId, this.validateRelease(revision.release, revision.bytes))
    const cold = revisions.some(({ release }) => (inventory.get(release.componentId)?.initializationActions
      || this.loaded.get(release.componentId)?.artifact.initializationActions)
      && [...inventory.values(), ...[...this.loaded.values()].map(bundle => bundle.artifact)].some(artifact => artifact.componentId !== release.componentId
        && artifact.dependencies?.some(dependency => dependency.componentId === release.componentId)))
    if (cold) this.validateActivationInventory([...inventory.values()])
    return cold
  }

  private validateActivationInventory(inventory: ServerArtifact[]) {
    validateInitializationInventory(inventory)
    assertUniqueExtensionImplementations(inventory)
    const providers = inventory.map(artifact => ({ id: artifact.componentId, version: artifact.version }))
    for (const artifact of inventory) checkDependencies(artifact.dependencies?.filter(dependency => !dependency.host || dependency.host === 'service'), providers, artifact.componentId)
    buildApiTokenRegistrySnapshot(inventory, 0)
  }

  private persistedSnapshotState(
    loaded: ReadonlyMap<string, LoadedServerBundle>,
    previous: ReadonlyMap<string, ServerRevision>,
    proofs: ReadonlyMap<string, ComponentOperationRecord>,
    shadowed: ReadonlyMap<string, { current: ServerRevision; previous?: ServerRevision }>,
  ) {
    const persistedLoaded = new Map<string, ServerRevision>()
    const persistedPrevious = new Map<string, ServerRevision>()
    const persistedProofs = new Map<string, ComponentOperationRecord>()
    for (const [componentId, bundle] of loaded) {
      if (!bundle.sideload) {
        persistedLoaded.set(componentId, bundle)
        const prev = previous.get(componentId)
        if (prev) persistedPrevious.set(componentId, prev)
      } else {
        const original = shadowed.get(componentId)
        if (original) {
          persistedLoaded.set(componentId, original.current)
          if (original.previous) persistedPrevious.set(componentId, original.previous)
        }
      }
    }
    for (const [componentId, proof] of proofs) {
      if (loaded.get(componentId)?.sideload && !shadowed.has(componentId)) continue
      persistedProofs.set(componentId, proof)
    }
    return { persistedLoaded, persistedPrevious, persistedProofs }
  }

  private peerDiscoveryFor(artifact: ServerArtifact, loaded: ReadonlyMap<string, LoadedServerBundle> = this.loaded): { declared: string[]; active: string[] } {
    const dependencies = checkedDependencyDeclarations(artifact.dependencies, artifact.componentId)
      .filter(dependency => !dependency.host || dependency.host === 'service')
    const declared = dependencies.map(dependency => dependency.componentId).sort()
    const active = dependencies
      .filter(dependency => {
        const provider = loaded.get(dependency.componentId)
        return provider !== undefined && dependencySatisfied(provider.artifact.version, dependency.range)
      })
      .map(dependency => dependency.componentId)
      .sort()
    return { declared, active }
  }

  private extensionRegistrySnapshot(loaded: ReadonlyMap<string, LoadedServerBundle> = this.loaded): ExtensionRegistrySnapshot {
    const entries: ExtensionProviderEntry[] = []
    for (const bundle of loaded.values()) {
      const impls = bundle.artifact.extensions?.implements
      if (!impls?.length) continue
      const active = !this.closing && !this.changing.has(bundle.artifact.componentId) && bundle.fiber.healthy()
      for (const impl of impls) {
        entries.push({
          componentId: bundle.artifact.componentId,
          version: bundle.artifact.version,
          point: impl.point,
          pointVersion: impl.version,
          ...(impl.id !== undefined ? { id: impl.id } : {}),
          ...(impl.capabilities ? { capabilities: [...impl.capabilities] } : {}),
          ...(impl.metadata ? { metadata: structuredClone(impl.metadata) } : {}),
          active,
        })
      }
    }
    entries.sort((a, b) => a.point.localeCompare(b.point) || a.componentId.localeCompare(b.componentId) || (a.id ?? '').localeCompare(b.id ?? ''))
    const key = JSON.stringify(entries)
    if (key !== this.extensionSnapshotKey) { this.extensionSnapshotKey = key; this.extensionSnapshotRevision++ }
    return checkedExtensionRegistrySnapshot({ contractVersion: 1, revision: this.extensionSnapshotRevision, entries })
  }

  private publishLoadedState(): void {
    const extSnapshot = this.extensionRegistrySnapshot()
    for (const bundle of this.loaded.values()) {
      if (!SERVER_CONFIG_HOST_APIS.has(bundle.artifact.hostApi)) continue
      bundle.fiber.publishServerPeers(this.peerDiscoveryFor(bundle.artifact).active)
      bundle.fiber.publishApiTokenRegistry(this.apiTokenRegistry)
      bundle.fiber.publishExtensions(extSnapshot)
    }
  }

  private async activateDeployment(input: ServerActivationOperation[]): Promise<ComponentOperationRecord[]> {
    if (this.closing || this.restoring || this.changes.size || !this.deploymentOperations) throw new Error('Service host is busy')
    let result!: ComponentOperationRecord[]
    this.restoring = this.activateDeploymentWork(input, this.deploymentOperations).then(records => { result = records })
    try { await this.restoring; return result } finally { this.restoring = undefined; this.initializationInventory = undefined }
  }

  private async activateDeploymentWork(input: ServerActivationOperation[], ownedOperations: ReadonlySet<string>): Promise<ComponentOperationRecord[]> {
    if (!input.length || input.length > 256 || new Set(input.map(item => item.intent.componentId)).size !== input.length
      || new Set(input.map(item => item.intent.id)).size !== input.length || new Set(input.map(item => item.intent.action)).size !== 1
      || new Set(input.map(item => item.intent.guard?.changeSetId)).size !== 1) throw new Error('unique frozen cold activation operations required')
    const operations = input.map(item => ({ intent: structuredClone(item.intent), ...(item.release ? { release: structuredClone(item.release) } : {}), ...(item.bytes ? { bytes: Buffer.from(item.bytes) } : {}) }))
    for (const { intent, release, bytes } of operations) {
      this.installations.operations.check(intent)
      if (!intent.guard || !ownedOperations.has(intent.id) || !this.deploymentComponents?.has(intent.componentId)
        || !['upgrade', 'restore'].includes(intent.action)) throw new Error('cold activation does not own its frozen operations')
      if (intent.action === 'upgrade') {
        if (!release || !bytes || release.componentId !== intent.componentId || release.version !== intent.version || release.sha256 !== intent.sha256) throw new Error('cold activation release differs from operation')
        this.validateRelease(release, bytes)
      } else if (release || bytes) throw new Error('cold restoration uses the original Service archive')
      const recorded = this.operations.get(intent.id)
      if (recorded && !this.installations.operations.same(recorded, intent)) throw new Error('cold activation operation ID has another target')
    }
    const prior = await Promise.all(operations.map(({ intent }) => this.readOperation(intent.id)))
    if (prior.every(record => record?.status === 'completed')) {
      if (prior.some(record => !this.installations.operations.sameInstallation(record!.installation!, this.installation(record!.componentId)))) throw new Error('committed cold activation changed after its original operation')
      return prior as ComponentOperationRecord[]
    }
    if (prior.some(record => record?.status === 'completed' || record?.status === 'pending-confirmation')) throw new Error('original cold activation outcome requires recovery')
    const failure = prior.find(record => record?.status === 'failed')
    if (failure) {
      return Promise.all(operations.map(async ({ intent }, index) => {
        const at = new Date().toISOString()
        const record: ComponentOperationRecord = prior[index] ?? { ...intent, status: 'failed', createdAt: at, updatedAt: at, error: failure.error! }
        if (!prior[index]) await this.saveOperation(record)
        return record
      }))
    }
    const pending = operations.map(({ intent }) => { const at = new Date().toISOString(); return { ...intent, status: 'pending-confirmation' as const, createdAt: at, updatedAt: at } })
    const revisions = new Map<string, ServerRevision>()
    for (const [id, bundle] of this.loaded) {
      if (!bundle.sideload) {
        revisions.set(id, { release: bundle.release, bytes: bundle.bytes })
      } else {
        const original = this.persistedShadowed.get(id)
        if (original) revisions.set(id, original.current)
      }
    }
    for (const { intent, release, bytes } of operations) {
      if (intent.action === 'upgrade') {
        if (!this.installations.operations.sameInstallation(intent.guard!.baseline, this.installation(intent.componentId))) throw new Error('cold activation installation changed after planning')
        revisions.set(intent.componentId, { release: release!, bytes: bytes! })
      } else {
        this.installations.operations.restoration(intent, await this.readOperation(intent.guard!.restoreOf!), this.installation(intent.componentId))
        const baseline = intent.guard!.baseline
        if (!baseline) revisions.delete(intent.componentId)
        else {
          const revision = await this.readRevision(intent.componentId, baseline.version)
          if (revision.release.sha256 !== baseline.artifactSha256 || revision.release.sha256 !== baseline.digest) throw new Error('cold restoration archive differs from frozen baseline')
          revisions.set(intent.componentId, revision)
        }
      }
    }
    const inventory = [...revisions.values()].map(revision => this.validateRelease(revision.release, revision.bytes))
    this.validateActivationInventory(inventory)
    const ordered = dependencyOrder([...revisions.values()], item => item.release.componentId, item => item.release.dependencies?.map(dependency => dependency.componentId) ?? [])
    const baseline = new Map(this.loaded), previous = new Map(this.previous), proofs = new Map(this.operationProofs), shadowedBaseline = new Map(this.persistedShadowed)
    const activate = async (entries: ServerRevision[], artifacts: ServerArtifact[]) => {
      this.initializationInventory = artifacts
      for (const entry of entries) await this.applyBundle(entry.release, entry.bytes, false)
    }
    const work = async () => {
      for (const record of pending) await this.saveOperation(record)
      this.deploymentComponents = new Set([...this.deploymentComponents!, ...baseline.keys(), ...revisions.keys()])
      await Promise.all([...baseline.values()].map(bundle => this.drain(bundle)))
      try {
        await this.disposeLoaded()
        await activate(ordered, inventory)
        this.previous = new Map(previous)
        const nextProofs = new Map(proofs)
        for (const record of pending) {
          const current = this.loaded.get(record.componentId)
          const rawOld = baseline.get(record.componentId)
          const old = rawOld?.sideload ? shadowedBaseline.get(record.componentId)?.current : rawOld
          if (old && current) this.previous.set(record.componentId, { release: old.release, bytes: old.bytes })
          else this.previous.delete(record.componentId)
          nextProofs.set(record.componentId, this.installationInventory.installationProof(record.componentId, current, () => current?.fiber.healthy() ?? false, record))
        }
        await this.installationInventory.serializeCommit(async () => {
          const { persistedLoaded, persistedPrevious, persistedProofs } = this.persistedSnapshotState(this.loaded, this.previous, nextProofs, this.persistedShadowed)
          await this.installationInventory.persistSnapshot(persistedLoaded, persistedPrevious, persistedProofs)
          this.installationInventory.adoptProofs(persistedProofs)
        })
      } catch (error) {
        try {
          await this.disposeLoaded({ forceOnTimeout: true })
          this.installationInventory.adoptProofs(new Map(proofs))
          const old = [...baseline.values()]
          this.initializationInventory = old.map(item => item.artifact)
          for (const entry of dependencyOrder(old, item => item.release.componentId, item => item.release.dependencies?.map(dependency => dependency.componentId) ?? [])) {
            await this.applyBundle(entry.release, entry.bytes, false, undefined, entry.sideload === true)
          }
          this.previous = previous
          this.persistedShadowed = shadowedBaseline
        } catch (recovery) { throw new AggregateError([error, recovery], 'cold Service activation and baseline recovery failed') }
        const results: ComponentOperationRecord[] = pending.map(record => ({ ...record, status: 'failed', updatedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }))
        for (const result of results) await this.saveOperation(result)
        this.context.observe.event('service.deployment.cold-activation.restored', { componentId: 'teams-business-host', components: operations.length })
        return results
      }
      const results: ComponentOperationRecord[] = pending.map(record => ({ ...this.operationProofs.get(record.componentId)!, status: 'completed', updatedAt: new Date().toISOString() }))
      for (const result of results) await this.saveOperation(result)
      this.context.observe.event('service.deployment.cold-activation.committed', { componentId: 'teams-business-host', components: operations.length })
      return results
    }
    return work()
  }

  private dispose(fiber: IsolatedPlugin, id: string): Promise<void> {
    return within(fiber.dispose(), this.drainTimeoutMs, `plugin ${id} dispose`)
  }

  private async disposeBundle(bundle: LoadedServerBundle, options?: { forceOnTimeout?: boolean }): Promise<void> {
    const id = bundle.release.componentId
    try {
      await within(Promise.all([
        bundle.fiber.dispose(),
        bundle.database && this.databases ? this.databases.release(bundle.database, this.drainTimeoutMs) : undefined,
        bundle.ephemeralCleanup ? bundle.ephemeralCleanup() : undefined,
      ]), this.drainTimeoutMs, `plugin ${id} dispose`)
    } catch (error) {
      if (!options?.forceOnTimeout) throw error
      const reason = error instanceof Error ? error.message : String(error)
      this.context.observe.event('service.plugin.dispose.forced', {
        componentId: id,
        version: bundle.release.version,
        reason,
      })
      await Promise.allSettled([
        bundle.fiber.forceTerminate(error instanceof Error ? error : new Error(reason)),
        bundle.database && this.databases ? this.databases.release(bundle.database, this.drainTimeoutMs) : undefined,
        bundle.ephemeralCleanup ? bundle.ephemeralCleanup() : undefined,
      ])
    }
  }

  private async change<T>(id: string, work: () => Promise<T>, operationId?: string): Promise<T> {
    if (this.closing) throw new Error('server bundle host is closing')
    if (this.restoring) throw new Error('server bundle host is restoring')
    if (this.deploymentOperations && (!operationId || !this.deploymentOperations.has(operationId))) throw Object.assign(new Error('Service deployment owns the host'), { status: 409 })
    const preceding = this.changes.get(id)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    this.changes.set(id, pending)
    await preceding
    this.changing.add(id)
    try {
      const proof = this.operationProofs.get(id)
      if (proof && proof.status !== 'pending-confirmation' && this.pendingOperations.get(id) === proof.id) await this.saveOperation(proof)
      if (this.pendingOperations.has(id) && this.pendingOperations.get(id) !== operationId) {
        throw Object.assign(new Error(`component ${id} has an operation awaiting confirmation`), { status: 409 })
      }
      const current = this.loaded.get(id)
      if (current) await this.drain(current)
      return await work()
    } finally {
      this.changing.delete(id)
      try { this.publishLoadedState() }
      finally {
        if (this.changes.get(id) === pending) this.changes.delete(id)
        release()
      }
    }
  }

  private async drain(bundle: LoadedServerBundle): Promise<void> {
    if (!bundle.active) return
    await new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        bundle.drained.delete(done)
        reject(new Error(`plugin ${bundle.release.componentId} drain timed out after ${this.drainTimeoutMs}ms`))
      }, this.drainTimeoutMs, this.executionTimeoutMs)
      bundle.drained.add(done)
    })
  }

  private async commit(id: string, candidate?: LoadedServerBundle, persist = true, retainCurrent = true, operation?: ComponentOperationRecord) {
    return this.installationInventory.serializeCommit(async () => {
      const loaded = new Map(this.loaded)
      const previous = new Map(this.previous)
      const proofs = new Map(this.operationProofs)
      const shadowed = new Map(this.persistedShadowed)
      const current = loaded.get(id)
      const pureSideloadRemoval = candidate === undefined && current?.sideload === true && !shadowed.has(id)
      if (candidate) {
        if (candidate.sideload) {
          if (current && !current.sideload) {
            shadowed.set(id, {
              current: { release: current.release, bytes: current.bytes },
              ...(previous.has(id) ? { previous: previous.get(id)! } : {}),
            })
          }
          loaded.set(id, candidate)
        } else {
          const previousPersisted = current?.sideload
            ? shadowed.get(id)?.current
            : current
              ? { release: current.release, bytes: current.bytes }
              : undefined
          shadowed.delete(id)
          loaded.set(id, candidate)
          if (previousPersisted && retainCurrent) previous.set(id, previousPersisted)
        }
      } else {
        shadowed.delete(id)
        loaded.delete(id)
        previous.delete(id)
      }
      const artifacts = [...loaded.values()].map(bundle => bundle.artifact)
      validateInitializationInventory(artifacts)
      assertUniqueExtensionImplementations(artifacts)
      const nextApiTokenRegistry = buildApiTokenRegistrySnapshot(artifacts, this.apiTokenRegistryRevision + 1)
      if (operation) {
        proofs.set(id, this.installationInventory.installationProof(id, candidate, () => candidate ? candidate.fiber.healthy() : false, operation))
      } else if (persist && !pureSideloadRemoval) {
        proofs.delete(id)
      }
      if (persist && !pureSideloadRemoval) {
        const { persistedLoaded, persistedPrevious, persistedProofs } = this.persistedSnapshotState(loaded, previous, proofs, shadowed)
        await this.installationInventory.persistSnapshot(persistedLoaded, persistedPrevious, persistedProofs)
      }
      this.loaded = loaded
      this.previous = previous
      this.persistedShadowed = shadowed
      this.apiTokenRegistryRevision = nextApiTokenRegistry.revision
      this.apiTokenRegistry = nextApiTokenRegistry
      this.installationInventory.adoptProofs(proofs)
      this.publishLoadedState()
    })
  }

  async restore(): Promise<void> {
    return this.context.observe.run('service.plugins.restore', { componentId: 'teams-business-host' }, () => this.restoreObserved())
  }

  private async restoreObserved(): Promise<void> {
    if (this.closing) throw new Error('server bundle host is closing')
    if (this.restoring || this.loaded.size || this.changes.size) throw new Error('server restore requires an idle empty host')
    this.restoring = this.restoreState()
    try { await this.restoring } finally { this.restoring = undefined }
    await this.deployments().recover()
  }

  private async restoreState(): Promise<void> {
    const revisions = await this.installationInventory.restore((release, bytes) => this.validateRelease(release, bytes))
    this.initializationInventory = revisions.map(item => this.validateRelease(item.current.release, item.current.bytes))
    validateInitializationInventory(this.initializationInventory)
    assertUniqueExtensionImplementations(this.initializationInventory)
    buildApiTokenRegistrySnapshot(this.initializationInventory, 0)
    try {
      for (const item of dependencyOrder(revisions, item => item.componentId,
        item => (item.current.release.dependencies ?? []).map(dependency => dependency.componentId))) {
        await this.applyBundle(item.current.release, item.current.bytes, false)
        if (item.previous) this.previous.set(item.componentId, item.previous)
      }
    } catch (error) {
      try { await this.disposeLoaded() } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'server restore and cleanup failed') }
      throw error
    } finally { this.initializationInventory = undefined }
  }

  private policyIdentity(bundle: LoadedServerBundle) {
    const sourceKind = bundle.artifact.sourceKind ?? bundle.release.sourceKind
    return { ...bundle.artifact, id: bundle.release.componentId, ...(sourceKind ? { sourceKind } : {}) }
  }

  components(admission = true): Array<ComponentState & { featureId: string; previousVersion?: string; previousSha256?: string; cleanupError?: { version: string; message: string } }> {
    return [...this.loaded.values()].map(bundle => {
      const dependencyError = pluginDependencyError(this.policyIdentity(bundle), id => {
        const target = this.loaded.get(id)
        return target && this.policyIdentity(target)
      }, bundle.calledDependencies, bundle.rejectedDependency)
      const error = dependencyError ?? bundle.fiber.error()
      return {
        id: bundle.release.componentId, type: 'feature', version: bundle.release.version, dependencies: bundle.artifact.dependencies ?? [], health: admission && this.deploymentComponents?.has(bundle.release.componentId) ? 'pending' : bundle.fiber.healthy() && !dependencyError ? 'healthy' : 'critical', featureId: bundle.artifact.featureId,
      installation: this.installation(bundle.release.componentId)!,
      ...(error ? { lastError: error } : {}),
      ...(this.previous.get(bundle.release.componentId) ? { previousVersion: this.previous.get(bundle.release.componentId)!.release.version, previousSha256: this.previous.get(bundle.release.componentId)!.release.sha256 } : {}),
      ...(this.cleanupErrors.has(bundle.release.componentId) ? { cleanupError: this.cleanupErrors.get(bundle.release.componentId)! } : {}),
      ...(this.installedTools(bundle.release.componentId, bundle.release.version)),
      }
    })
  }

  private installedTools(componentId: string, version: string): { tools: InstalledToolState[] } | undefined {
    const receipts = this.toolReceipts.get(`${componentId}@${version}`)
    return receipts?.length ? { tools: receipts.map(tool => ({ name: tool.name, version: tool.version, platform: tool.platform, sha256: tool.sha256, entry: tool.entry, installedAt: tool.installedAt })) } : undefined
  }

  async toolInventory(): Promise<ToolInventory> {
    return this.installations.tools.inventory( (componentId, version) => this.loaded.get(componentId)?.release.version === version)
  }

  installation(id: string): ComponentInstallation | null {
    const bundle = this.loaded.get(id)
    const proof = this.operationProofs.get(id)
    return bundle ? { version: bundle.release.version, digest: bundle.release.sha256, artifactSha256: bundle.release.sha256, enabled: true, ...(proof ? { operationId: proof.id } : {}) } : null
  }

  businessStatus() {
    return [...this.loaded.values()].map(bundle => ({
      id: bundle.release.componentId, version: bundle.release.version,
      ready: bundle.fiber.healthy() && !this.deploymentComponents?.has(bundle.release.componentId) && !this.closing && !this.restoring && !this.changing.has(bundle.release.componentId) && ['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(bundle.artifact.hostApi) && typeof bundle.service.call === 'function',
      authorizer: typeof bundle.service.authorize === 'function',
    }))
  }

  feature(featureId: string): { componentId: string; version: string } | undefined {
    const bundle = [...this.loaded.values()].find(item => item.artifact.featureId === featureId)
    return bundle && { componentId: bundle.release.componentId, version: bundle.release.version }
  }

  async apply(release: ReleaseManifest, bytes: Buffer): Promise<ComponentState> {
    return this.context.observe.run('service.plugin.apply', { componentId: release.componentId, version: release.version },
      () => this.change(release.componentId, () => this.applyBundle(release, bytes)))
  }

  async applySideload(release: ReleaseManifest, bytes: Buffer): Promise<ComponentState> {
    return this.context.observe.run('service.plugin.apply', { componentId: release.componentId, version: release.version },
      () => this.change(release.componentId, () => this.applyBundle(release, bytes, false, undefined, true)))
  }

  async applyTool(input: { name?: unknown; version?: unknown; platform?: unknown; sha256?: unknown }, bytes: Buffer): Promise<{ ok: true }> {
    const tool = this.installations.tools.checked(input)
    return this.context.observe.run('service.tool.install', { componentId: 'teams-business-host', 'tool.name': tool.name, 'tool.version': tool.version, 'tool.platform': tool.platform },
      async () => {
        await this.installations.tools.installBlob(tool, bytes)
        return { ok: true as const }
      })
  }

  private saveOperation(operation: ComponentOperationRecord): Promise<void> {
    return this.installationInventory.saveOperation(operation)
  }

  async operation(id: string): Promise<ComponentOperationRecord | undefined> {
    return this.context.observe.run('service.operation.read', { componentId: 'teams-business-host', 'component.operation.id': id }, async scope => {
      const receipt = await this.readOperation(id)
      scope.event('service.operation.read.result', { componentId: 'teams-business-host', 'component.operation.id': id, found: receipt !== undefined, status: receipt?.status })
      return receipt
    })
  }

  private async readOperation(id: string): Promise<ComponentOperationRecord | undefined> {
    const recorded = this.operations.get(id)
    if (!recorded) return undefined
    const proof = this.operationProofs.get(recorded.componentId)
    if (recorded.status === 'pending-confirmation' && proof?.id === id) {
      return structuredClone(proof)
    }
    return structuredClone(recorded)
  }

  async executeOperation(intent: ComponentOperationIntent, release?: ReleaseManifest, bytes?: Buffer): Promise<ComponentOperationRecord> {
    return this.observeOperationRequest('service.operation.request', intent, () => this.executeOperationObserved(intent, release, bytes))
  }

  private async observeOperationRequest(name: string, intent: ComponentOperationIntent, run: () => Promise<ComponentOperationRecord>): Promise<ComponentOperationRecord> {
    const rejected = new Error('Service operation returned a failed receipt')
    let receipt: ComponentOperationRecord | undefined
    try {
      return await this.context.observe.run(name, {
        componentId: intent?.componentId, version: intent?.version, action: intent?.action,
        'operation.id': randomUUID(), 'component.operation.id': intent?.id,
      }, async scope => {
        receipt = await run()
        scope.event('service.operation.receipt', { componentId: intent.componentId, 'component.operation.id': intent.id,
          action: intent.action, version: intent.version, status: receipt.status, resultVersion: receipt.result?.version })
        scope.result({ status: receipt.status })
        if (receipt.status === 'failed') throw rejected
        return receipt
      })
    } catch (error) {
      if (error === rejected) return receipt!
      throw error
    }
  }

  private async executeOperationObserved(intent: ComponentOperationIntent, release?: ReleaseManifest, bytes?: Buffer): Promise<ComponentOperationRecord> {
    this.installations.operations.check(intent)
    if (intent.action === 'restore' ? release !== undefined || bytes !== undefined : !release || !bytes || intent.componentId !== release.componentId || intent.version !== release.version || intent.sha256 !== release.sha256) {
      throw Object.assign(new Error('operation target does not match release'), { status: 409 })
    }
    const existing = this.operationRequests.get(intent.id)
    const recorded = this.operations.get(intent.id)
    if ((existing && !this.installations.operations.same(existing.intent, intent)) || (recorded && !this.installations.operations.same(recorded, intent))) {
      throw Object.assign(new Error('operation ID already has a different target'), { status: 409 })
    }
    if (existing) return existing.result
    if (recorded) return (await this.operation(intent.id))!
    release = release && structuredClone(release)
    bytes = bytes && Buffer.from(bytes)
    const frozen = structuredClone(intent)
    const result = this.change(intent.componentId, async () => {
      if (frozen.action === 'rollback') {
        const archived = await this.revision(frozen.componentId, frozen.version)
        if (archived.sha256 !== frozen.sha256) throw Object.assign(new Error('frozen rollback target does not match the Service archive'), { status: 409 })
      }
      const at = new Date().toISOString()
      const operation: ComponentOperationRecord = {
        id: frozen.id, componentId: frozen.componentId, action: frozen.action, version: frozen.version, sha256: frozen.sha256,
        ...(frozen.guard ? { guard: structuredClone(frozen.guard) } : {}),
        status: 'pending-confirmation', createdAt: at, updatedAt: at,
      }
      await this.saveOperation(operation)
      try {
        if (frozen.action === 'restore') {
          const original = await this.operation(frozen.guard!.restoreOf!)
          this.installations.operations.restoration(frozen, original, this.installation(frozen.componentId))
          await this.restoreInstallation(operation, original!)
        } else {
          if (frozen.guard && !this.installations.operations.sameInstallation(frozen.guard.baseline, this.installation(frozen.componentId))) throw new Error('component installation changed after planning; upgrade conflicts')
          await this.applyBundle(release!, bytes!, true, operation)
        }
      } catch (error) {
        const proof = this.operationProofs.get(intent.componentId)
        if (!frozen.guard && proof?.id === intent.id) { await this.saveOperation(proof); return structuredClone(proof) }
        const failed: ComponentOperationRecord = { ...(proof?.id === intent.id ? proof : operation), status: 'failed', updatedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }
        await this.saveOperation(failed)
        return structuredClone(failed)
      }
      const completed: ComponentOperationRecord = { ...this.operationProofs.get(intent.componentId)!, status: 'completed', updatedAt: new Date().toISOString() }
      await this.saveOperation(completed)
      return structuredClone(completed)
    }, intent.id)
    this.operationRequests.set(intent.id, { intent: frozen, result })
    try { return await result } finally { this.operationRequests.delete(intent.id) }
  }

  private async restoreInstallation(operation: ComponentOperationRecord, original: ComponentOperationRecord): Promise<void> {
    const id = operation.componentId
    const baseline = operation.guard!.baseline
    if (original.status === 'failed' && original.installation === undefined) { await this.commit(id, this.loaded.get(id), true, false, operation); return }
    if (baseline) {
      const archived = await this.readRevision(id, baseline.version)
      if (archived.release.sha256 !== baseline.digest) throw new Error('frozen Service restoration artifact mismatch')
      await this.applyBundle(archived.release, archived.bytes, true, operation)
    } else {
      const current = this.loaded.get(id)
      await this.commit(id, undefined, true, false, operation)
      if (current) await this.disposeBundle(current)
    }
  }

  async rollbackOperation(intent: ComponentOperationIntent): Promise<ComponentOperationRecord> {
    return this.observeOperationRequest('service.operation.rollback', intent, () => this.rollbackOperationObserved(intent))
  }

  private async rollbackOperationObserved(intent: ComponentOperationIntent): Promise<ComponentOperationRecord> {
    this.installations.operations.check(intent)
    if (intent.action !== 'rollback') throw Object.assign(new Error('rollback operation is required'), { status: 400 })
    const { release, bytes } = await this.readRevision(intent.componentId, intent.version)
    return this.executeOperation(intent, release, bytes)
  }

  private readRevision(componentId: string, version: string): Promise<ServerRevision> {
    return this.installationInventory.readRevision(componentId, version, (release, bytes) => this.validateRelease(release, bytes))
  }

  async revision(componentId: string, version: string): Promise<{ componentId: string; version: string; sha256: string }> {
    return this.context.observe.run('service.plugin.revision', { componentId: 'teams-business-host', targetComponentId: componentId, version }, async scope => {
      const { release } = await this.readRevision(componentId, version)
      scope.event('service.plugin.revision.verified', { componentId: 'teams-business-host', targetComponentId: componentId, version, sha256: release.sha256 })
      return { componentId, version, sha256: release.sha256 }
    })
  }

  private validateRelease(release: ReleaseManifest, bytes: Buffer): ServerArtifact {
    return this.installations.validateRelease(release, bytes)
  }

  private declaredGitHub(componentId: string, declaration: { webhook: boolean; patEncryption: boolean; optional?: true }): ServerPluginGitHub | undefined {
    return declaredGitHubFrom(componentId, declaration, this.github)
  }

  private declaredScm(componentId: string, declaration: { providers: { github?: { webhook: boolean; patEncryption: boolean; optional?: true }; codehub?: { webhook: boolean; patEncryption: boolean; optional?: true }; gitcode?: { webhook: boolean; patEncryption: boolean; optional?: true } } }): ServerPluginScm | undefined {
    const github = declaration.providers.github ? declaredGitHubFrom(componentId, declaration.providers.github, this.github) : undefined
    const codehub = declaration.providers.codehub ? declaredCodeHubFrom(componentId, declaration.providers.codehub, this.codehub) : undefined
    const gitcode = declaration.providers.gitcode ? declaredGitCodeFrom(componentId, declaration.providers.gitcode, this.gitcode) : undefined
    return github || codehub || gitcode ? { ...(github ? { github } : {}), ...(codehub ? { codehub } : {}), ...(gitcode ? { gitcode } : {}) } : undefined
  }

  private secretsFor(
    componentId: string,
    scopeId?: string,
    releaseScopeId?: string,
    featureId?: string,
    sourceKind?: 'teams' | 'third-party',
  ): Record<string, string> | undefined {
    if (!this.pluginSecrets) return undefined
    const keys: Array<string | undefined> = sourceKind === 'third-party'
      ? [
          releaseScopeId,
          scopeId,
          featureId && (featureId === scopeId || featureId === releaseScopeId || featureId === componentId) ? featureId : undefined,
          componentId,
        ]
      : [releaseScopeId, scopeId, featureId, componentId]
    const seen = new Set<string>()
    const matched: Record<string, string> = {}
    let found = false
    for (const key of keys) {
      if (!key || seen.has(key) || !Object.hasOwn(this.pluginSecrets, key)) continue
      seen.add(key)
      const entries = this.pluginSecrets[key]
      if (!entries) continue
      for (const [entryKey, value] of Object.entries(entries)) {
        matched[entryKey] = value
        found = true
      }
    }
    return found ? matched : undefined
  }

  private async applyBundle(release: ReleaseManifest, bytes: Buffer, persist = true, operation?: ComponentOperationRecord, sideload = false): Promise<ComponentState> {
    const artifact = this.validateRelease(release, bytes)
    const isThirdParty = artifact.sourceKind === 'third-party' || release.sourceKind === 'third-party'
    if (isThirdParty && (artifact.github || artifact.scm || artifact.backgroundJobs || artifact.credentialIdentity || artifact.objectStorage || artifact.contentStream || artifact.initializationActions)) {
      throw new Error(`third-party server bundle ${release.componentId} cannot declare privileged host capabilities`)
    }
    const current = this.loaded.get(release.componentId)
    const recovering = current?.release.version === release.version && !current.fiber.healthy()
    let directory: string
    let ephemeralCleanup: (() => Promise<void>) | undefined
    if (sideload) {
      assertSafeInitializationApply(artifact, [...this.loaded.values()], !!this.restoring)
      const initializationInventory = this.initializationInventory ?? [...this.loaded.values()].filter(item => item.artifact.componentId !== artifact.componentId).map(item => item.artifact).concat(artifact)
      validateInitializationInventory(initializationInventory)
      assertUniqueExtensionImplementations(initializationInventory)
      buildApiTokenRegistrySnapshot(initializationInventory, 0)
      const staged = await stageSideloadServerFiles(release.componentId, artifact.files)
      directory = staged.directory
      ephemeralCleanup = staged.cleanup
    } else {
      directory = join(this.dataDir, 'server-components', release.componentId, release.version)
      const stored = await this.installationInventory.retainedArtifact(release, bytes)
      if (current?.release.version === release.version && !recovering && !current.sideload) {
        if (!stored || !current.bytes.equals(bytes)) throw new Error('active server release storage is inconsistent')
        if (operation) await this.commit(release.componentId, current, true, false, operation)
        return this.components(false).find(component => component.id === release.componentId)!
      }
      assertSafeInitializationApply(artifact, [...this.loaded.values()], !!this.restoring)
      const initializationInventory = this.initializationInventory ?? [...this.loaded.values()].filter(item => item.artifact.componentId !== artifact.componentId).map(item => item.artifact).concat(artifact)
      validateInitializationInventory(initializationInventory)
      assertUniqueExtensionImplementations(initializationInventory)
      buildApiTokenRegistrySnapshot(initializationInventory, 0)
      await this.installationInventory.prepareFiles(directory, release, artifact.files, bytes)
    }
    const initializationInventory = this.initializationInventory ?? [...this.loaded.values()].filter(item => item.artifact.componentId !== artifact.componentId).map(item => item.artifact).concat(artifact)
    const initialization = initializationConfig(artifact, initializationInventory)
    if (artifact.tools?.length) this.toolReceipts.set(`${release.componentId}@${release.version}`,
      await this.installations.tools.installDeclared(directory, artifact.tools, { componentId: release.componentId, componentVersion: release.version }))
    let fiber: IsolatedPlugin | undefined
    let database: PluginDatabaseTarget | undefined
    let objectStorage: PluginObjectStorageTarget | undefined
    let candidate: LoadedServerBundle
    try {
      if (artifact.database) {
        if (!this.databases) throw new Error(`server bundle ${release.componentId} requires the plugin database and the host has none`)
        database = await this.databases.provision(release.componentId, artifact.database.schema)
      }
      if (artifact.objectStorage) {
        if (!this.objectStorages) throw new Error(`server bundle ${release.componentId} requires object storage but the host has none`)
        objectStorage = await this.objectStorages.provision(release.componentId, artifact.objectStorage)
      } else if (artifact.contentStream && this.objectStorages?.provisionContentStream) {
        objectStorage = await this.objectStorages.provisionContentStream(release.componentId, artifact.contentStream)
      }
      const github = !isThirdParty && artifact.github ? this.declaredGitHub(release.componentId, artifact.github) : undefined
      const scm = !isThirdParty && artifact.scm ? this.declaredScm(release.componentId, artifact.scm) : undefined
      const secrets = this.secretsFor(
        release.componentId,
        artifact.pluginScope?.id,
        release.businessScope?.id,
        artifact.featureId,
        isThirdParty ? 'third-party' : artifact.sourceKind ?? release.sourceKind,
      )
      const directObjectStorage = artifact.objectStorage ? objectStorage : undefined
      fiber = await IsolatedPlugin.start(this.context, {
        observation: this.createObservation(this.context),
        journalDirectory: join(this.dataDir, 'logs/worker-operations'),
        componentId: release.componentId, version: release.version,
        hostApi: artifact.hostApi,
        moduleUrl: `${pathToFileURL(join(directory, artifact.entry)).href}?release=${encodeURIComponent(release.version)}-${Date.now()}`,
        ...(database ? { database } : {}),
        ...(directObjectStorage ? { objectStorage: directObjectStorage } : {}),
        ...(SERVER_CONFIG_HOST_APIS.has(artifact.hostApi) ? { config: { dataDir: join(this.dataDir, 'plugins', release.componentId, 'data'), ...(database && artifact.database ? { database: { schema: artifact.database.schema } } : {}), ...(directObjectStorage ? { objectStorage: directObjectStorage.limits } : {}), ...(github ? { github } : {}), ...(scm ? { scm } : {}), ...(secrets ? { secrets } : {}), ...(initialization ? { initialization } : {}), peerDiscovery: this.peerDiscoveryFor(artifact), apiTokenRegistry: this.apiTokenRegistry, extensions: this.extensionRegistrySnapshot() } } : {}),
      }, this.lifecycleTimeoutMs, this.executionTimeoutMs)
      const runtime = fiber
      if (!isThirdParty && artifact.backgroundJobs && !runtime.capabilities.background) throw new Error('declared background handler is unavailable')
      const actions = new Set([
        ...(artifact.peerActions ?? []), ...(artifact.initializationActions ?? []),
        ...Object.values(artifact.backgroundJobs ?? {}), artifact.contentStream?.resolveAction, artifact.contentStream?.uploadAction,
      ])
      const measure = (input: unknown, work: (resources?: CallSample) => Promise<unknown>, transfer?: ResourceTransfer, background = false) => {
        if (!this.resources) return work()
        const action = (input as { action?: unknown } | null)?.action
        const label = background ? '__background' : typeof action === 'string' && action.length <= 144 && actions.has(action) ? action : '__other'
        return this.resources.run(release.componentId, release.version, label, work, transfer)
      }
      const service: ServerService = {
        version: release.version,
        health: () => runtime.invoke('health', [], {}, observationHeaders(this.context)),
        call: (input, { principal, callPlugin, caller, signal, timeoutMs, transfer } = {}) => measure(input, resources =>
          runtime.invoke('server-call', [input, principal, caller], { callPlugin, resources }, observationHeaders(this.context), { signal, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }), transfer),
        ...(runtime.capabilities.initializeDependencies ? { initializeDependencies: async (callPlugin: CallBusinessPlugin, signal: AbortSignal) => { await runtime.invoke('initialize-dependencies', [], { callPlugin }, observationHeaders(this.context), { signal, timeoutMs: this.lifecycleTimeoutMs }) } } : {}),
        ...(runtime.capabilities.initializeFromDependency ? { initializeFromDependency: (input: unknown, caller: PluginCaller, signal: AbortSignal) => runtime.invoke('initialize-from-dependency', [input, caller], {}, observationHeaders(this.context), { signal, timeoutMs: this.lifecycleTimeoutMs }) } : {}),
        ...(runtime.capabilities.expectInitializers ? { expectInitializers: async (providers: string[], signal: AbortSignal) => { await runtime.invoke('expect-initializers', [providers], {}, observationHeaders(this.context), { signal, timeoutMs: this.lifecycleTimeoutMs }) } } : {}),
        ...(runtime.capabilities.background ? { background: (input: unknown, principal: BusinessPrincipal, callPlugin: CallBusinessPlugin, signal?: AbortSignal) => measure(input, resources => runtime.invoke('server-background', [input, principal], { callPlugin, resources }, observationHeaders(this.context), { signal }), undefined, true) } : {}),
        ...(runtime.capabilities.authorize ? { authorize: (request, signal) => runtime.invoke('authorize', [request], {}, observationHeaders(this.context), { signal }) as Promise<BusinessPrincipal | null> } : {}),
        ...(runtime.capabilities.managementSnapshot ? { managementSnapshot: () => runtime.invoke('managementSnapshot', [], {}, observationHeaders(this.context)) } : {}),
        ...(runtime.capabilities.artifact ? { artifact: (artifactId: string) => runtime.invoke('artifact', [artifactId], {}, observationHeaders(this.context)) as Promise<{ path: string; contentType?: string; fileName: string; sha256: string }> } : {}),
        ...(runtime.capabilities.configure ? { configure: values => runtime.invoke('configure', [values], {}, observationHeaders(this.context)) } : {}),
        ...(runtime.capabilities.webhook ? { webhook: request => runtime.invoke('webhook', [request], {}, observationHeaders(this.context)) as Promise<ServerWebhookResponse> } : {}),
      }
      candidate = { release, artifact, fiber, ...(database ? { database } : {}), ...(objectStorage ? { objectStorage } : {}), ...(sideload ? { sideload: true as const, ephemeralCleanup } : {}), service, bytes, active: 0, drained: new Set() }
      if (artifact.initializationActions && (!service.initializeFromDependency || !service.expectInitializers)) throw new Error('declared initialization receiver is unavailable')
      if (artifact.dependencies?.some(dependency => dependency.initializationActions?.length)) await this.context.observe.run('service.plugin.dependencies.initialize', { componentId: release.componentId, version: release.version },
        () => initializeBundleDependencies(candidate, [...this.loaded.values()], initializationInventory, this.lifecycleTimeoutMs))
    } catch (error) {
      const failures = [error]
      objectStorage?.close()
      if (fiber) {
        try { await this.dispose(fiber, release.componentId) } catch (cleanupError) { failures.push(cleanupError) }
      }
      if (database && this.databases) {
        try { await this.databases.release(database, this.drainTimeoutMs) } catch (cleanupError) { failures.push(cleanupError) }
      }
      if (ephemeralCleanup) {
        try { await ephemeralCleanup() } catch (cleanupError) { failures.push(cleanupError) }
      }
      if (failures.length > 1) throw new AggregateError(failures, `plugin ${release.componentId} candidate and cleanup failed`)
      throw error
    }
    try {
      await this.commit(release.componentId, candidate, operation ? true : recovering || sideload ? false : persist, !recovering && !sideload, operation)
    } catch (error) {
      try { await this.disposeBundle(candidate) } catch (cleanupError) { throw new AggregateError([error, cleanupError], `plugin ${release.componentId} commit and cleanup failed`) }
      throw error
    }
    try {
      if (current) await this.disposeBundle(current)
    } catch (error) {
      const failure = { version: current!.release.version, message: error instanceof Error ? error.message : String(error) }
      this.cleanupErrors.set(release.componentId, failure)
      this.context.observe.event('service.plugin.cleanup.failed', { componentId: release.componentId, version: release.version, previousVersion: current!.release.version, committed: true })
      this.context.logger('service-bundle').error('plugin.cleanup.failed', { componentId: release.componentId, ...failure })
      if (operation?.guard) throw error
    }
    return this.components(false).find(component => component.id === release.componentId)!
  }

  async call(componentId: string, input: unknown, transfer?: ResourceTransfer): Promise<unknown> {
    return this.context.observe.run('service.plugin.call', { componentId, version: this.loaded.get(componentId)?.release.version },
      () => this.invoke(componentId, bundle => bundle.service.call(input, { transfer })))
  }

  async configure(componentId: string, values: RuntimeConfigValues): Promise<void> {
    return this.context.observe.run('service.plugin.configure', { componentId, version: this.loaded.get(componentId)?.release.version }, () => this.configureObserved(componentId, values))
  }

  private async configureObserved(componentId: string, values: RuntimeConfigValues): Promise<void> {
    await this.change(componentId, async () => {
      const bundle = this.loaded.get(componentId)
      if (!bundle?.service.configure) throw new Error(`server plugin ${componentId} does not support runtime configuration`)
      await bundle.service.configure(values)
      await bundle.service.health()
    })
  }

  async managementSnapshot(componentId: string): Promise<unknown> {
    if (this.deploymentComponents?.has(componentId)) throw new SnapshotUnavailableError(componentId, 'changing')
    if (this.closing) throw new SnapshotUnavailableError(componentId, 'closing')
    if (this.restoring) throw new SnapshotUnavailableError(componentId, 'restoring')
    if (this.changing.has(componentId)) throw new SnapshotUnavailableError(componentId, 'changing')
    if (!this.loaded.has(componentId)) throw new SnapshotUnavailableError(componentId, 'not-loaded')
    return this.invoke(componentId, async bundle => {
      if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(bundle.artifact.hostApi) || typeof bundle.service.managementSnapshot !== 'function') throw new SnapshotUnavailableError(componentId, 'unsupported')
      return bundle.service.managementSnapshot()
    })
  }

  async webhook(componentId: string, request: ServerWebhookRequest): Promise<ServerWebhookResponse> {
    return this.context.observe.run('service.plugin.webhook', { componentId, version: this.loaded.get(componentId)?.release.version, 'webhook.channel': request.channel }, async () => {
      const value = await this.invoke(componentId, bundle => {
        if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(bundle.artifact.hostApi) || typeof bundle.service.webhook !== 'function') throw Object.assign(new Error(`server plugin ${componentId} does not accept webhooks`), { status: 404 })
        return bundle.service.webhook!(request)
      }) as ServerWebhookResponse
      if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.status) || value.status < 100 || value.status > 599
        || (value.headers !== undefined && Object.entries(value.headers).some(([key, header]) => /[\r\n]/.test(key) || typeof header !== 'string' || /[\r\n]/.test(header)))
        || (value.body !== undefined && typeof value.body !== 'string')) throw new Error(`invalid webhook response from ${componentId}`)
      return value
    })
  }

  async artifact(componentId: string, artifactId: string): Promise<ArtifactStream> {
    if (this.deploymentComponents?.has(componentId)) throw Object.assign(new Error('Service deployment is switching'), { status: 503 })
    if (!artifactId || artifactId.length > 512) throw new Error('invalid artifact id')
    const bundle = this.loaded.get(componentId)
    if (!bundle?.service.artifact) throw new Error(`server bundle ${componentId} does not provide artifacts`)
    bundle.active++
    try {
      const artifact = await bundle.service.artifact(artifactId)
      if (!artifact || !isAbsolute(artifact.path) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(artifact.fileName)
        || !/^[0-9a-f]{64}$/.test(artifact.sha256) || artifact.contentType && /[\r\n]/.test(artifact.contentType)) throw new Error('invalid server artifact')
      const [link, info] = await Promise.all([lstat(artifact.path), stat(artifact.path)])
      if (link.isSymbolicLink() || !info.isFile()) throw new Error('server artifact must be a regular file')
      const body = createReadStream(artifact.path)
      body.once('close', () => { if (!--bundle.active) { for (const done of bundle.drained) done(); bundle.drained.clear() } })
      return { body, contentType: artifact.contentType ?? 'application/octet-stream', fileName: artifact.fileName, sha256: artifact.sha256, size: info.size }
    } catch (error) {
      if (!--bundle.active) { for (const done of bundle.drained) done(); bundle.drained.clear() }
      throw error
    }
  }

  async content(authorizer: string, componentId: string, reference: ContentReference, credential: string | undefined, signal: AbortSignal,
    consume: (descriptor: ContentObjectDescriptor, access: DownloadAccess, signal: AbortSignal) => Promise<void>): Promise<void> {
    await this.context.observe.run('service.content.resolve', { componentId }, async () => {
      try { await this.invoke(authorizer, async authority => {
        if (!authority.service.authorize) throw new ContentStreamError('unsupported-capability', 503)
        const resolve = async (id: string, ref: ContentReference, ancestors: string[], principal?: BusinessPrincipal): Promise<unknown> => {
          signal.throwIfAborted()
          if (ancestors.length >= 8 || ancestors.includes(id)) throw new ContentStreamError('invalid-reference', 400)
          return this.invoke(id, async bundle => {
            if (!['server-v4', 'server-v5'].includes(bundle.artifact.hostApi) || !bundle.artifact.contentStream) throw new ContentStreamError('unsupported-capability', 422)
            const { resolveAction } = checkedContentStreamDeclaration(bundle.artifact.contentStream)
            const input = { action: resolveAction, reference: checkedContentReference(ref) }
            const authenticated = await authority.service.authorize!({ credential, componentId: id, input }, signal)
            if (!authenticated || typeof authenticated.subject !== 'string' || !authenticated.subject || principal && authenticated.subject !== principal.subject) throw new ContentStreamError('permission-denied', 403)
            const identity = { subject: authenticated.subject }
            const authorizePeer = async (target: string, value: unknown, caller: PluginCaller) => {
              const delegated = await authority.service.authorize!({ credential, componentId: target, input: value, caller }, signal)
              if (delegated?.subject !== identity.subject) throw new ContentStreamError('permission-denied', 403)
            }
            const result = checkedContentResolution(await this.invokeBusiness(id, input, identity, ancestors, authorizePeer, signal))
            signal.throwIfAborted()
            if (result.kind === 'delegate') {
              const destination = this.loaded.get(result.componentId)
              const action = destination?.artifact.contentStream?.resolveAction
              checkPluginCall(this.policyIdentity(bundle), result.componentId, destination && this.policyIdentity(destination), { action })
              if (bundle.artifact.dependencies?.some(dep => dep.componentId === result.componentId)) {
                bundle.calledDependencies ??= new Set()
                bundle.calledDependencies.add(result.componentId)
              }
              return resolve(result.componentId, result.reference, [...ancestors, id], identity)
            }
            const storage = bundle.objectStorage
            const conditional = result.condition !== 'none'
            if (!storage?.withContentDownload || !storage.limits.permissions.includes('download')
              || conditional && !storage.limits.capabilities?.matchChangeTagDownload) throw new ContentStreamError('unsupported-capability', 422)
            await storage.withContentDownload({ key: result.key, expiresInSeconds: Math.min(120, storage.limits.maxAccessTtlSeconds),
              ...(conditional ? { condition: { kind: 'match-change-tag', changeTag: result.changeTag! } } : {}) }, signal,
              (access, cancellation) => consume(result, access, cancellation))
          })
        }
        await resolve(componentId, reference, [])
      }) } catch (error) { throw safeContentError(error, signal) }
    })
  }

  async contentUpload(authorizer: string, componentId: string, reference: ContentReference, credential: string | undefined, signal: AbortSignal,
    consume: (descriptor: ContentUploadObjectDescriptor, access: UploadAccess, signal: AbortSignal) => Promise<void>): Promise<void> {
    await this.context.observe.run('service.content.upload.resolve', { componentId }, async () => {
      try { await this.invoke(authorizer, async authority => {
        if (!authority.service.authorize) throw new ContentStreamError('unsupported-capability', 503)
        const resolve = async (id: string, ref: ContentReference, ancestors: string[], principal?: BusinessPrincipal): Promise<unknown> => {
          signal.throwIfAborted()
          if (ancestors.length >= 8 || ancestors.includes(id)) throw new ContentStreamError('invalid-reference', 400)
          return this.invoke(id, async bundle => {
            if (!['server-v4', 'server-v5'].includes(bundle.artifact.hostApi) || !bundle.artifact.contentStream) throw new ContentStreamError('unsupported-capability', 422)
            const { uploadAction } = checkedContentStreamDeclaration(bundle.artifact.contentStream)
            if (!uploadAction) throw new ContentStreamError('unsupported-capability', 422)
            const input = { action: uploadAction, reference: checkedContentReference(ref) }
            const authenticated = await authority.service.authorize!({ credential, componentId: id, input }, signal)
            if (!authenticated || typeof authenticated.subject !== 'string' || !authenticated.subject || principal && authenticated.subject !== principal.subject) throw new ContentStreamError('permission-denied', 403)
            const identity = { subject: authenticated.subject }
            const authorizePeer = async (target: string, value: unknown, caller: PluginCaller) => {
              const delegated = await authority.service.authorize!({ credential, componentId: target, input: value, caller }, signal)
              if (delegated?.subject !== identity.subject) throw new ContentStreamError('permission-denied', 403)
            }
            const result = checkedContentUploadResolution(await this.invokeBusiness(id, input, identity, ancestors, authorizePeer, signal))
            signal.throwIfAborted()
            if (result.kind === 'delegate') {
              const destination = this.loaded.get(result.componentId)
              const action = destination?.artifact.contentStream?.uploadAction
              checkPluginCall(this.policyIdentity(bundle), result.componentId, destination && this.policyIdentity(destination), { action })
              if (bundle.artifact.dependencies?.some(dep => dep.componentId === result.componentId)) {
                bundle.calledDependencies ??= new Set()
                bundle.calledDependencies.add(result.componentId)
              }
              return resolve(result.componentId, result.reference, [...ancestors, id], identity)
            }
            const storage = bundle.objectStorage
            const conditional = result.condition !== 'none'
            if (!storage?.withContentUpload || !storage.limits.permissions.includes('upload')
              || conditional && !storage.limits.capabilities?.createOnlyUpload) throw new ContentStreamError('unsupported-capability', 422)
            await storage.withContentUpload({ key: result.key, sizeBytes: result.sizeBytes, contentType: result.contentType, expiresInSeconds: Math.min(120, storage.limits.maxAccessTtlSeconds),
              ...(conditional ? { condition: { kind: 'create-only' } } : {}),
              ...(result.contentMd5Base64 ? { contentMd5Base64: result.contentMd5Base64 } : {}) }, signal,
              (access, cancellation) => consume(result, access, cancellation))
          })
        }
        await resolve(componentId, reference, [])
      }) } catch (error) { throw safeContentError(error, signal) }
    })
  }

  async contentUploadPlan(authorizer: string, componentId: string, items: readonly ContentUploadPlanItemRequest[], credential: string | undefined, signal: AbortSignal): Promise<ContentUploadPlan[]> {
    return this.context.observe.run('service.content.upload.plan', { componentId, count: items.length }, async () => {
      try {
        return await this.invoke(authorizer, async authority => {
          if (!authority.service.authorize) throw new ContentStreamError('unsupported-capability', 503)
          const resolveItem = async (id: string, ref: ContentReference, clientMd5: string | undefined, ancestors: string[], principal?: BusinessPrincipal): Promise<ContentUploadPlan> => {
            signal.throwIfAborted()
            if (ancestors.length >= 8 || ancestors.includes(id)) throw new ContentStreamError('invalid-reference', 400)
            return await this.invoke(id, async bundle => {
              if (!['server-v4', 'server-v5'].includes(bundle.artifact.hostApi) || !bundle.artifact.contentStream) throw new ContentStreamError('unsupported-capability', 422)
              const { uploadAction, integrity } = checkedContentStreamDeclaration(bundle.artifact.contentStream)
              if (!uploadAction) throw new ContentStreamError('unsupported-capability', 422)
              const input = { action: uploadAction, reference: checkedContentReference(ref) }
              const authenticated = await authority.service.authorize!({ credential, componentId: id, input }, signal)
              if (!authenticated || typeof authenticated.subject !== 'string' || !authenticated.subject || principal && authenticated.subject !== principal.subject) throw new ContentStreamError('permission-denied', 403)
              const identity = { subject: authenticated.subject }
              const authorizePeer = async (target: string, value: unknown, caller: PluginCaller) => {
                const delegated = await authority.service.authorize!({ credential, componentId: target, input: value, caller }, signal)
                if (delegated?.subject !== identity.subject) throw new ContentStreamError('permission-denied', 403)
              }
              const result = checkedContentUploadResolution(await this.invokeBusiness(id, input, identity, ancestors, authorizePeer, signal))
              signal.throwIfAborted()
              if (result.kind === 'delegate') {
                const destination = this.loaded.get(result.componentId)
                const action = destination?.artifact.contentStream?.uploadAction
                checkPluginCall(this.policyIdentity(bundle), result.componentId, destination && this.policyIdentity(destination), { action })
                if (bundle.artifact.dependencies?.some(dep => dep.componentId === result.componentId)) {
                  bundle.calledDependencies ??= new Set()
                  bundle.calledDependencies.add(result.componentId)
                }
                return resolveItem(result.componentId, result.reference, clientMd5, [...ancestors, id], identity)
              }
              if (result.contentMd5Base64 && clientMd5 && result.contentMd5Base64 !== clientMd5) throw new ContentStreamError('invalid-reference', 400)
              const contentMd5Base64 = result.contentMd5Base64 ?? clientMd5
              const storage = bundle.objectStorage
              const conditional = result.condition !== 'none'
              if (!storage || !storage.limits.permissions.includes('upload') || conditional && !storage.limits.capabilities?.createOnlyUpload) throw new ContentStreamError('unsupported-capability', 422)
              if (storage.transferMode === 'direct') {
                if ((integrity === 'transport-md5' || integrity === 'manifest-only') && !contentMd5Base64) throw new ContentStreamError('invalid-reference', 400)
                if (!storage.issueDirectUploadAccess) throw new ContentStreamError('unsupported-capability', 422)
                const ticket = await storage.issueDirectUploadAccess({
                  key: result.key,
                  sizeBytes: result.sizeBytes,
                  contentType: result.contentType,
                  expiresInSeconds: Math.min(120, storage.limits.maxAccessTtlSeconds),
                  ...(conditional ? { condition: { kind: 'create-only' } } : {}),
                  ...(contentMd5Base64 ? { contentMd5Base64 } : {}),
                }, signal)
                return { mode: 'direct', sizeBytes: result.sizeBytes, sha256: result.sha256, contentType: result.contentType, ...(contentMd5Base64 ? { contentMd5Base64 } : {}), ticket }
              }
              return { mode: 'proxy', sizeBytes: result.sizeBytes, sha256: result.sha256, contentType: result.contentType, ...(contentMd5Base64 ? { contentMd5Base64 } : {}) }
            }) as ContentUploadPlan
          }
          const plans: ContentUploadPlan[] = []
          for (const item of items) plans.push(await resolveItem(componentId, item.reference, item.contentMd5Base64, []))
          return plans
        }) as ContentUploadPlan[]
      } catch (error) { throw safeContentError(error, signal) }
    })
  }

  async contentDownloadPlan(authorizer: string, componentId: string, items: readonly ContentDownloadPlanItemRequest[], credential: string | undefined, signal: AbortSignal): Promise<ContentDownloadPlan[]> {
    return this.context.observe.run('service.content.download.plan', { componentId, count: items.length }, async () => {
      try {
        return await this.invoke(authorizer, async authority => {
          if (!authority.service.authorize) throw new ContentStreamError('unsupported-capability', 503)
          const resolveItem = async (id: string, ref: ContentReference, ancestors: string[], principal?: BusinessPrincipal): Promise<ContentDownloadPlan> => {
            signal.throwIfAborted()
            if (ancestors.length >= 8 || ancestors.includes(id)) throw new ContentStreamError('invalid-reference', 400)
            return await this.invoke(id, async bundle => {
              if (!['server-v4', 'server-v5'].includes(bundle.artifact.hostApi) || !bundle.artifact.contentStream) throw new ContentStreamError('unsupported-capability', 422)
              const { resolveAction } = checkedContentStreamDeclaration(bundle.artifact.contentStream)
              const input = { action: resolveAction, reference: checkedContentReference(ref) }
              const authenticated = await authority.service.authorize!({ credential, componentId: id, input }, signal)
              if (!authenticated || typeof authenticated.subject !== 'string' || !authenticated.subject || principal && authenticated.subject !== principal.subject) throw new ContentStreamError('permission-denied', 403)
              const identity = { subject: authenticated.subject }
              const authorizePeer = async (target: string, value: unknown, caller: PluginCaller) => {
                const delegated = await authority.service.authorize!({ credential, componentId: target, input: value, caller }, signal)
                if (delegated?.subject !== identity.subject) throw new ContentStreamError('permission-denied', 403)
              }
              const result = checkedContentResolution(await this.invokeBusiness(id, input, identity, ancestors, authorizePeer, signal))
              signal.throwIfAborted()
              if (result.kind === 'delegate') {
                const destination = this.loaded.get(result.componentId)
                const action = destination?.artifact.contentStream?.resolveAction
                checkPluginCall(this.policyIdentity(bundle), result.componentId, destination && this.policyIdentity(destination), { action })
                if (bundle.artifact.dependencies?.some(dep => dep.componentId === result.componentId)) {
                  bundle.calledDependencies ??= new Set()
                  bundle.calledDependencies.add(result.componentId)
                }
                return resolveItem(result.componentId, result.reference, [...ancestors, id], identity)
              }
              const storage = bundle.objectStorage
              const conditional = result.condition !== 'none'
              if (!storage || !storage.limits.permissions.includes('download') || conditional && !storage.limits.capabilities?.matchChangeTagDownload) throw new ContentStreamError('unsupported-capability', 422)
              if (storage.transferMode === 'direct') {
                if (!storage.issueDirectDownloadAccess) throw new ContentStreamError('unsupported-capability', 422)
                const ticket = await storage.issueDirectDownloadAccess({
                  key: result.key,
                  expiresInSeconds: Math.min(120, storage.limits.maxAccessTtlSeconds),
                  ...(conditional ? { condition: { kind: 'match-change-tag', changeTag: result.changeTag! } } : {}),
                }, signal)
                return { mode: 'direct', sizeBytes: result.sizeBytes, sha256: result.sha256, contentType: result.contentType, ...(result.fileName ? { fileName: result.fileName } : {}), ticket }
              }
              return { mode: 'proxy', sizeBytes: result.sizeBytes, sha256: result.sha256, contentType: result.contentType, ...(result.fileName ? { fileName: result.fileName } : {}) }
            }) as ContentDownloadPlan
          }
          const plans: ContentDownloadPlan[] = []
          for (const item of items) plans.push(await resolveItem(componentId, item.reference, []))
          return plans
        }) as ContentDownloadPlan[]
      } catch (error) { throw safeContentError(error, signal) }
    })
  }

  async callBusiness(authorizer: string, componentId: string, input: unknown, credential?: string, timeoutMs?: number, quietOkLifecycle = false, transfer?: ResourceTransfer): Promise<unknown> {
    if (quietOkLifecycle && this.runQuietOkSpan) {
      return this.runQuietOkSpan('service.business.call', { componentId, authorizer }, () => this.callBusinessObserved(authorizer, componentId, input, credential, timeoutMs, true, transfer))
    }
    return this.context.observe.run('service.business.call', { componentId, authorizer }, () => this.callBusinessObserved(authorizer, componentId, input, credential, timeoutMs, false, transfer))
  }

  private async callBusinessObserved(authorizer: string, componentId: string, input: unknown, credential?: string, timeoutMs?: number, quietOkLifecycle = false, transfer?: ResourceTransfer): Promise<unknown> {
    return this.invoke(authorizer, async authority => {
      if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(authority.artifact.hostApi) || !authority.service.authorize) throw new Error('business authorizer is unavailable')
      const targetBundle = this.loaded.get(componentId)
      const isThirdPartyTarget = targetBundle?.artifact.sourceKind === 'third-party' || targetBundle?.release.sourceKind === 'third-party'
      const supportsCredentialId = !isThirdPartyTarget && targetBundle?.artifact.credentialIdentity === true
      const principal = await authority.service.authorize({ credential, componentId, input, supportsCredentialId })
      if (principal !== null && (!principal || typeof principal.subject !== 'string' || !principal.subject)) throw new Error('invalid business principal')
      if (principal?.credentialId !== undefined && (typeof principal.credentialId !== 'string' || !principal.credentialId)) throw new Error('invalid business credential identifier')
      const admitted = this.loaded.get(componentId)
      const isThirdPartyAdmitted = admitted?.artifact.sourceKind === 'third-party' || admitted?.release.sourceKind === 'third-party'
      const declaration = isThirdPartyAdmitted ? undefined : admitted?.artifact.backgroundJobs
      const action = (input as { action?: unknown } | null)?.action
      const backgroundAction = !!declaration && [declaration.startAction, declaration.statusAction, declaration.cancelAction, declaration.retryAction].includes(String(action))
      if (backgroundAction) await this.ensureBackgroundJobs()
      const result = await this.invokeBusiness(componentId, input, principal ?? undefined, [], async (target, value, caller) => {
        const delegated = await authority.service.authorize!({ credential, componentId: target, input: value, caller, supportsCredentialId })
        if (delegated?.subject !== principal?.subject || delegated?.credentialId !== principal?.credentialId) throw new Error('business delegation changed its principal')
      }, undefined, false, timeoutMs, quietOkLifecycle, transfer)
      if (!declaration || !backgroundAction) return result
      if (this.loaded.get(componentId) !== admitted) throw Object.assign(new Error('background component changed during request'), { status: 409 })
      if (!principal || !credential || !this.backgroundJobs || !result || typeof result !== 'object' || typeof (result as { jobId?: unknown }).jobId !== 'string') throw new Error('background job request unavailable')
      const jobId = (result as { jobId: string }).jobId
      const state = action === declaration.startAction ? await this.backgroundJobs.submit({ componentId, jobId, subject: principal.subject, authorizer, credential, payload: { jobId } })
        : action === declaration.cancelAction ? await this.backgroundJobs.cancel(componentId, jobId, principal.subject)
        : action === declaration.retryAction ? await this.backgroundJobs.retry(componentId, jobId, principal.subject, credential) : await this.backgroundJobs.get(componentId, jobId, principal.subject)
      return { ...result as Record<string, unknown>, background: state }
    })
  }

  private async invokeBusiness(componentId: string, input: unknown, principal: BusinessPrincipal | undefined, ancestors: string[], authorizePeer: (target: string, value: unknown, caller: PluginCaller) => Promise<void>, signal?: AbortSignal, background = false, timeoutMs?: number, quietOkLifecycle = false, transfer?: ResourceTransfer): Promise<unknown> {
    signal?.throwIfAborted()
    if (!name.test(componentId) || ancestors.includes(componentId)) throw new Error('invalid or cyclic business dependency call')
    const caller: PluginCaller | undefined = ancestors.length ? { componentId: ancestors[ancestors.length - 1] } : undefined
    return this.invoke(componentId, async bundle => {
      if (!['server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(bundle.artifact.hostApi)) throw new Error('business entry requires server-v2 or server-v3')
      let active = true
      try {
        const peer = (target: string, value: unknown, propagated?: Record<string, string>) => {
          const attrs = { componentId, version: bundle.release.version, 'dependency.target': target, 'operation.id': propagated?.['x-icode-operation-id'] }
          const execute = async () => {
            if (!active) throw new Error('business call context has ended')
            const destination = this.loaded.get(target)
            try { checkPluginCall(this.policyIdentity(bundle), target, destination && this.policyIdentity(destination), { action: (value as { action?: unknown } | null)?.action }) } catch (error) { bundle.rejectedDependency = target; throw error }
            const declaredDependency = bundle.artifact.dependencies?.some(dep => dep.componentId === target) ?? false
            if (declaredDependency) (bundle.calledDependencies ??= new Set()).add(target)
            await authorizePeer(target, value, { componentId })
            if (!active) throw new Error('business call context has ended')
            const current = this.loaded.get(target)
            try { checkPluginCall(this.policyIdentity(bundle), target, current && this.policyIdentity(current), { action: (value as { action?: unknown } | null)?.action }) } catch (error) { bundle.rejectedDependency = target; throw error }
            if (declaredDependency) (bundle.calledDependencies ??= new Set()).add(target)
            return this.invokeBusiness(target, value, principal, [...ancestors, componentId], authorizePeer, signal, false, undefined, quietOkLifecycle)
          }
          return quietOkLifecycle && this.runQuietOkSpan
            ? this.runQuietOkSpan('service.plugin-dependency.call', attrs, execute)
            : this.context.observe.run('service.plugin-dependency.call', attrs, execute)
        }
        const isThirdParty = bundle.artifact.sourceKind === 'third-party' || bundle.release.sourceKind === 'third-party'
        if (background) {
          if (isThirdParty || !principal || !bundle.artifact.backgroundJobs || !bundle.service.background) throw new Error('background job capability unavailable')
          return await bundle.service.background(input, { subject: principal.subject }, peer, signal)
        }
        const allowCredentialId = !isThirdParty && bundle.artifact.credentialIdentity === true
        if (!ancestors.length && principal?.credentialId && !allowCredentialId) {
          throw Object.assign(new Error('business component does not support credential identity'), { status: 403 })
        }
        const identity = principal && { subject: principal.subject, ...(allowCredentialId && principal.credentialId && { credentialId: principal.credentialId }) }
        return await bundle.service.call(input, { principal: identity, callPlugin: peer, caller, signal, timeoutMs, transfer })
      } finally { active = false }
    })
  }

  private async invoke(componentId: string, work: (bundle: LoadedServerBundle) => Promise<unknown>): Promise<unknown> {
    if (this.deploymentComponents?.has(componentId)) throw Object.assign(new Error('Service deployment is switching'), { status: 503 })
    if (this.closing) throw new Error('server bundle host is closing')
    if (this.restoring) throw new Error('server bundle host is restoring')
    let bundle = this.loaded.get(componentId)
    if (bundle?.recovery) await bundle.recovery
    else if (this.changing.has(componentId)) throw new Error(`server bundle ${componentId} is changing`)
    else if (bundle?.fiber.needsRecovery()) await this.recover(bundle)
    if (this.closing) throw new Error('server bundle host is closing')
    if (this.deploymentComponents?.has(componentId)) throw Object.assign(new Error('Service deployment is switching'), { status: 503 })
    if (this.changing.has(componentId)) throw new Error(`server bundle ${componentId} is changing`)
    bundle = this.loaded.get(componentId)
    if (!bundle) throw new Error(`server bundle ${componentId} is not loaded`)
    bundle.active++
    try { return await work(bundle) } finally {
      if (!--bundle.active) { for (const done of bundle.drained) done(); bundle.drained.clear() }
    }
  }

  private recover(bundle: LoadedServerBundle): Promise<void> {
    return bundle.recovery ??= this.context.observe.run('service.plugin.worker.recover', { componentId: bundle.release.componentId, version: bundle.release.version }, () =>
      this.change(bundle.release.componentId, async () => {
        if (this.closing) throw new Error('server bundle host is closing')
        if (this.loaded.get(bundle.release.componentId) !== bundle) throw new Error(`server bundle ${bundle.release.componentId} changed before recovery`)
        await bundle.fiber.terminated()
        await this.applyBundle(bundle.release, bundle.bytes, false, undefined, bundle.sideload === true)
      }))
  }

  async rollback(componentId: string): Promise<ComponentState> {
    return this.context.observe.run('service.plugin.rollback', { componentId, version: this.loaded.get(componentId)?.release.version }, () => this.rollbackObserved(componentId))
  }

  private async rollbackObserved(componentId: string): Promise<ComponentState> {
    return this.change(componentId, async () => {
      const previous = this.previous.get(componentId)
      if (!previous) throw new Error(`server bundle ${componentId} has no rollback version`)
      return this.applyBundle(previous.release, previous.bytes)
    })
  }

  async disable(componentId: string): Promise<void> {
    return this.context.observe.run('service.plugin.disable', { componentId, requestedVersion: this.loaded.get(componentId)?.release.version }, operation => this.change(componentId, async () => {
      const current = this.loaded.get(componentId)
      const version = current?.release.version
      operation.result({ version, existed: !!current })
      if (current) {
        await this.commit(componentId)
        await this.disposeBundle(current)
      }
      operation.event('service.plugin.disabled', { componentId, version, existed: !!current })
    }))
  }

  private async disposeLoaded(options?: { forceOnTimeout?: boolean }): Promise<void> {
    const results = await Promise.allSettled([...this.loaded.values()].map(async bundle => {
      try {
        if (options?.forceOnTimeout) {
          try {
            await this.drain(bundle)
          } catch (drainError) {
            this.context.observe.event('service.plugin.drain.forced', {
              componentId: bundle.release.componentId,
              version: bundle.release.version,
              reason: drainError instanceof Error ? drainError.message : String(drainError),
            })
          }
        } else {
          await this.drain(bundle)
        }
        await this.disposeBundle(bundle, options)
      } finally {
        if (options?.forceOnTimeout) {
          this.loaded.delete(bundle.release.componentId)
          this.previous.delete(bundle.release.componentId)
        }
      }
      this.loaded.delete(bundle.release.componentId)
      this.previous.delete(bundle.release.componentId)
    }))
    this.persistedShadowed.clear()
    this.apiTokenRegistryRevision += 1
    this.apiTokenRegistry = buildApiTokenRegistrySnapshot([...this.loaded.values()].map(bundle => bundle.artifact), this.apiTokenRegistryRevision)
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length && !options?.forceOnTimeout) throw new AggregateError(failures.map(result => result.reason), 'server bundle cleanup failed')
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.closePromise = this.context.observe.run('service.plugins.close', { componentId: 'teams-business-host' }, async operation => {
      await this.backgroundJobsStarting
      await this.backgroundJobs?.close()
      operation.event('service.shutdown.waiting', { componentId: 'teams-business-host', pendingChanges: this.changes.size, restoring: !!this.restoring, activeCalls: [...this.loaded.values()].reduce((total, bundle) => total + bundle.active, 0) })
      const results = await Promise.allSettled([...this.changes.values(), ...(this.restoring ? [this.restoring] : [])])
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
      try { await this.disposeLoaded(); await this.backgroundJobs?.releaseInterrupted() } catch (error) { failures.push(error) }
      if (failures.length) throw new AggregateError(failures, 'server bundle host shutdown failed')
      operation.event('service.shutdown.disposed', { componentId: 'teams-business-host', remaining: this.loaded.size })
    }).finally(() => this.resources?.close())
    return this.closePromise
  }
}

function declaredGitHubFrom(componentId: string, declaration: { webhook: boolean; patEncryption: boolean; optional?: true }, github: ServerPluginGitHub | undefined): ServerPluginGitHub | undefined {
  if (!github) {
    if (declaration.optional === true) return undefined
    throw new Error(`server bundle ${componentId} requires GitHub configuration and the host has none`)
  }
  if (declaration.optional === true && declaration.patEncryption && (typeof github.tokenEncryptionKey !== 'string' || !github.tokenEncryptionKey.trim())) {
    throw new Error(`server bundle ${componentId} has invalid GitHub PAT configuration`)
  }
  return {
    ...(declaration.patEncryption ? { tokenEncryptionKey: github.tokenEncryptionKey } : {}),
    ...(declaration.webhook && github.webhookSecret ? { webhookSecret: github.webhookSecret } : {}),
    ...(declaration.patEncryption && github.apiBase ? { apiBase: github.apiBase } : {}),
  }
}

function declaredCodeHubFrom(componentId: string, declaration: { webhook: boolean; patEncryption: boolean; optional?: true }, codehub: ServerPluginCodeHub | undefined): ServerPluginCodeHub | undefined {
  if (!codehub) {
    if (declaration.optional === true) return undefined
    throw new Error(`server bundle ${componentId} requires CodeHub configuration and the host has none`)
  }
  if (declaration.optional === true && declaration.patEncryption && (typeof codehub.tokenEncryptionKey !== 'string' || !codehub.tokenEncryptionKey.trim())) {
    throw new Error(`server bundle ${componentId} has invalid CodeHub PAT configuration`)
  }
  return {
    ...(declaration.patEncryption ? { tokenEncryptionKey: codehub.tokenEncryptionKey } : {}),
    ...(declaration.patEncryption ? { allowedHosts: codehub.allowedHosts } : {}),
    ...(codehub.allowLoopbackInstance === undefined ? {} : { allowLoopbackInstance: codehub.allowLoopbackInstance }),
  }
}

function declaredGitCodeFrom(componentId: string, declaration: { webhook: boolean; patEncryption: boolean; optional?: true }, gitcode: ServerPluginGitCode | undefined): ServerPluginGitCode | undefined {
  if (!gitcode) {
    if (declaration.optional === true) return undefined
    throw new Error(`server bundle ${componentId} requires GitCode configuration and the host has none`)
  }
  if (declaration.optional === true && declaration.patEncryption && (typeof gitcode.tokenEncryptionKey !== 'string' || !gitcode.tokenEncryptionKey.trim())) {
    throw new Error(`server bundle ${componentId} has invalid GitCode PAT configuration`)
  }
  return {
    ...(declaration.patEncryption ? { tokenEncryptionKey: gitcode.tokenEncryptionKey } : {}),
    ...(declaration.patEncryption && gitcode.apiBase ? { apiBase: gitcode.apiBase } : {}),
  }
}
