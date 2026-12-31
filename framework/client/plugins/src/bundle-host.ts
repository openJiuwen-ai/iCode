// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename,dirname,isAbsolute,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { checkUiHostCompatibility } from '../../../../engineering/release/contracts/ui-api.js'
import type { ComponentInstallation,ComponentState } from '../../../shared/component-contracts/component-state.js'
import { dependencySatisfied } from '../../../shared/dependencies/dependencies.js'
import type { InstalledBundle,PreparedBundleRelease } from '../../../shared/installation-contracts/bundle-installation.js'
import type { ComponentOperationIntent,ComponentOperationRecord } from '../../../shared/installation-contracts/installation-state.js'
import type { ClientBuiltinResources } from '../../../shared/plugin-contracts/builtin-skills.js'
import { bundleFiles,type BundleManifest } from '../../../shared/plugin-contracts/bundle-manifest.js'
import type { ClientPluginRequestContext } from '../../../shared/plugin-contracts/calls.js'
import { checkedClientComponentsSnapshot,type ClientComponentsSnapshot } from '../../../shared/plugin-contracts/client-components.js'
import { assertUniqueExtensionImplementations, checkedExtensionRegistrySnapshot, checkThirdPartyExtensionsDeclaration, type ExtensionProviderEntry, type ExtensionRegistrySnapshot } from '../../../shared/plugin-contracts/extensions.js'
import type { ClientDeviceManagement,ClientPluginLauncher } from '../../../shared/plugin-contracts/client-service.js'
import type { RemoteDelegationBridge, RemoteDesktopCapabilities } from '../../../shared/plugin-contracts/remote-delegation.js'
import type { RuntimeConfigValues } from '../../../shared/plugin-contracts/configuration.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { PluginIsolationObservation } from '../../../shared/plugin-contracts/isolation-observation.js'
import { checkedCliContributions } from '../../../shared/plugin-validation/cli-contribution.js'
import { checkedCliScopeResolver } from '../../../shared/plugin-validation/cli-scope.js'
import { PluginError } from '../../../shared/plugin-contracts/plugins.js'
import { assertUniquePlatformDeclarations, checkedActivationPolicy,checkedDependencyDeclarations,checkedDispatchActions,checkedHostDispatch,checkedHostIdentity,checkedHostOnlyActions,checkedPeerActions,checkedPluginCapabilities,checkedPluginExtensions,checkedRemoteDelegatedActions,checkedRemoteDelegation,checkedScheduleDeclarations,checkedStartupPolicy,checkPluginScope,isEagerActivation,isLazyDependency } from '../../../shared/plugin-validation/declarations.js'
import { PluginScheduler } from './plugin-scheduler.js'
import { dependencyOrder } from '../../../shared/plugin-validation/dependency-order.js'
import { checkHostDispatch,checkPluginCall,pluginDependencyError } from '../../../shared/plugin-validation/runtime-policy.js'
import { validateUiContribution } from '../../ui/src/contracts/ui-contributions.js'
import { validateUiExtensions } from '../../ui/src/contracts/ui-state.js'
import type { ClientInstallationServices } from '../contracts/installation.js'
import { selectBuiltinSkills } from './builtin-skill-selection.js'

import { within } from '../../../shared/deadline/deadline.js'
import type { ClientPluginCaller } from '../../../shared/plugin-contracts/client-service.js'
import type { BrowserCallContext,RemoteLease } from '../../../shared/plugin-contracts/native-plugin.js'
import { IsolatedPlugin, PluginStartupTimeoutError } from '../../../shared/plugin-isolation/isolated-plugin.js'
import { isSupportedUiApi } from '../../ui/src/contracts/ui.js'

const observationHeaders = (context: Context) => context.observe?.headers() ?? {}

export type UiHostCapability = Pick<ReleaseManifest, 'componentId' | 'version' | 'supportedUiApis' | 'clientHostContractVersion' | 'windowsEnvHelperProtocol' | 'requiresWindowsEnvHelperProtocol'> & { hostApi?: string }
export type UiHostCapabilities = (uiApi?: string, options?: { fresh?: boolean }) => readonly UiHostCapability[] | Promise<readonly UiHostCapability[]>

export class PluginCompatibilityError extends Error {}

class PluginStartupError extends Error {
  readonly retryable: boolean
  constructor(readonly componentId: string, cause: unknown) {
    super(`plugin ${componentId} startup failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'PluginStartupError'
    this.retryable = cause instanceof PluginStartupTimeoutError
  }
}



interface BundleService {
  version: string
  health(): unknown
  call(input: unknown, callPlugin?: (target: string, input: unknown, headers?: Record<string, string>) => Promise<unknown>, headers?: Record<string, string>, browser?: BrowserCallContext, caller?: ClientPluginCaller, execution?: BundleExecution): Promise<unknown>
  configure?(values: RuntimeConfigValues): Promise<unknown>
}

type BundleExecution = { timeoutMs?: number; signal?: AbortSignal; requestContext?: ClientPluginRequestContext; terminateOnCancel?: boolean }

export interface LoadedBundle {
  recovery?: Promise<void>
  calledDependencies?: Set<string>
  rejectedDependency?: string
  sideload?: true
  manifest: BundleManifest
  directory: string
  revision: number
  fiber: IsolatedPlugin
  service: BundleService
  active: number
  lastUsedAt: number
  drained: Array<() => void>
  leases: Set<() => Promise<void>>
}

const THIRD_PARTY_PRIVILEGED_MANIFEST_FIELDS = [
  'hostOnlyActions',
  'hostIdentity',
  'remoteDelegation',
  'remoteDelegatedActions',
  'tools',
  'apiTokenDelegations',
  'github',
  'scm',
  'hostDispatch',
  'credentialIdentity',
  'backgroundJobs',
  'initializationActions',
  'cliScopeResolver',
  'objectStorage',
  'contentStream',
  'clientInstall',
] as const

export function checkedManifest(value: FeatureBundleManifest): BundleManifest {
  const manifest = value as BundleManifest
  if (!manifest || typeof manifest.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.id) || typeof manifest.version !== 'string' || !manifest.version || !['2', '3', '4', '5', '6'].includes(manifest.hostApi) || !manifest.business || !manifest.contract) {
    throw new Error('invalid or incompatible feature bundle manifest')
  }
  if (manifest.ui !== undefined ? !isSupportedUiApi(manifest.uiApi) : manifest.uiApi !== undefined || (manifest.contributions?.length ?? 0) > 0) throw new Error('UI contributions require a UI entry and the current UI API')
  validateUiExtensions(manifest.id, manifest.uiApi, manifest.uiExtensions)
  if ((manifest as { database?: unknown }).database !== undefined) throw new Error('client bundles cannot declare database access')
  if (manifest.terminalTransport !== undefined && (manifest.hostApi !== '6' || !['raw', 'engineio-websocket'].includes(manifest.terminalTransport))) throw new Error('invalid terminal transport declaration')
  if (manifest.contributions !== undefined) {
    if (!Array.isArray(manifest.contributions) || new Set(manifest.contributions.map(item => item?.id)).size !== manifest.contributions.length) throw new Error('invalid or duplicate UI contributions')
    for (const item of manifest.contributions) validateUiContribution(item, manifest.uiApi)
  }
  if (manifest.assets !== undefined && (!Array.isArray(manifest.assets) || manifest.assets.length > 32 || manifest.assets.some(file => typeof file !== 'string'))) throw new Error('invalid bundle assets')
  checkPluginScope(manifest.pluginScope)
  if (manifest.sourceKind !== undefined && !['teams', 'third-party'].includes(manifest.sourceKind)) throw new Error('invalid plugin source kind')
  if (manifest.hostApi === '6' && manifest.sourceKind === undefined) throw new Error('host API 6 requires plugin source kind')
  if (manifest.runtimePlatform !== undefined && !/^(darwin|linux|win32)-(arm64|x64)$/.test(manifest.runtimePlatform)) throw new Error('invalid plugin runtime platform')
  checkedStartupPolicy(manifest.startup)
  checkedActivationPolicy(manifest.activation)
  checkedScheduleDeclarations(manifest.schedules)
  checkedDependencyDeclarations(manifest.dependencies, manifest.id)
  checkedCliContributions(manifest.cliCommands)
  checkedCliScopeResolver(manifest.cliScopeResolver)
  checkedPeerActions(manifest.peerActions)
  checkedHostDispatch(manifest.hostDispatch)
  checkedDispatchActions(manifest.dispatchActions)
  const hostOnlyActions = checkedHostOnlyActions(manifest.hostOnlyActions)
  checkedRemoteDelegatedActions(manifest.remoteDelegatedActions, { sourceKind: manifest.sourceKind, pluginScope: manifest.pluginScope })
  checkedHostIdentity(manifest.hostIdentity, { sourceKind: manifest.sourceKind, pluginScope: manifest.pluginScope, hostOnlyActions })
  checkedRemoteDelegation(manifest.remoteDelegation, { sourceKind: manifest.sourceKind, pluginScope: manifest.pluginScope })
  checkedPluginCapabilities(manifest.capabilities)
  const extensions = checkedPluginExtensions(manifest.extensions)
  if (manifest.sourceKind === 'third-party') {
    if (manifest.pluginScope?.layer === 'platform') throw new Error('third-party plugin cannot declare a platform scope')
    if (manifest.startup === 'required') throw new Error("third-party plugin must not declare startup: 'required'")
    const raw = manifest as unknown as Record<string, unknown>
    for (const field of THIRD_PARTY_PRIVILEGED_MANIFEST_FIELDS) {
      if (raw[field] !== undefined) {
        throw new Error(`third-party plugin must not declare privileged field '${field}'`)
      }
    }
    checkThirdPartyExtensionsDeclaration(extensions, {
      componentId: manifest.id,
      scopeId: manifest.pluginScope?.id,
    })
  }
  for (const file of bundleFiles(manifest)) {
    if (typeof file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(file) || file === 'manifest.json' || file.includes('..')) throw new Error('bundle entry must be a file in the artifact directory')
  }
  return manifest
}


async function drained(bundle: LoadedBundle, timeoutMs: number): Promise<void> {
  if (!bundle.active) return
  await new Promise<void>((resolveDrain, reject) => {
    const done = () => { clearTimeout(timer); resolveDrain() }
    const timer = setTimeout(() => {
      bundle.drained = bundle.drained.filter(callback => callback !== done)
      reject(new Error(`plugin ${bundle.manifest.id} drain timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    bundle.drained.push(done)
  })
}

export class BundleHost {
  readonly loaded = new Map<string, LoadedBundle>()
  private requestInputPolicy?: (id: string, input: unknown, context?: ClientPluginRequestContext) => unknown
  private usageGuard?: (manifest: BundleManifest) => Promise<void>
  private usageVisible?: (manifest: BundleManifest) => boolean
  private installUsageGuard?: (manifest: BundleManifest) => Promise<void>
  private builtinResources?: ClientBuiltinResources
  setBuiltinResources(resources: ClientBuiltinResources) { this.builtinResources = resources }
  private remoteDelegation?: RemoteDelegationBridge
  setRemoteDelegation(delegation: RemoteDelegationBridge | undefined) { this.remoteDelegation = delegation }
  private remoteDesktop?: RemoteDesktopCapabilities
  setRemoteDesktop(desktop: RemoteDesktopCapabilities | undefined) { this.remoteDesktop = desktop }
  private launcher?: ClientPluginLauncher
  private compatibilityError?: (componentId: string) => string | undefined
  private revision = 0
  private componentRevisions = new Map<string, number>()
  private componentsReady = true
  private componentSource: () => readonly ComponentState[] = () => []
  private componentSnapshotKey = ''
  private componentSnapshotRevision = 0
  private extensionSnapshotKey = ''
  private extensionSnapshotRevision = 0

  private componentRevisionFor(id: string): number {
    let revision = this.componentRevisions.get(id)
    if (revision === undefined) {
      revision = ++this.revision
      this.componentRevisions.set(id, revision)
    }
    return revision
  }

  setComponentSource(source: () => readonly ComponentState[]) { this.componentSource = source; this.publishComponents() }
  setComponentsReady(ready: boolean) { this.componentsReady = ready; this.publishComponents() }
  private componentSnapshot(): ClientComponentsSnapshot {
    const components = [...this.componentSource(), ...this.components()].map(component => {
      const loaded = this.loaded.get(component.id)
      const manifest = loaded?.manifest ?? this.inventory.get(component.id)?.current.manifest
      const dormantReady = component.type === 'feature' && !loaded && this.isDormantReady(component.id)
      const runtimeRevision = loaded?.revision ?? (dormantReady ? this.componentRevisionFor(component.id) : undefined)
      return { id: component.id, type: component.type, version: component.version,
        active: !this.closing && !this.changing.has(component.id) && component.health === 'healthy' && (component.type !== 'feature' || !!loaded || dormantReady),
        ...(runtimeRevision !== undefined ? { runtimeRevision } : {}), ...(component.installation ? { digest: component.installation.digest } : {}),
        ...(manifest?.capabilities?.length ? { capabilities: [...manifest.capabilities] } : {}),
      }
    }).sort((a, b) => a.id.localeCompare(b.id))
    const ready = this.componentsReady && !this.closing, key = JSON.stringify([ready, components])
    if (key !== this.componentSnapshotKey) { this.componentSnapshotKey = key; this.componentSnapshotRevision++ }
    return checkedClientComponentsSnapshot({ contractVersion: 1, revision: this.componentSnapshotRevision, ready, components })
  }
  private extensionRegistrySnapshot(): ExtensionRegistrySnapshot {
    const entries: ExtensionProviderEntry[] = []
    for (const component of this.components()) {
      const loaded = this.loaded.get(component.id)
      const manifest = loaded?.manifest ?? this.inventory.get(component.id)?.current.manifest
      const impls = manifest?.extensions?.implements
      if (!manifest || !impls?.length) continue
      const dormantReady = !loaded && this.isDormantReady(component.id)
      const active = !this.closing && !this.changing.has(component.id) && component.health === 'healthy' && (!!loaded || dormantReady)
      for (const impl of impls) {
        entries.push({
          componentId: manifest.id,
          version: manifest.version,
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
  publishComponents() {
    const before = this.componentSnapshotRevision, snapshot = this.componentSnapshot()
    const beforeExt = this.extensionSnapshotRevision, extSnapshot = this.extensionRegistrySnapshot()
    if (before !== snapshot.revision) {
      for (const bundle of this.loaded.values()) if (['4', '5', '6'].includes(bundle.manifest.hostApi)) bundle.fiber.publishComponents(snapshot)
    }
    if (beforeExt !== extSnapshot.revision) {
      for (const bundle of this.loaded.values()) if (['4', '5', '6'].includes(bundle.manifest.hostApi)) bundle.fiber.publishExtensions(extSnapshot)
    }
  }

  setCompatibilityCheck(check: (componentId: string) => string | undefined): void { this.compatibilityError = check }
  private checkCompatibility(id: string): void {
    const error = this.compatibilityError?.(id)
    if (error) throw new PluginCompatibilityError(error)
  }

  readonly scheduler: PluginScheduler
  private pending = new Map<string, Promise<void>>()
  private activating = new Map<string, Promise<LoadedBundle>>()
  private changing = new Set<string>()
  private evicting = new Set<string>()
  private evictionSweep?: Promise<void>
  private closing = false
  private closePromise?: Promise<void>
  private startupErrors = new Map<string, string>()
  private startupBlockedEntries = new Set<string>()
  private retryableStartupErrors = new Set<string>()
  private startupRetryAttempts = new Map<string, number>()
  private startupRetryTimers = new Map<string, NodeJS.Timeout>()
  private startupRetryInFlight = new Set<Promise<void>>()
  private startupRetryValidationModes = new Map<string, 'version' | undefined>()
  private startupDeferred = new Set<string>()
  private usageSuspended = new Set<string>()
  private onStateChanged?: () => void
  private idleTimer?: NodeJS.Timeout
  private get inventoryState() { return this.installations.inventory }
  private get artifacts() { return this.installations.archive }
  private get artifactRoot() { return this.installations.artifactRoot }
  private get inventoryFile() { return this.installations.inventoryFile }
  private get inventory() { return this.inventoryState.inventory }
  private get operations() { return this.inventoryState.operations }
  private restoring?: Promise<void>
  private restored = false
  private activated = false

  constructor(private context: Context, private installations: ClientInstallationServices, private createObservation: (context: Context) => PluginIsolationObservation, private drainTimeoutMs = 5_000, private businessUrl?: string, private device?: ClientDeviceManagement, private executionTimeoutMs = 30_000, private lifecycle?: 'installation-validation', private uiHostCapabilities?: UiHostCapabilities, private localGatewayUrl?: string, private idleTimeoutMs = 15 * 60_000, private schedulerNow?: () => number, private startupTimeoutMs = drainTimeoutMs, private startupRetryDelaysMs: readonly number[] = [2_000, 5_000]) {
    if (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs <= 0) throw new Error('invalid drain timeout')
    if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) throw new Error('invalid plugin startup timeout')
    if (!Number.isFinite(executionTimeoutMs) || executionTimeoutMs <= 0) throw new Error('invalid plugin execution timeout')
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) throw new Error('invalid plugin idle timeout')
    if (startupRetryDelaysMs.some(delay => !Number.isFinite(delay) || delay < 0)) throw new Error('invalid plugin startup retry delays')
    if (this.inventoryFile && !this.artifactRoot) throw new Error('persistent bundle inventory requires an artifact root')
    const scheduleStoreFile = this.inventoryFile && this.lifecycle !== 'installation-validation'
      ? resolve(dirname(this.inventoryFile), 'plugin-schedules.json')
      : undefined
    this.scheduler = new PluginScheduler(this.context, (pluginId, input) => this.call(pluginId, input), this.schedulerNow, scheduleStoreFile)
    if (this.lifecycle !== 'installation-validation') {
      const sweepIntervalMs = Math.min(60_000, Math.max(25, Math.floor(this.idleTimeoutMs / 2)))
      this.idleTimer = setInterval(() => {
        if (this.evictionSweep) return
        void this.evictIdleNow().catch(error => {
          this.context.logger('bundle-host').error('plugin.eviction.sweep.failed', error)
        })
      }, sweepIntervalMs)
      this.idleTimer.unref()
    }
  }

  setRequestInputPolicy(policy: (id: string, input: unknown, context?: ClientPluginRequestContext) => unknown): void {
    this.requestInputPolicy = policy
  }

  setUsageGuard(guard: (manifest: BundleManifest) => Promise<void>, visible: (manifest: BundleManifest) => boolean, install: (manifest: BundleManifest) => Promise<void>): void {
    this.usageGuard = guard
    this.usageVisible = visible
    this.installUsageGuard = install
  }

  setOnStateChanged(listener: (() => void) | undefined): void {
    this.onStateChanged = listener
  }

  setLauncher(launcher: ClientPluginLauncher | undefined): void {
    this.launcher = launcher
  }

  private dispose(fiber: IsolatedPlugin, id: string): Promise<void> {
    return within(fiber.dispose(), this.drainTimeoutMs, `plugin ${id} dispose`)
  }

  private async revokeLeases(bundle: LoadedBundle): Promise<void> {
    const results = await Promise.allSettled([...bundle.leases].map(close => close()))
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed.length) throw new AggregateError(failed.map(result => result.reason), `plugin ${bundle.manifest.id} lease revocation failed`)
  }

  private async change<T>(id: string, work: (switchVersion: () => Promise<void>) => Promise<T>, prepare?: () => Promise<void>, operationId?: string, activate = true, schedules: 'drain' | 'pause' | 'unchanged' = 'drain'): Promise<T> {
    if (this.closing) throw new Error('bundle host is closing')
    if (this.restoring || this.inventoryFile && !this.restored) throw new Error('bundle inventory must finish restoring before changes')
    const previous = this.pending.get(id)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    this.pending.set(id, pending)
    await previous
    try {
      if ([...this.operations.values()].some(operation => operation.componentId === id && operation.status === 'pending-confirmation' && operation.id !== operationId)) throw new Error(`component ${id} has an operation awaiting confirmation`)
      await prepare?.()
      const switchVersion = async () => {
        this.changing.add(id)
        if (schedules !== 'unchanged') this.scheduler.pausePlugin(id)
        this.publishComponents()
        if (schedules === 'drain') await this.scheduler.drainPlugin(id, this.drainTimeoutMs)
        const current = this.loaded.get(id)
        if (current) { await this.revokeLeases(current); await drained(current, this.drainTimeoutMs) }
      }
      if (!operationId && activate) await switchVersion()
      return await work(switchVersion)
    } finally {
      this.changing.delete(id)
      if (schedules !== 'unchanged') this.scheduler.resumePlugin(id)
      try { this.publishComponents() }
      finally { if (this.pending.get(id) === pending) this.pending.delete(id); release() }
    }
  }

  installed(): InstalledBundle[] {
    return structuredClone([...this.inventory.values()])
  }

  installedManifest(id: string): BundleManifest | undefined {
    return this.inventory.get(id)?.current.manifest
  }

  installedReferences(): readonly InstalledBundle[] {
    return [...this.inventory.values()]
  }

  get persistent(): boolean { return this.inventoryFile !== undefined }

  directory(digest: string): string {
    return this.artifacts.directory(digest)
  }

  async restore(legacyFile?: string, activate = true): Promise<void> {
    return this.context.observe.run('plugins.restore', { componentId: 'teams-core', activate }, async operation => {
      if (this.closing || this.restoring || this.restored || this.loaded.size || this.pending.size) throw new Error('bundle restore requires an idle empty host')
      this.restoring = this.restoreState(legacyFile, activate)
      try {
        await this.restoring
        this.restored = true
        operation.event('plugins.restored', { componentId: 'teams-core', activate, installed: this.inventory.size, active: this.loaded.size, disabled: [...this.inventory.values()].filter(entry => !entry.enabled).length, rollback: [...this.inventory.values()].filter(entry => entry.previous !== undefined).length })
      } finally { this.restoring = undefined }
    })
  }

  private isSelfManaged(entry: InstalledBundle | undefined): boolean {
    return Boolean(entry?.market || entry?.local)
  }

  private isUsageVisible(entry: InstalledBundle): boolean {
    return Boolean(this.isSelfManaged(entry) || (this.usageVisible?.(entry.current.manifest) ?? entry.current.manifest.sourceKind !== 'third-party'))
  }

  private isDormantReady(id: string): boolean {
    if (this.loaded.has(id) || !this.activated) return false
    const entry = this.inventory.get(id)
    if (!entry?.enabled || isEagerActivation(entry.current.manifest)) return false
    if (this.startupErrors.has(id) || this.startupDeferred.has(id) || this.usageSuspended.has(id)) return false
    return this.isUsageVisible(entry)
  }

  isEnabled(id: string): boolean {
    return this.loaded.has(id) || this.inventory.get(id)?.enabled === true
  }

  private activeCatalogEntries(): Array<{ manifest: BundleManifest; directory: string }> {
    const entries: Array<{ manifest: BundleManifest; directory: string }> = []
    for (const entry of this.inventory.values()) {
      const id = entry.current.manifest.id
      const loaded = this.loaded.get(id)
      if (loaded?.sideload) {
        entries.push({ manifest: loaded.manifest, directory: loaded.directory })
        continue
      }
      if (!entry.enabled || this.startupErrors.has(id) || this.startupDeferred.has(id) || this.usageSuspended.has(id)) continue
      if (!this.isUsageVisible(entry)) continue
      entries.push(loaded ? { manifest: loaded.manifest, directory: loaded.directory } : { manifest: entry.current.manifest, directory: this.directory(entry.current.digest) })
    }
    for (const bundle of this.loaded.values()) {
      if (this.inventory.has(bundle.manifest.id)) continue
      if (!bundle.sideload && !(this.usageVisible?.(bundle.manifest) ?? bundle.manifest.sourceKind !== 'third-party')) continue
      entries.push({ manifest: bundle.manifest, directory: bundle.directory })
    }
    return entries
  }

  catalogManifests(): BundleManifest[] {
    return this.activeCatalogEntries().map(entry => entry.manifest)
  }

  installedManifests(): BundleManifest[] {
    const byId = new Map<string, BundleManifest>()
    for (const entry of this.inventory.values()) {
      byId.set(entry.current.manifest.id, entry.current.manifest)
    }
    for (const bundle of this.loaded.values()) {
      byId.set(bundle.manifest.id, bundle.manifest)
    }
    return [...byId.values()]
  }

  activeManifest(id: string): BundleManifest | undefined {
    const loaded = this.loaded.get(id)
    if (loaded) return loaded.manifest
    const entry = this.inventory.get(id)
    if (!entry?.enabled || this.startupErrors.has(id) || this.startupDeferred.has(id) || this.usageSuspended.has(id)) return undefined
    if (!this.isUsageVisible(entry)) return undefined
    return entry.current.manifest
  }

  private assertUniquePlatformDeclarations(candidate: BundleManifest, inventory: ReadonlyMap<string, InstalledBundle> = this.inventory): void {
    if (candidate.hostIdentity === undefined && candidate.remoteDelegation === undefined) return
    const others = new Map<string, BundleManifest>()
    for (const entry of inventory.values()) {
      if (!entry.enabled || entry.current.manifest.id === candidate.id) continue
      others.set(entry.current.manifest.id, entry.current.manifest)
    }
    for (const bundle of this.loaded.values()) {
      if (bundle.manifest.id === candidate.id) continue
      others.set(bundle.manifest.id, bundle.manifest)
    }
    assertUniquePlatformDeclarations([...others.values(), candidate])
  }

  private assertUniqueExtensionDeclarations(candidate: BundleManifest, inventory: ReadonlyMap<string, InstalledBundle> = this.inventory): void {
    if (!candidate.extensions?.implements?.length) return
    const others = new Map<string, BundleManifest>()
    for (const entry of inventory.values()) {
      if (!entry.enabled || entry.current.manifest.id === candidate.id) continue
      others.set(entry.current.manifest.id, entry.current.manifest)
    }
    for (const bundle of this.loaded.values()) {
      if (bundle.manifest.id === candidate.id) continue
      others.set(bundle.manifest.id, bundle.manifest)
    }
    assertUniqueExtensionImplementations(
      [...others.values(), candidate].map(manifest => ({ componentId: manifest.id, extensions: manifest.extensions })),
    )
  }

  private syncInventoryManifestSchedules(entries: Iterable<InstalledBundle>): void {
    if (this.lifecycle === 'installation-validation') return
    for (const entry of entries) {
      const id = entry.current.manifest.id
      if (!entry.enabled || this.startupDeferred.has(id) || this.startupErrors.has(id) || this.usageSuspended.has(id) || !this.isUsageVisible(entry)) continue
      this.scheduler.syncManifestSchedules(id, entry.current.manifest.schedules)
      this.scheduler.restorePluginDynamicSchedules(id)
    }
  }

  async activateRestored(plan: { deferred: ReadonlySet<string>; rejected: ReadonlyMap<string, string>; validationMode?: 'version'; includeOnDemand?: boolean }): Promise<void> {
    if (!this.restored) throw new Error('bundle inventory must finish restoring before activation')
    this.clearAllStartupRetries()
    this.startupErrors = new Map(plan.rejected)
    this.startupBlockedEntries.clear()
    this.startupDeferred = new Set(plan.deferred)
    const candidates: InstalledBundle[] = []
    for (const entry of this.inventory.values()) {
      const { manifest } = entry.current
      if (!entry.enabled || manifest.sourceKind === 'third-party' && !this.isSelfManaged(entry) || plan.deferred.has(manifest.id) || plan.rejected.has(manifest.id)) continue
      if (this.loaded.has(manifest.id)) throw new Error('restored plugin is already active')
      if (plan.includeOnDemand || isEagerActivation(manifest)) candidates.push(entry)
    }
    for (const entry of this.startupOrder(candidates)) await this.activateStartupEntry(entry, plan.validationMode)
    this.activated = true
    this.syncInventoryManifestSchedules(this.inventory.values())
    this.publishComponents()
  }

  async activateDeferred(plan: { deferred: ReadonlySet<string>; rejected: ReadonlyMap<string, string>; validationMode?: 'version'; includeOnDemand?: boolean }): Promise<void> {
    if (!this.restored) throw new Error('bundle inventory must finish restoring before deferred activation')
    const candidates: InstalledBundle[] = []
    const settledOnDemand: InstalledBundle[] = []
    for (const id of this.startupDeferred) {
      if (plan.deferred.has(id)) continue
      if (plan.rejected.has(id)) { this.startupErrors.set(id, plan.rejected.get(id)!); this.startupDeferred.delete(id); continue }
      const entry = this.inventory.get(id)
      if (entry?.enabled && !(entry.current.manifest.sourceKind === 'third-party' && !this.isSelfManaged(entry)) && !this.loaded.has(id)) {
        if (plan.includeOnDemand || isEagerActivation(entry.current.manifest)) candidates.push(entry)
        else { this.startupDeferred.delete(id); settledOnDemand.push(entry) }
      } else this.startupDeferred.delete(id)
    }
    for (const entry of this.startupOrder(candidates)) {
      await this.activateStartupEntry(entry, plan.validationMode)
      this.startupDeferred.delete(entry.current.manifest.id)
    }
    this.syncInventoryManifestSchedules(settledOnDemand)
    this.publishComponents()
  }

  private startupOrder(candidates: Iterable<InstalledBundle>): InstalledBundle[] {
    return dependencyOrder([...candidates], entry => entry.current.manifest.id,
      entry => (entry.current.manifest.dependencies ?? []).flatMap(dependency => dependency.host === 'service' ? [] : [dependency.componentId]))
  }

  private startupBlocked(id: string, inventory: ReadonlyMap<string, InstalledBundle> = this.inventory): string | undefined {
    const visited = new Set<string>([id])
    const pending = [id]
    while (pending.length) {
      const entry = inventory.get(pending.shift()!)
      for (const dependency of entry?.current.manifest.dependencies ?? []) {
        if (dependency.host === 'service' || visited.has(dependency.componentId)) continue
        visited.add(dependency.componentId)
        const error = this.startupErrors.get(dependency.componentId)
        if (error !== undefined) return `plugin ${id} startup blocked: dependency ${dependency.componentId} is unavailable: ${error}`
        pending.push(dependency.componentId)
      }
    }
    return undefined
  }

  private isolatesStartupFailure(_manifest: BundleManifest, error: unknown): boolean {
    return error instanceof PluginStartupError
  }

  private clearStartupRetry(id: string): void {
    const timer = this.startupRetryTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.startupRetryTimers.delete(id)
    }
    this.retryableStartupErrors.delete(id)
    this.startupRetryAttempts.delete(id)
    this.startupRetryValidationModes.delete(id)
  }

  private clearAllStartupRetries(): void {
    for (const timer of this.startupRetryTimers.values()) clearTimeout(timer)
    this.startupRetryTimers.clear()
    this.retryableStartupErrors.clear()
    this.startupRetryAttempts.clear()
    this.startupRetryValidationModes.clear()
  }

  private scheduleStartupRetry(id: string, validationMode?: 'version'): void {
    if (this.closing || this.lifecycle === 'installation-validation' || this.startupRetryTimers.has(id)) return
    const attempt = this.startupRetryAttempts.get(id) ?? 0
    if (attempt >= this.startupRetryDelaysMs.length) {
      this.retryableStartupErrors.delete(id)
      this.startupRetryValidationModes.delete(id)
      this.context.observe.event('plugin.startup.retry.exhausted', { componentId: id, attempts: attempt })
      return
    }
    const delayMs = this.startupRetryDelaysMs[attempt]!
    this.startupRetryValidationModes.set(id, validationMode)
    this.context.observe.event('plugin.startup.retry.scheduled', { componentId: id, attempt: attempt + 1, maxAttempts: this.startupRetryDelaysMs.length, delayMs })
    const timer = setTimeout(() => {
      this.startupRetryTimers.delete(id)
      const flight = this.retryTimedOutStartup(id).finally(() => { this.startupRetryInFlight.delete(flight) })
      this.startupRetryInFlight.add(flight)
    }, delayMs)
    timer.unref()
    this.startupRetryTimers.set(id, timer)
  }

  private async retryTimedOutStartup(id: string): Promise<void> {
    if (this.closing || this.loaded.has(id) || !this.startupErrors.has(id) || !this.retryableStartupErrors.has(id)) return
    const entry = this.inventory.get(id)
    if (!entry?.enabled || this.startupDeferred.has(id) || this.usageSuspended.has(id)) {
      this.clearStartupRetry(id)
      return
    }
    if (this.startupBlocked(id) !== undefined) return
    const validationMode = this.startupRetryValidationModes.get(id)
    const attempt = (this.startupRetryAttempts.get(id) ?? 0) + 1
    this.startupRetryAttempts.set(id, attempt)
    try {
      await this.context.observe.run('plugin.startup.retry', { componentId: id, version: entry.current.manifest.version, attempt }, async operation => {
        await this.change(id, async () => {
          if (this.closing || this.loaded.has(id) || !this.startupErrors.has(id)) return
          const fresh = this.inventory.get(id)
          if (!fresh?.enabled || this.startupDeferred.has(id) || this.usageSuspended.has(id)) return
          await this.applyBundle(fresh.current.manifest, this.directory(fresh.current.digest), false, undefined, undefined, fresh.market, validationMode, fresh.local)
        })
        operation.result({ recovered: this.loaded.has(id), attempt })
      })
      if (!this.loaded.has(id)) return
      const fresh = this.inventory.get(id)
      if (fresh) this.syncInventoryManifestSchedules([fresh])
      await this.unblockDependentStartups(validationMode)
      this.publishComponents()
      this.onStateChanged?.()
    } catch (error) {
      if (this.closing) return
      this.startupErrors.set(id, error instanceof Error ? error.message : String(error))
      if (error instanceof PluginStartupError && error.retryable) {
        this.scheduleStartupRetry(id, validationMode)
      } else {
        this.clearStartupRetry(id)
      }
      this.publishComponents()
      this.onStateChanged?.()
    }
  }

  private async unblockDependentStartups(validationMode?: 'version'): Promise<void> {
    const unblocked: InstalledBundle[] = []
    for (const id of [...this.startupBlockedEntries]) {
      if (this.startupBlocked(id) !== undefined) continue
      this.startupBlockedEntries.delete(id)
      this.startupErrors.delete(id)
      const entry = this.inventory.get(id)
      if (!entry?.enabled || this.startupDeferred.has(id) || this.usageSuspended.has(id) || this.loaded.has(id)) continue
      unblocked.push(entry)
    }
    const eager = unblocked.filter(entry => isEagerActivation(entry.current.manifest))
    const onDemand = unblocked.filter(entry => !isEagerActivation(entry.current.manifest))
    for (const entry of this.startupOrder(eager)) await this.activateStartupEntry(entry, validationMode)
    if (onDemand.length) this.syncInventoryManifestSchedules(onDemand)
  }

  private recordStartupFailure(manifest: BundleManifest, error: unknown, validationMode?: 'version'): void {
    this.startupBlockedEntries.delete(manifest.id)
    this.startupErrors.set(manifest.id, error instanceof Error ? error.message : String(error))
    if (!this.isolatesStartupFailure(manifest, error)) throw error
    if (error instanceof PluginStartupError && error.retryable && this.lifecycle !== 'installation-validation') {
      this.retryableStartupErrors.add(manifest.id)
      this.scheduleStartupRetry(manifest.id, validationMode)
    }
  }

  private async activateStartupEntry(entry: InstalledBundle, validationMode?: 'version'): Promise<void> {
    const { manifest, digest } = entry.current
    const blocked = this.startupBlocked(manifest.id)
    if (blocked !== undefined) {
      this.startupBlockedEntries.add(manifest.id)
      this.startupErrors.set(manifest.id, blocked)
      return
    }
    try {
      await this.change(manifest.id, () => this.applyBundle(manifest, this.directory(digest), false, undefined, undefined, entry.market, validationMode, entry.local))
    } catch (error) {
      this.recordStartupFailure(manifest, error, validationMode)
    }
  }

  private async restoreState(legacyFile?: string, activate = true): Promise<void> {
    const restored = await this.inventoryState.readRestoration({
      artifactRoot: this.artifactRoot!, archive: this.artifacts, checkedManifest,
      migrated: snapshot => this.context.observe.event('plugins.inventory.migrated', { componentId: 'teams-core', installed: snapshot.size, rollback: [...snapshot.values()].filter(entry => entry.previous !== undefined).length }),
    }, legacyFile)
    if (this.lifecycle !== 'installation-validation') await this.scheduler.loadPersistedDynamicSchedules()
    if (!restored) {
      if (activate) this.activated = true
      return
    }
    const { snapshot, operations } = restored
    for (const entry of snapshot.values()) {
      if (!entry.enabled) continue
      this.assertUniquePlatformDeclarations(entry.current.manifest, snapshot)
      this.assertUniqueExtensionDeclarations(entry.current.manifest, snapshot)
    }
    try {
      const candidates = activate ? [...snapshot.values()].filter(entry => entry.enabled && (this.isSelfManaged(entry) || entry.current.manifest.sourceKind !== 'third-party') && isEagerActivation(entry.current.manifest)) : []
      for (const entry of this.startupOrder(candidates)) {
        const { manifest, digest } = entry.current
        const blocked = this.startupBlocked(manifest.id, snapshot)
        if (blocked !== undefined) {
          this.startupBlockedEntries.add(manifest.id)
          this.startupErrors.set(manifest.id, blocked)
          continue
        }
        try {
          await this.applyBundle(manifest, resolve(this.artifactRoot!, digest), false, undefined, undefined, entry.market, undefined, entry.local)
        } catch (error) {
          this.recordStartupFailure(manifest, error)
        }
      }
      this.inventoryState.adoptRestored(snapshot, operations)
      if (activate) {
        this.activated = true
        this.syncInventoryManifestSchedules(this.inventory.values())
        this.publishComponents()
      }
    } catch (error) {
      const cleanup = await Promise.allSettled([...this.loaded.keys()].map(id => this.disableBundle(id, false)))
      const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError([error, ...failures.map(result => result.reason)], 'native bundle restore and cleanup failed')
      throw error
    }
  }

  activeWorkerIds(): string[] {
    return [...this.loaded.keys()].sort()
  }

  components(): ComponentState[] {
    const sourceOf = (entry: InstalledBundle | undefined) => entry?.local
      ? `local:${entry.local.path}`
      : entry?.market ? `npm:${entry.market.registry}${entry.market.name}` : undefined
    return [...this.loaded.values()].map((bundle): ComponentState => {
      const { manifest, fiber } = bundle
      const entry = this.inventory.get(manifest.id)
      const source = sourceOf(entry)
      const dependencyError = pluginDependencyError(manifest, id => this.activeManifest(id), bundle.calledDependencies, bundle.rejectedDependency)
      const error = dependencyError ?? fiber.error()
      return { id: manifest.id, type: 'feature', version: manifest.version, dependencies: manifest.dependencies ?? [], hostApi: manifest.hostApi, ...(manifest.uiApi !== undefined ? { uiApi: manifest.uiApi } : {}), ...(source ? { source } : {}), health: fiber.healthy() && !dependencyError ? 'healthy' : 'critical', ...(error ? { lastError: error } : {}), ...(entry ? { installation: this.installation(manifest.id)! } : {}) }
    }).concat(
      [...this.inventory.values()].filter(entry => !this.loaded.has(entry.current.manifest.id)).map((entry): ComponentState => {
        const { current, enabled } = entry
        const source = sourceOf(entry)
        const error = this.startupErrors.get(current.manifest.id)
        return { id: current.manifest.id, type: 'feature', version: current.manifest.version, dependencies: current.manifest.dependencies ?? [], hostApi: current.manifest.hostApi, ...(current.manifest.uiApi !== undefined ? { uiApi: current.manifest.uiApi } : {}), ...(source ? { source } : {}),
          health: !enabled ? 'offline' : error ? 'critical' : this.isDormantReady(current.manifest.id) ? 'healthy' : 'pending', ...(error ? { lastError: error } : {}), installation: this.installation(current.manifest.id)! }
      }),
    )
  }

  installation(id: string): ComponentInstallation | null { return this.inventoryState.installationOf(this.inventory.get(id)) }

  operation(id: string): ComponentOperationRecord | undefined { return structuredClone(this.operations.get(id)) }

  async executeOperation(input: ComponentOperationIntent, release?: ReleaseManifest, artifactBytes?: Buffer, signal?: AbortSignal): Promise<ComponentOperationRecord> {
    if (!this.inventoryFile || !this.artifactRoot) throw new Error('persistent bundle updater is not configured')
    this.installations.operations.check(input)
    if (!input.guard || input.action === 'rollback') throw new Error('native operation requires a change set installation guard')
    const intent = structuredClone(input)
    const artifact = release && structuredClone(release)
    const bytes = artifactBytes && Buffer.from(artifactBytes)
    if (intent.action === 'upgrade' ? !artifact || artifact.componentId !== intent.componentId || artifact.version !== intent.version || artifact.sha256 !== intent.sha256 : artifact !== undefined || bytes !== undefined) throw new Error('operation target does not match release')
    return this.change(intent.componentId, async switchVersion => {
      const recorded = this.operations.get(intent.id)
      if (recorded) {
        if (!this.installations.operations.same(recorded, intent)) throw new Error('operation ID already has a different target')
        return structuredClone(recorded)
      }
      const at = new Date().toISOString()
      const pending: ComponentOperationRecord = { ...intent, status: 'pending-confirmation', createdAt: at, updatedAt: at }
      await this.inventoryState.saveOperation(pending)
      try {
        await this.context.observe.run('plugin.component-operation', { componentId: intent.componentId, version: intent.version, 'operation.id': intent.id, 'change-set.id': intent.guard!.changeSetId, action: intent.action }, async operation => {
          try {
            if (intent.action === 'restore') {
              await switchVersion()
              const original = this.operations.get(intent.guard!.restoreOf!)
              this.installations.operations.restoration(intent, original, this.installation(intent.componentId))
              await this.restoreInstallation(pending, original!)
            } else {
              if (!this.installations.operations.sameInstallation(intent.guard!.baseline, this.installation(intent.componentId))) throw new Error('component installation changed after planning; upgrade conflicts')
              await this.applyReleaseWork(artifact!, signal, intent.id, bytes, pending, switchVersion)
            }
            await this.inventoryState.saveOperation({ ...this.operations.get(intent.id)!, status: 'completed', updatedAt: new Date().toISOString() })
            const result = this.operations.get(intent.id)!
            operation.event('plugin.component-operation.committed', {
              componentId: intent.componentId, action: intent.action, status: result.status,
              installed: result.installation !== null, version: result.installation?.version,
            })
            operation.result({ status: result.status, installed: result.installation !== null, version: result.installation?.version, enabled: result.installation?.enabled })
          } catch (error) {
            operation.event('plugin.component-operation.rejected', {
              componentId: intent.componentId, action: intent.action,
              'error.type': error instanceof Error ? error.name : 'Error',
            })
            throw error
          }
        })
      } catch (error) {
        const failed: ComponentOperationRecord = { ...this.operations.get(intent.id)!, status: 'failed', updatedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }
        await this.inventoryState.saveOperation(failed)
      }
      return structuredClone(this.operations.get(intent.id)!)
    }, undefined, intent.id)
  }

  private async restoreInstallation(operation: ComponentOperationRecord, original: ComponentOperationRecord): Promise<void> {
    const id = operation.componentId
    const baseline = operation.guard!.baseline
    if (original.status === 'failed' && original.installation === undefined) { await this.inventoryState.commit(id, this.inventory.get(id), operation); return }
    if (baseline) {
      const directory = this.directory(baseline.digest)
      const manifest = checkedManifest(JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8')))
      if (manifest.id !== id || manifest.version !== baseline.version || await this.artifacts.archive(manifest, directory) !== directory) throw new Error('frozen native restoration artifact mismatch')
      if (baseline.enabled) { await this.applyBundle(manifest, directory, true, operation, baseline.artifactSha256); return }
      await this.inventoryState.commit(id, { current: { manifest, digest: baseline.digest, ...(baseline.artifactSha256 ? { sourceSha256: baseline.artifactSha256 } : {}) }, enabled: false }, operation)
    } else await this.inventoryState.commit(id, undefined, operation)
    this.scheduler.clearPlugin(id)
    await this.scheduler.persistDynamicSchedules()
    const previous = this.loaded.get(id)
    this.loaded.delete(id)
    this.componentRevisions.delete(id)
    this.publishComponents()
    if (previous) await this.dispose(previous.fiber, id)
  }

  async restoreFrozenCombination(baseline: InstalledBundle[], componentIds: string[], activate = true, validationMode?: 'version'): Promise<void> {
    return this.context.observe.run('plugins.deployment.restore', { componentId: 'teams-core', components: componentIds.length }, async operation => {
      if (this.closing || this.restoring || this.pending.size || !this.restored) throw new Error('plugin host must be idle before combination restoration')
      const ids = new Set(componentIds)
      if (ids.size !== componentIds.length || baseline.some(entry => !ids.has(entry.current.manifest.id)) || new Set(baseline.map(entry => entry.current.manifest.id)).size !== baseline.length) throw new Error('invalid frozen plugin combination')
      const restored = new Map(baseline.map(entry => [entry.current.manifest.id, structuredClone(entry)]))
      for (const entry of restored.values()) {
        const revision = entry.current
        if (validationMode === 'version') {
          if (await this.artifacts.archive(revision.manifest, this.directory(revision.digest)) !== this.directory(revision.digest)) throw new Error('frozen plugin baseline content changed')
          continue
        }
        if (!revision.sourceSha256) throw new Error('frozen plugin baseline has no source artifact proof')
        await this.verifyPreparedRelease({ ...revision, sourceSha256: revision.sourceSha256 }, { componentId: revision.manifest.id, version: revision.manifest.version,
          hostApi: revision.manifest.hostApi, dependencies: revision.manifest.dependencies, sha256: revision.sourceSha256 })
      }
      const ordered: InstalledBundle[] = [], visiting = new Set<string>(), visited = new Set<string>()
      const visit = (entry: InstalledBundle) => {
        const id = entry.current.manifest.id
        if (visited.has(id)) return
        if (visiting.has(id)) { if (validationMode === 'version') return; throw new Error('frozen plugin baseline dependency cycle') }
        visiting.add(id)
        for (const dependency of checkedDependencyDeclarations(entry.current.manifest.dependencies, id)) {
          if (!entry.enabled || dependency.host === 'service') continue
          const provider = restored.get(dependency.componentId)
          if (dependency.optional && !provider?.enabled) continue
          if (provider) {
            if (validationMode !== 'version' && (!provider.enabled || !dependencySatisfied(provider.current.manifest.version, dependency.range))) throw new Error('incompatible frozen plugin baseline')
            visit(provider)
          }
        }
        visiting.delete(id); visited.add(id); ordered.push(entry)
      }
      for (const entry of restored.values()) visit(entry)
      for (const id of ids) this.changing.add(id)
      this.publishComponents()
      try {
        for (const id of ids) {
          this.scheduler.pausePlugin(id)
          await this.scheduler.drainPlugin(id, this.drainTimeoutMs)
          this.scheduler.clearPlugin(id)
          const loaded = this.loaded.get(id)
          this.componentRevisions.delete(id)
          if (loaded) { await this.revokeLeases(loaded); await drained(loaded, this.drainTimeoutMs); await this.dispose(loaded.fiber, id); this.loaded.delete(id) }
        }
        await this.scheduler.persistDynamicSchedules()
        await this.inventoryState.waitForCommits()
        const snapshot = new Map(this.inventory)
        for (const id of ids) { const entry = restored.get(id); if (entry) snapshot.set(id, entry); else snapshot.delete(id) }
        assertUniquePlatformDeclarations([...snapshot.values()].filter(entry => entry.enabled).map(entry => entry.current.manifest))
        assertUniqueExtensionImplementations([...snapshot.values()].filter(entry => entry.enabled).map(entry => ({ componentId: entry.current.manifest.id, extensions: entry.current.manifest.extensions })))
        await this.inventoryState.replaceSnapshot(snapshot)
        for (const entry of ordered) {
          if (!activate || !entry.enabled) continue
          const { manifest, digest } = entry.current
          if (!isEagerActivation(manifest)) continue
          const blocked = this.startupBlocked(manifest.id)
          if (blocked !== undefined) {
            this.startupBlockedEntries.add(manifest.id)
            this.startupErrors.set(manifest.id, blocked)
            continue
          }
          try {
            await this.applyBundle(manifest, this.directory(digest), false, undefined, undefined, entry.market, validationMode, entry.local)
          } catch (error) {
            this.recordStartupFailure(manifest, error, validationMode)
          }
        }
        if (activate) this.syncInventoryManifestSchedules(ordered)
        operation.event('plugins.deployment.restored', { components: ids.size, installed: restored.size })
      } finally { for (const id of ids) { this.changing.delete(id); this.scheduler.resumePlugin(id) } this.publishComponents() }
    })
  }

  async rollback(id: string): Promise<ComponentState> {
    return this.context.observe.run('plugin.rollback', { componentId: id }, () => this.change(id, async () => {
      const entry = this.inventory.get(id)
      const previous = entry?.previous
      if (!previous) throw new Error('previous bundle version is not available')
      return this.applyBundle(previous.manifest, this.directory(previous.digest), true, undefined, previous.sourceSha256, entry.market, undefined, entry.local)
    }))
  }

  contributions() {
    return this.activeCatalogEntries().filter(({ manifest }) => manifest.ui !== undefined).map(({ manifest, directory }) => ({
      id: manifest.id,
      version: manifest.version,
      uiApi: manifest.uiApi,
      ...(manifest.uiExtensions ? { uiExtensions: structuredClone(manifest.uiExtensions) } : {}),
      module: `/api/bundles/${manifest.id}/ui.js?v=${encodeURIComponent(manifest.version)}&d=${basename(directory)}`,
      contributions: manifest.contributions ?? [],
    }))
  }

  async apply(inputManifest: FeatureBundleManifest, artifactPath: string): Promise<ComponentState> {
    return this.context.observe.run('plugin.apply', { componentId: inputManifest.id, version: inputManifest.version }, () => this.change(inputManifest.id, () => this.applyBundle(inputManifest, artifactPath)))
  }

  async applySideload(inputManifest: FeatureBundleManifest, artifactPath: string): Promise<ComponentState> {
    return this.context.observe.run('plugin.apply', { componentId: inputManifest.id, version: inputManifest.version }, () =>
      this.change(inputManifest.id, () => this.applyBundle(inputManifest, artifactPath, false, undefined, undefined, undefined, undefined, undefined, false, true)))
  }

  async applyMarket(inputManifest: FeatureBundleManifest, artifactPath: string, market: { name: string; registry: string }): Promise<ComponentState> {
    if (inputManifest.sourceKind !== 'third-party' || inputManifest.hostApi !== '6'
      || !/^@teams-(?:user|group)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/[a-z0-9][a-z0-9._-]*$/.test(market.name)) throw new Error('invalid npm plugin installation identity')
    const source = new URL(market.registry)
    if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password || source.search || source.hash
      || source.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(source.hostname)) throw new Error('invalid npm plugin registry')
    return this.context.observe.run('plugin.apply', { componentId: inputManifest.id, version: inputManifest.version }, () =>
      this.change(inputManifest.id, () => this.applyBundle(inputManifest, artifactPath, true, undefined, undefined, market)))
  }

  async applyLocal(inputManifest: FeatureBundleManifest, artifactPath: string, local: { path: string }, expected?: InstalledBundle): Promise<ComponentState> {
    if (inputManifest.sourceKind !== 'third-party' || inputManifest.hostApi !== '6') throw new Error('local plugin requires Host API 6 and sourceKind third-party')
    if (!local || typeof local.path !== 'string' || !isAbsolute(local.path) || local.path.includes('\0')) throw new Error('invalid local plugin installation path')
    const normalized = { path: resolve(local.path) }
    return this.context.observe.run('plugin.apply', { componentId: inputManifest.id, version: inputManifest.version }, () =>
      this.change(inputManifest.id, () => this.applyBundle(inputManifest, artifactPath, true, undefined, undefined, undefined, undefined, normalized), async () => {
        if (expected && (this.inventory.get(inputManifest.id) !== expected || expected.local?.path !== normalized.path)) {
          throw new Error('local plugin installation changed during reload')
        }
      }))
  }

  async prepareRelease(release: ReleaseManifest, signal?: AbortSignal, transactionId: string = randomUUID(), artifactBytes?: Buffer): Promise<PreparedBundleRelease> {
    return this.withPreparedRelease(release, signal, transactionId, artifactBytes, async revision => revision, false)
  }

  async verifyPreparedRelease(revision: PreparedBundleRelease, release: Pick<ReleaseManifest, 'componentId' | 'version' | 'hostApi' | 'dependencies' | 'sha256'>): Promise<void> {
    await this.artifacts.verifyPreparedRelease(revision, release, checkedManifest)
  }

  async activatePreparedRelease(revision: PreparedBundleRelease, release: ReleaseManifest, transactionId: string = randomUUID(), validationMode?: 'version'): Promise<ComponentState> {
    const attributes = { componentId: revision.manifest.id, version: revision.manifest.version,
      'operation.id': transactionId, 'update.transaction.id': transactionId }
    return this.context.observe.run('plugin.release', attributes, async () => {
      const result = await this.change(revision.manifest.id, async () => {
        await this.verifyPreparedRelease(revision, release)
        return this.applyBundle(revision.manifest, this.directory(revision.digest), true, undefined, revision.sourceSha256, undefined, validationMode)
      })
      this.context.observe.event('update.completed', { ...attributes, phase: 'completed' })
      return result
    })
  }

  async applyRelease(release: ReleaseManifest, _publicKey: string, signal?: AbortSignal, transactionId: string = randomUUID(), artifactBytes?: Buffer): Promise<ComponentState> {
    return this.applyReleaseWork(release, signal, transactionId, artifactBytes)
  }

  private async applyReleaseWork(release: ReleaseManifest, signal: AbortSignal | undefined, transactionId: string, artifactBytes?: Buffer, operation?: ComponentOperationRecord, switchVersion?: () => Promise<void>): Promise<ComponentState> {
    return this.withPreparedRelease(release, signal, transactionId, artifactBytes,
      revision => this.applyBundle(revision.manifest, this.directory(revision.digest), true, operation, revision.sourceSha256), true, operation, switchVersion)
  }

  private async withPreparedRelease<T>(release: ReleaseManifest, signal: AbortSignal | undefined, transactionId: string,
    artifactBytes: Buffer | undefined, consume: (revision: PreparedBundleRelease) => Promise<T>, activate: boolean,
    operation?: ComponentOperationRecord, switchVersion?: () => Promise<void>): Promise<T> {
    if (!this.artifactRoot || !this.inventoryFile) throw new Error('persistent bundle updater is not configured')
    const preparation = this.installations.releasePreparation(checkedManifest)
    const { url, supplied } = preparation.checkedSource(release, artifactBytes)
    const attributes = { componentId: release.componentId, version: release.version, 'operation.id': transactionId, 'update.transaction.id': transactionId }
    return this.context.observe.run('plugin.release', attributes, async () => {
      const event = (phase: string) => this.context.observe.event(`update.${phase}`, { ...attributes, phase })
      let revision!: PreparedBundleRelease
      const prepare = async () => { revision = await preparation.prepare(release, url, supplied, signal, event) }
      const apply = async () => {
        signal?.throwIfAborted()
        try { return await consume(revision) } catch (error) {
          if ((error as NodeJS.ErrnoException).code) throw error
          throw this.installations.rejected(error instanceof Error ? error.message : String(error))
        }
      }
      const applied = operation ? (await prepare(), await switchVersion!(), await apply())
        : await this.change(release.componentId, apply, prepare, undefined, activate)
      if (activate) event('completed')
      return applied
    })
  }

  private async applyBundle(inputManifest: FeatureBundleManifest, artifactPath: string, persist = true, operation?: ComponentOperationRecord, sourceSha256?: string, market?: InstalledBundle['market'], validationMode?: 'version', local?: InstalledBundle['local'], preserveRevision = false, sideload = false): Promise<ComponentState> {
    if (market && local) throw new Error('bundle cannot carry both market and local provenance')
    const selfManaged = Boolean(market || local || sideload)
    const manifest = checkedManifest(inputManifest)
    this.assertUniquePlatformDeclarations(manifest)
    this.assertUniqueExtensionDeclarations(manifest)
    if (validationMode !== 'version' && manifest.uiApi !== undefined && Number(manifest.uiApi) >= 5) {
      if (!this.uiHostCapabilities) throw new Error(`plugin ${manifest.id} requires verified UI host capabilities`)
      checkUiHostCompatibility([...await this.uiHostCapabilities(manifest.uiApi, persist ? { fresh: true } : undefined), { componentId: manifest.id, version: manifest.version, hostApi: manifest.hostApi, uiApi: manifest.uiApi }])
    }
    if (validationMode !== 'version' && manifest.runtimePlatform !== undefined && manifest.runtimePlatform !== `${process.platform}-${process.arch}`) throw new Error(`plugin ${manifest.id} requires ${manifest.runtimePlatform}`)
    if (manifest.sourceKind === 'third-party' && !selfManaged) {
      if (!this.installUsageGuard) throw new Error('plugin usage state is unavailable')
      await this.installUsageGuard(manifest)
    }
    if (['4', '5', '6'].includes(manifest.hostApi) && !this.inventoryFile) throw new Error(`host API ${manifest.hostApi} requires persistent plugin storage`)
    if (!isAbsolute(artifactPath)) throw new Error('artifactPath must be absolute')
    let directory = resolve(artifactPath)
    const diskManifest = checkedManifest(JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8')))
    if (JSON.stringify(diskManifest) !== JSON.stringify(manifest)) {
      throw new Error('artifact manifest does not match apply request')
    }
    if (this.artifactRoot && !sideload) {
      directory = await this.artifacts.archive(manifest, directory, selfManaged)
    } else await Promise.all(bundleFiles(manifest).map(file => readFile(resolve(directory, file))))

    const stored = this.inventory.get(manifest.id)
    if (stored) {
      if (stored.current.manifest.hostIdentity !== undefined && manifest.hostIdentity === undefined) {
        throw new PluginError('INCOMPATIBLE_PLATFORM_DOWNGRADE', `plugin ${manifest.id}@${manifest.version} drops required hostIdentity declaration`)
      }
      if (stored.current.manifest.remoteDelegation !== undefined && manifest.remoteDelegation === undefined) {
        throw new PluginError('INCOMPATIBLE_PLATFORM_DOWNGRADE', `plugin ${manifest.id}@${manifest.version} drops required remoteDelegation declaration`)
      }
    }
    if (persist && stored) {
      if ((stored.market || market) && JSON.stringify(stored.market) !== JSON.stringify(market)) throw new Error('plugin ID is already owned by a different npm package or delivery source')
      if ((stored.local || local) && (!stored.local || !local)) throw new Error('plugin ID is already owned by a different delivery source')
    }
    if (this.inventoryFile && persist && validationMode !== 'version' && !local) {
      for (const retained of [stored?.current, stored?.previous]) {
        if (retained?.manifest.version === manifest.version && retained.digest !== basename(directory)) throw new Error('retained bundle version cannot change its contents')
      }
    }
    const suffix = `?bundle=${encodeURIComponent(manifest.version)}-${Date.now()}`
    let fiber: IsolatedPlugin | undefined
    let candidate: LoadedBundle
    try {
      this.publishComponents()
      const remoteDelegationChannel = this.remoteDelegation
        && manifest.sourceKind === 'teams'
        && manifest.pluginScope?.layer === 'platform'
        ? manifest.remoteDelegation?.channel
        : undefined
      const allowRemoteDesktop = Boolean(
        this.remoteDesktop
        && manifest.sourceKind !== 'third-party',
      )
      const allowHostApi5Privileges = manifest.hostApi === '5' && manifest.sourceKind !== 'third-party'
      fiber = await IsolatedPlugin.start(this.context, {
        observation: this.createObservation(this.context),
        journalDirectory: sideload && this.inventoryFile ? resolve(dirname(this.inventoryFile), 'sideload', manifest.id, 'worker-operations') : resolve(directory, '.host/worker-operations'),
        componentId: manifest.id, version: manifest.version,
        moduleUrl: pathToFileURL(resolve(directory, manifest.business)).href + suffix,
        ...(manifest.ui === undefined ? {} : { uiUrl: pathToFileURL(resolve(directory, manifest.ui)).href + suffix, uiApi: manifest.uiApi }),
        ...(this.lifecycle === 'installation-validation' ? {} : { schedules: {
          register: async schedule => {
            this.scheduler.registerDynamic(manifest.id, schedule)
            await this.scheduler.persistDynamicSchedules()
          },
          unregister: async scheduleId => {
            const removed = this.scheduler.unregisterDynamic(manifest.id, scheduleId)
            if (removed) await this.scheduler.persistDynamicSchedules()
            return removed
          },
          list: () => this.scheduler.list(manifest.id),
        } }),
        ...(['4', '5', '6'].includes(manifest.hostApi) ? { config: { components: { ...this.componentSnapshot(), revision: 0, ready: false }, extensions: { ...this.extensionRegistrySnapshot(), revision: 0 }, ...(this.lifecycle ? { lifecycle: this.lifecycle } : {}), dataDir: resolve(dirname(this.inventoryFile!), 'plugins', manifest.id, 'data'), ...(this.builtinResources ? { resources: true } : {}), businessUrl: this.businessUrl,
          ...(this.localGatewayUrl === undefined ? {} : { localGatewayUrl: this.localGatewayUrl }),
          ...(this.launcher ? { launcher: this.launcher } : {}),
          ...(this.lifecycle === 'installation-validation' ? {} : { schedules: true }),
          ...(remoteDelegationChannel ? { remoteDelegation: { endpointId: this.remoteDelegation!.endpointId, mode: this.remoteDelegation!.mode } } : {}),
          ...(allowRemoteDesktop ? { remoteDesktop: { endpointId: this.remoteDesktop!.endpointId, ...(this.remoteDesktop!.toolEnvironment ? { toolEnvironment: true } : {}) } } : {}),
          dependencies: manifest.hostApi === '5', hostDispatch: allowHostApi5Privileges && manifest.hostDispatch === true, ...(allowHostApi5Privileges && this.device ? { device: { nodeId: this.device.nodeId, ...(this.device.pending ? { pending: true as const } : {}) } } : {}) } } : {}),
        ...(remoteDelegationChannel ? { remoteDelegation: this.remoteDelegation, remoteDelegationChannel } : {}),
        ...(allowRemoteDesktop ? { remoteDesktop: this.remoteDesktop } : {}),
        hostApi: manifest.hostApi,
      }, this.startupTimeoutMs, this.executionTimeoutMs, this.drainTimeoutMs).catch(error => { throw new PluginStartupError(manifest.id, error) })
      const runtime = fiber
      if (this.builtinResources) runtime.setResourceSkills(async consumerId => {
        const skills = await this.builtinResources!.skills()
        if (consumerId === undefined) {
          const required = new Set([...this.inventory.values()].filter(item => item.enabled).flatMap(item => (item.current.manifest.dependencies ?? []).filter(dependency => dependency.host === 'resource').map(dependency => dependency.componentId)))
          return selectBuiltinSkills(skills, required)
        }
        const consumer = this.inventory.get(consumerId)
        if (!consumer?.enabled) throw new Error('Skill consumer is not installed or enabled')
        return (consumer.current.manifest.dependencies ?? []).filter(dependency => dependency.host === 'resource').map(dependency => {
          const selected = skills.find(item => item.artifact.componentId === dependency.componentId)
          if (!selected || !dependencySatisfied(selected.artifact.version, dependency.range)) throw new Error(`official Skill dependency unavailable: ${dependency.componentId}`)
          return selected
        })
      })
      const service: BundleService = {
        version: manifest.version,
        health: () => runtime.invoke('health', [], {}, observationHeaders(this.context)),
        call: (input, callPlugin, headers, browser, caller, execution) => runtime.invoke('call', manifest.hostApi === '6' ? [input, browser, caller] : ['4','5'].includes(manifest.hostApi) ? [input, caller] : [input], {
          ...(callPlugin ? { callPlugin } : {}),
          ...(allowHostApi5Privileges && this.device ? { bindDevice: token => this.device!.bind(token) } : {}),
        }, headers ?? observationHeaders(this.context), execution),
        ...(runtime.capabilities.configure ? { configure: values => runtime.invoke('configure', [values], {}, observationHeaders(this.context)) } : {}),
      }
      const revision = preserveRevision ? this.componentRevisionFor(manifest.id) : ++this.revision
      this.componentRevisions.set(manifest.id, revision)
      candidate = { manifest, directory, revision, fiber, service, active: 0, lastUsedAt: Date.now(), drained: [], leases: new Set(), ...(sideload ? { sideload: true as const } : {}) }
      const peerCaller: ClientPluginCaller = {
        componentId: manifest.id,
        sourceKind: manifest.sourceKind === 'third-party' ? 'third-party' : 'teams',
      }
      runtime.setBackgroundCall(async (target, input, headers, requestContext, signal, timeoutMs) => {
        if (this.closing || this.changing.has(manifest.id) || this.evicting.has(manifest.id) || this.loaded.get(manifest.id)?.fiber !== runtime) throw new Error('source plugin is not active')
        checkPluginCall(manifest, target, this.activeManifest(target), { action: (input as { action?: unknown } | null)?.action })
        candidate.active++
        candidate.lastUsedAt = Date.now()
        if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000)) throw new Error('Invalid background call timeout')
        try { return await this.callBundle(target, input, [manifest.id], headers, undefined, { requestContext, ...(signal ? { signal } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }, peerCaller) }
        finally {
          candidate.lastUsedAt = Date.now()
          if (!--candidate.active) candidate.drained.splice(0).forEach(resolveDrain => resolveDrain())
        }
      })
      runtime.setDispatch(async (target, input, headers, execution) => {
        if (this.closing || this.changing.has(manifest.id) || this.evicting.has(manifest.id) || this.loaded.get(manifest.id)?.fiber !== runtime) throw new Error('source plugin is not active')
        checkHostDispatch(manifest, this.activeManifest(target), input, target)
        if (execution?.timeoutMs !== undefined && (!Number.isSafeInteger(execution.timeoutMs) || execution.timeoutMs <= 0 || execution.timeoutMs > 600000)) throw new Error('Invalid host dispatch timeout')
        candidate.active++
        candidate.lastUsedAt = Date.now()
        try { return await this.callBundle(target, input, [manifest.id], headers, undefined, execution && { ...execution, terminateOnCancel: true }, peerCaller) }
        finally {
          candidate.lastUsedAt = Date.now()
          if (!--candidate.active) candidate.drained.splice(0).forEach(resolveDrain => resolveDrain())
        }
      })
      if (this.inventoryFile && persist) await this.inventoryState.commit(manifest.id, {
        current: { manifest, digest: basename(directory), ...(sourceSha256 ? { sourceSha256 } : {}) },
        previous: stored?.current.digest === basename(directory) ? stored.previous : stored?.current,
        enabled: true,
        ...(market ? { market } : {}),
        ...(local ? { local } : {}),
      }, operation)
    } catch (error) {
      if (fiber) {
        try { await this.dispose(fiber, manifest.id) } catch (cleanupError) { throw new AggregateError([error, cleanupError], `plugin ${manifest.id} candidate and cleanup failed`) }
      }
      throw error
    }
    const previous = this.loaded.get(manifest.id)
    this.loaded.set(manifest.id, candidate)
    this.usageSuspended.delete(manifest.id)
    this.startupErrors.delete(manifest.id)
    this.startupBlockedEntries.delete(manifest.id)
    this.clearStartupRetry(manifest.id)
    if (this.lifecycle !== 'installation-validation') this.scheduler.syncManifestSchedules(manifest.id, manifest.schedules)
    const beforeSnapshotRevision = this.componentSnapshotRevision
    const beforeExtRevision = this.extensionSnapshotRevision
    this.publishComponents()
    if (['4', '5', '6'].includes(manifest.hostApi)) {
      if (beforeSnapshotRevision === this.componentSnapshotRevision) fiber.publishComponents(this.componentSnapshot())
      if (beforeExtRevision === this.extensionSnapshotRevision) fiber.publishExtensions(this.extensionRegistrySnapshot())
    }
    if (previous && previous.fiber.capabilities.handoff && fiber.capabilities.handoff) {
      try {
        const state = await previous.fiber.invoke('handoff-export')
        if (state === undefined) this.context.observe.event('plugin.handoff.skipped', { componentId: manifest.id, from: previous.manifest.version, to: manifest.version, reason: 'empty' })
        else if (JSON.stringify(state).length > 65_536) this.context.observe.event('plugin.handoff.dropped', { componentId: manifest.id, from: previous.manifest.version, to: manifest.version, reason: 'oversized' })
        else await fiber.invoke('handoff-import', [state])
      } catch (error) {
        this.context.observe.event('plugin.handoff.failed', { componentId: manifest.id, from: previous.manifest.version, to: manifest.version }, error)
      }
    }
    try {
      if (previous) await this.dispose(previous.fiber, manifest.id)
    } catch (error) {
      this.context.observe.event('plugin.cleanup.failed', { componentId: manifest.id, version: previous?.manifest.version }, error)
      throw error
    }
    return this.components().find(component => component.id === manifest.id)!
  }

  async ensureActive(id: string, visiting = new Set<string>()): Promise<LoadedBundle> {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) throw new Error('invalid client plugin id')
    if (this.closing) throw new Error('bundle host is closing')
    if (this.restoring) throw new Error('bundle host is restoring')
    if (visiting.has(id)) throw new Error(`plugin ${id} activation dependency cycle`)
    const existingFlight = this.activating.get(id)
    if (existingFlight) return existingFlight
    if (this.evicting.has(id)) {
      await this.pending.get(id)
      if (this.closing) throw new Error('bundle host is closing')
      const retryFlight = this.activating.get(id)
      if (retryFlight) return retryFlight
    }
    let bundle = this.loaded.get(id)
    if (bundle) {
      if (bundle.recovery) await bundle.recovery
      else if (this.changing.has(id)) throw new Error(`bundle ${id} is changing; retry after the lifecycle operation`)
      else if (bundle.fiber.needsRecovery()) await this.recover(bundle)
      if (this.closing) throw new Error('bundle host is closing')
      if (this.changing.has(id)) throw new Error(`bundle ${id} is changing; retry after the lifecycle operation`)
      bundle = this.loaded.get(id)
      if (!bundle) throw new Error(`bundle ${id} is not loaded`)
      bundle.lastUsedAt = Date.now()
      return bundle
    }
    if (this.changing.has(id)) throw new Error(`bundle ${id} is changing; retry after the lifecycle operation`)
    const entry = this.inventory.get(id)
    if (!entry || !entry.enabled || this.startupDeferred.has(id) || this.usageSuspended.has(id)) throw new Error(`bundle ${id} is not loaded`)
    if (this.startupErrors.has(id)) throw new Error(`bundle ${id} is not loaded: ${this.startupErrors.get(id)}`)
    this.checkCompatibility(id)
    if (entry.current.manifest.sourceKind === 'third-party' && !this.isSelfManaged(entry)) {
      if (!this.usageGuard) throw new Error('plugin usage state is unavailable')
      await this.usageGuard(entry.current.manifest)
    }
    const flight = this.context.observe.run('plugin.activate.on-demand', { componentId: id, version: entry.current.manifest.version }, async operation => {
      const nextVisiting = new Set(visiting)
      nextVisiting.add(id)
      const depEntries: InstalledBundle[] = []
      const seen = new Set<string>([id])
      const queue = [entry]
      while (queue.length) {
        const current = queue.shift()!
        for (const dep of current.current.manifest.dependencies ?? []) {
          if (dep.host === 'service' || dep.host === 'resource' || seen.has(dep.componentId)) continue
          seen.add(dep.componentId)
          if (this.loaded.has(dep.componentId)) continue
          const depEntry = this.inventory.get(dep.componentId)
          if (!depEntry) continue
          if (!depEntry.enabled || this.usageSuspended.has(dep.componentId)) {
            if (dep.optional) continue
            throw new Error(`plugin ${id} cannot activate: dependency ${dep.componentId} is not installed or enabled`)
          }
          if (this.startupErrors.has(dep.componentId)) {
            if (dep.optional) continue
            throw new Error(`plugin ${id} cannot activate: dependency ${dep.componentId} failed startup: ${this.startupErrors.get(dep.componentId)}`)
          }
          depEntries.push(depEntry)
          queue.push(depEntry)
        }
      }
      this.startupOrder([entry, ...depEntries])
      const directDepIds = [...new Set(
        (entry.current.manifest.dependencies ?? [])
          .filter(dep => dep.host !== 'service' && dep.host !== 'resource' && !isLazyDependency(dep))
          .map(dep => dep.componentId)
          .filter(depId => {
            if (this.loaded.has(depId)) return false
            const depEntry = this.inventory.get(depId)
            return Boolean(depEntry && depEntry.enabled && !this.usageSuspended.has(depId) && !this.startupErrors.has(depId))
          }),
      )]
      if (directDepIds.length > 0) {
        const settled = await Promise.allSettled(directDepIds.map(depId => this.ensureActive(depId, nextVisiting)))
        const firstFailure = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
        if (firstFailure) throw firstFailure.reason
      }
      return await this.change(id, async () => {
        const loaded = this.loaded.get(id)
        if (loaded) { loaded.lastUsedAt = Date.now(); return loaded }
        const fresh = this.inventory.get(id)
        if (!fresh?.enabled || this.usageSuspended.has(id)) throw new Error(`bundle ${id} is not loaded`)
        await this.applyBundle(fresh.current.manifest, this.directory(fresh.current.digest), false, undefined, undefined, fresh.market, undefined, fresh.local, true)
        const activated = this.loaded.get(id)!
        activated.lastUsedAt = Date.now()
        operation.result({ activated: true, version: activated.manifest.version })
        return activated
      }, undefined, undefined, false, 'unchanged')
    }).finally(() => {
      if (this.activating.get(id) === flight) this.activating.delete(id)
    })
    this.activating.set(id, flight)
    return flight
  }

  private hasActiveDependentConsumer(id: string): boolean {
    for (const bundle of this.loaded.values()) {
      if (bundle.manifest.id === id) continue
      const busy = bundle.active > 0 || bundle.leases.size > 0 || this.activating.has(bundle.manifest.id)
      if (!busy) continue
      if ((bundle.manifest.dependencies ?? []).some(dep => dep.host !== 'service' && dep.host !== 'resource' && !isLazyDependency(dep) && dep.componentId === id)) {
        return true
      }
    }
    return false
  }

  async evictIdleNow(nowMs?: number): Promise<string[]> {
    const previous = this.evictionSweep
    let release!: () => void
    const sweep = new Promise<void>(resolve => { release = resolve })
    this.evictionSweep = sweep
    if (previous) await previous
    try {
      return await this.runIdleEvictionSweep(nowMs ?? Date.now(), nowMs)
    } finally {
      if (this.evictionSweep === sweep) this.evictionSweep = undefined
      release()
    }
  }

  private async runIdleEvictionSweep(nowMs: number, customNowMs?: number): Promise<string[]> {
    if (this.closing || this.restoring || this.lifecycle === 'installation-validation') return []
    const installedLoaded = [...this.loaded.values()]
      .map(bundle => this.inventory.get(bundle.manifest.id))
      .filter((entry): entry is InstalledBundle => entry !== undefined)
    const candidates = this.startupOrder(installedLoaded).reverse()
    const evicted: string[] = []
    for (const entry of candidates) {
      if (this.closing) break
      const id = entry.current.manifest.id
      if (isEagerActivation(entry.current.manifest) || !entry.enabled) continue
      if (this.pending.has(id) || this.changing.has(id) || this.activating.has(id)) continue
      const bundle = this.loaded.get(id)
      if (!bundle || bundle.sideload || bundle.active > 0 || bundle.leases.size > 0 || bundle.recovery) continue
      if (nowMs - bundle.lastUsedAt < this.idleTimeoutMs) continue
      if (this.hasActiveDependentConsumer(id)) {
        bundle.lastUsedAt = Date.now()
        continue
      }
      const observedLastUsedAt = bundle.lastUsedAt
      if (bundle.fiber.capabilities.busy) {
        let pluginBusy: boolean
        try {
          pluginBusy = Boolean(await bundle.fiber.invoke('is-busy', [], {}, {}, { timeoutMs: Math.min(2_000, this.drainTimeoutMs) }))
        } catch (error) {
          this.context.observe.event('plugin.eviction.busy-check.failed', { componentId: id, version: bundle.manifest.version }, error)
          pluginBusy = true
        }
        if (this.closing) break
        if (pluginBusy) {
          bundle.lastUsedAt = Date.now()
          continue
        }
      }
      if (this.closing) break
      this.evicting.add(id)
      let didEvict: boolean
      try {
        didEvict = await this.change(id, async () => {
          if (this.closing) return false
          const current = this.loaded.get(id)
          if (!current || current !== bundle) return false
          const checkNow = customNowMs ?? Date.now()
          if (current.active > 0 || current.leases.size > 0 || current.lastUsedAt !== observedLastUsedAt || checkNow - current.lastUsedAt < this.idleTimeoutMs) return false
          if (this.hasActiveDependentConsumer(id)) {
            current.lastUsedAt = Date.now()
            return false
          }
          const idleMs = checkNow - current.lastUsedAt
          this.loaded.delete(id)
          this.publishComponents()
          await this.dispose(current.fiber, id)
          this.context.observe.event('plugin.evicted.idle', { componentId: id, version: current.manifest.version, idleMs })
          return true
        }, undefined, undefined, false, 'unchanged')
      } finally {
        this.evicting.delete(id)
      }
      if (didEvict) evicted.push(id)
    }
    return evicted
  }

  async call(id: string, input: unknown, browser?: BrowserCallContext, execution?: BundleExecution, caller?: ClientPluginCaller): Promise<unknown> {
    const requestId = input && typeof input === 'object' ? Object.getOwnPropertyDescriptor(input, 'requestId')?.value : undefined
    return this.context.observe.run('plugin.call', {
      componentId: id, version: this.loaded.get(id)?.manifest.version ?? this.inventory.get(id)?.current.manifest.version,
      ...(typeof requestId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)
        ? { 'request.id': requestId.toLowerCase() } : {}),
    }, () => this.callBundle(id, input, caller ? [caller.componentId] : [], undefined, browser, execution, caller))
  }

  async configure(id: string, values: RuntimeConfigValues): Promise<void> {
    await this.ensureActive(id)
    await this.change(id, async () => {
      const bundle = this.loaded.get(id)
      if (!bundle?.service.configure) throw new Error(`client plugin ${id} does not support runtime configuration`)
      bundle.lastUsedAt = Date.now()
      await bundle.service.configure(values)
      await bundle.service.health()
      bundle.lastUsedAt = Date.now()
    })
  }

  private recover(bundle: LoadedBundle): Promise<void> {
    return bundle.recovery ??= this.context.observe.run('plugin.worker.recover', { componentId: bundle.manifest.id, version: bundle.manifest.version }, () =>
      this.change(bundle.manifest.id, async () => {
        if (this.closing) throw new Error('bundle host is closing')
        if (this.loaded.get(bundle.manifest.id) !== bundle) throw new Error(`bundle ${bundle.manifest.id} changed before recovery`)
        await bundle.fiber.terminated()
        const stored = this.inventory.get(bundle.manifest.id)
        await this.applyBundle(bundle.manifest, bundle.directory, false, undefined, undefined, stored?.market, undefined, stored?.local, false, bundle.sideload === true)
      }, undefined, undefined, true, 'pause'))
  }

  private async callBundle(id: string, input: unknown, ancestors: string[] = [], headers?: Record<string, string>, browser?: BrowserCallContext, execution?: BundleExecution, caller?: ClientPluginCaller): Promise<unknown> {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) throw new Error('invalid client plugin id')
    if (ancestors.includes(id)) throw new Error('client plugin call cycle')
    if (this.closing) throw new Error('bundle host is closing')
    if (this.restoring) throw new Error('bundle host is restoring')
    if (execution?.signal?.aborted) throw Object.assign(new Error('plugin call cancelled'), { name: 'AbortError' })
    let bundle = this.loaded.get(id)
    if (!bundle || this.evicting.has(id)) bundle = await this.ensureActive(id)
    else if (bundle.recovery) await bundle.recovery
    else if (this.changing.has(id)) throw new Error(`bundle ${id} is changing; retry after the lifecycle operation`)
    else if (bundle.fiber.needsRecovery()) await this.recover(bundle)
    if (this.closing) throw new Error('bundle host is closing')
    if (this.changing.has(id)) throw new Error(`bundle ${id} is changing; retry after the lifecycle operation`)
    if (execution?.signal?.aborted) throw Object.assign(new Error('plugin call cancelled'), { name: 'AbortError' })
    bundle = this.loaded.get(id)
    if (!bundle) throw new Error(`bundle ${id} is not loaded`)
    this.checkCompatibility(id)
    if (bundle.manifest.sourceKind === 'third-party' && !bundle.sideload && !this.isSelfManaged(this.inventory.get(id))) {
      if (!this.usageGuard) throw new Error('plugin usage state is unavailable')
      await this.usageGuard(bundle.manifest)
    }
    bundle.active++
    bundle.lastUsedAt = Date.now()
    let active = true
    try {
      const callPlugin = (target: string, value: unknown, propagated = headers ?? observationHeaders(this.context), signal?: AbortSignal) => {
        const envelope = value as { action?: unknown; command?: { action?: unknown } } | null
        const action = envelope?.command?.action ?? envelope?.action
        return this.context.observe.run('plugin.dependency.call', { componentId: id, version: bundle.manifest.version, 'dependency.target': target,
          ...(typeof action === 'string' && /^[a-z][a-z0-9._-]{0,95}$/i.test(action) ? { action } : {}),
          'operation.id': propagated['x-icode-operation-id'] }, () => {
          if (!active) throw new Error('client plugin call context has ended')
          try { checkPluginCall(bundle.manifest, target, this.activeManifest(target), { action: (value as { action?: unknown } | null)?.action }) } catch (error) { bundle.rejectedDependency = target; throw error }
          if (bundle.manifest.dependencies?.some(dep => dep.componentId === target)) (bundle.calledDependencies ??= new Set()).add(target)
          const cancellation = signal ?? execution?.signal
          const nestedRequestContext = execution?.requestContext && (
            execution.requestContext.expectedIdentity !== undefined || execution.requestContext.browserLocation !== undefined
          )
            ? {
                ...(execution.requestContext.expectedIdentity !== undefined ? { expectedIdentity: execution.requestContext.expectedIdentity } : {}),
                ...(execution.requestContext.browserLocation !== undefined ? { browserLocation: execution.requestContext.browserLocation } : {}),
              }
            : undefined
          const peerCaller: ClientPluginCaller = {
            componentId: id,
            sourceKind: bundle.manifest.sourceKind === 'third-party' ? 'third-party' : 'teams',
          }
          return this.callBundle(target, value, [...ancestors, id], propagated, undefined,
            { requestContext: nestedRequestContext, ...(execution?.timeoutMs !== undefined ? { timeoutMs: execution.timeoutMs } : {}), ...(cancellation ? { signal: cancellation } : {}) },
            peerCaller)
        })
      }
      const fallbackCaller: ClientPluginCaller | undefined = ancestors.length
        ? (() => {
            const ancestorId = ancestors[ancestors.length - 1]!
            const ancestorManifest = this.loaded.get(ancestorId)?.manifest ?? this.installedManifest(ancestorId)
            return {
              componentId: ancestorId,
              ...(ancestorManifest ? { sourceKind: ancestorManifest.sourceKind === 'third-party' ? 'third-party' as const : 'teams' as const } : {}),
            }
          })()
        : undefined
      const effectiveCaller = caller ?? fallbackCaller
      return await bundle.service.call(this.requestInputPolicy ? this.requestInputPolicy(id, input, execution?.requestContext) : input, ['4', '5', '6'].includes(bundle.manifest.hostApi) ? callPlugin : undefined, headers, bundle.manifest.hostApi === '6' ? browser : undefined, effectiveCaller, execution)
    } finally {
      active = false
      bundle.lastUsedAt = Date.now()
      if (!--bundle.active) bundle.drained.splice(0).forEach(resolveDrain => resolveDrain())
    }
  }

  async issueTerminal(id: string, terminalId: string, input: unknown, browser: BrowserCallContext): Promise<unknown> {
    this.checkCompatibility(id)
    if (this.closing || this.restoring || this.changing.has(id)) throw new Error(`bundle ${id} is unavailable`)
    const bundle = (!this.evicting.has(id) ? this.loaded.get(id) : undefined) ?? await this.ensureActive(id)
    if (this.closing || this.restoring || this.changing.has(id)) throw new Error(`bundle ${id} is unavailable`)
    if (bundle.manifest.sourceKind === 'third-party' && !bundle.sideload && !this.isSelfManaged(this.inventory.get(id))) {
      if (!this.usageGuard) throw new Error('plugin usage state is unavailable')
      await this.usageGuard(bundle.manifest)
    }
    if (!bundle.fiber.capabilities.terminal) throw new Error(`bundle ${id} does not provide terminal transport`)
    bundle.active++
    bundle.lastUsedAt = Date.now()
    try {
      return await this.context.observe.run('plugin.call', { componentId: id, version: bundle.manifest.version },
        () => bundle.fiber.invoke('terminal-issue', [terminalId, input, browser]))
    } finally {
      bundle.lastUsedAt = Date.now()
      if (!--bundle.active) bundle.drained.splice(0).forEach(resolveDrain => resolveDrain())
    }
  }

  private async remoteLease(id: string, method: 'terminal-consume', args: unknown[]): Promise<{ target: string; headers?: Record<string, string>; canUse(): Promise<boolean>; close(): Promise<void> }> {
    this.checkCompatibility(id)
    if (this.closing || this.restoring || this.changing.has(id)) throw new Error(`bundle ${id} is unavailable`)
    const bundle = (!this.evicting.has(id) ? this.loaded.get(id) : undefined) ?? await this.ensureActive(id)
    if (this.closing || this.restoring || this.changing.has(id)) throw new Error(`bundle ${id} is unavailable`)
    if (bundle.manifest.sourceKind === 'third-party' && !bundle.sideload && !this.isSelfManaged(this.inventory.get(id))) {
      if (!this.usageGuard) throw new Error('plugin usage state is unavailable')
      await this.usageGuard(bundle.manifest)
    }
    if (!bundle.fiber.capabilities.terminal) throw new Error(`bundle ${id} does not provide terminal transport`)
    bundle.active++
    bundle.lastUsedAt = Date.now()
    let retained = false
    let lease: RemoteLease
    try {
      lease = await this.context.observe.run('plugin.call', { componentId: id, version: bundle.manifest.version },
        () => bundle.fiber.invoke(method, args)) as RemoteLease
      retained = true
    } finally {
      bundle.lastUsedAt = Date.now()
      if (!retained && !--bundle.active) bundle.drained.splice(0).forEach(resolveDrain => resolveDrain())
    }
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      bundle.leases.delete(close)
      try { await bundle.fiber.invoke('lease-close', [lease.leaseId]) }
      finally {
        bundle.lastUsedAt = Date.now()
        if (!--bundle.active) bundle.drained.splice(0).forEach(resolveDrain => resolveDrain())
      }
    }
    if (this.closing || this.changing.has(id) || this.loaded.get(id) !== bundle) {
      await close()
      throw new Error(`bundle ${id} is changing`)
    }
    bundle.leases.add(close)
    return {
      target: lease.target, headers: lease.headers,
      canUse: async () => !closed && !this.compatibilityError?.(id) && (bundle.manifest.sourceKind !== 'third-party' || bundle.sideload === true || this.isSelfManaged(this.inventory.get(id)) || !!this.usageGuard && await this.usageGuard(bundle.manifest).then(() => true, () => false)) && await bundle.fiber.invoke('lease-use', [lease.leaseId]) === true,
      close,
    }
  }

  openTerminal(id: string, ticket: string, terminalId: string, browser: BrowserCallContext, transport: 'raw' | 'engineio-websocket' = 'raw') {
    const manifest = this.activeManifest(id)
    if ((manifest?.terminalTransport ?? 'raw') !== transport) throw new Error('terminal transport is not declared by this plugin')
    return this.remoteLease(id, 'terminal-consume', [ticket, terminalId, browser]).then(lease => ({ ...lease, transport }))
  }


  async disable(id: string): Promise<void> {
    return this.context.observe.run('plugin.disable', { componentId: id, requestedVersion: this.loaded.get(id)?.manifest.version }, operation => this.change(id, async () => {
      const version = this.loaded.get(id)?.manifest.version
      operation.result({ version, existed: version !== undefined })
      await this.disableBundle(id)
      operation.event('plugin.disabled', { componentId: id, version, existed: version !== undefined })
    }))
  }

  private async disableBundle(id: string, persist = true): Promise<void> {
    const bundle = this.loaded.get(id)
    const stored = this.inventory.get(id)
    if (persist) {
      this.clearStartupRetry(id)
      this.startupBlockedEntries.delete(id)
      this.scheduler.clearPlugin(id)
      await this.scheduler.persistDynamicSchedules()
    }
    if (this.inventoryFile && persist && stored) await this.inventoryState.commit(id, { ...stored, enabled: false })
    this.componentRevisions.delete(id)
    if (!bundle) {
      if (persist) this.publishComponents()
      return
    }
    this.loaded.delete(id)
    this.publishComponents()
    await this.dispose(bundle.fiber, id)
  }

  async suspendUsage(id: string): Promise<void> {
    await this.change(id, async () => {
      this.usageSuspended.add(id)
      this.scheduler.clearPlugin(id)
      await this.scheduler.persistDynamicSchedules()
      await this.disableBundle(id, false)
    })
  }

  async resumeUsage(id: string): Promise<void> {
    const entry = this.inventory.get(id)
    if (!entry?.enabled || this.loaded.has(id) || this.isSelfManaged(entry) || entry.current.manifest.sourceKind !== 'third-party') return
    await this.change(id, async () => {
      if (this.inventory.get(id) !== entry || this.loaded.has(id)) return
      this.usageSuspended.delete(id)
      if (isEagerActivation(entry.current.manifest)) {
        await this.applyBundle(entry.current.manifest, this.directory(entry.current.digest), false)
      } else {
        this.syncInventoryManifestSchedules([entry])
        this.publishComponents()
      }
    })
  }

  async enable(id: string): Promise<ComponentState> {
    const entry = this.inventory.get(id)
    if (!entry) throw new Error('native plugin is not installed')
    return this.context.observe.run('plugin.enable', { componentId: id, version: entry.current.manifest.version }, () =>
      this.change(id, () => this.applyBundle(entry.current.manifest, this.directory(entry.current.digest), true, undefined, entry.current.sourceSha256, entry.market, undefined, entry.local), async () => {
        if (this.inventory.get(id) !== entry) throw new Error('plugin installation changed before enable')
      }))
  }

  async removeMarket(id: string): Promise<void> {
    return this.context.observe.run('plugin.uninstall', { componentId: id }, () => this.change(id, async () => {
      if (!this.inventory.get(id)?.market) throw new Error('npm plugin is not installed')
      this.clearStartupRetry(id)
      this.startupBlockedEntries.delete(id)
      this.startupErrors.delete(id)
      this.scheduler.clearPlugin(id)
      await this.scheduler.persistDynamicSchedules()
      await this.inventoryState.commit(id, undefined)
      const previous = this.loaded.get(id)
      this.loaded.delete(id)
      this.componentRevisions.delete(id)
      this.publishComponents()
      if (previous) await this.dispose(previous.fiber, id)
    }))
  }

  async removeLocal(id: string): Promise<void> {
    return this.context.observe.run('plugin.uninstall', { componentId: id }, () => this.change(id, async () => {
      if (!this.inventory.get(id)?.local) throw new Error('local plugin is not installed')
      this.clearStartupRetry(id)
      this.startupBlockedEntries.delete(id)
      this.startupErrors.delete(id)
      this.scheduler.clearPlugin(id)
      await this.scheduler.persistDynamicSchedules()
      await this.inventoryState.commit(id, undefined)
      const previous = this.loaded.get(id)
      this.loaded.delete(id)
      this.componentRevisions.delete(id)
      this.publishComponents()
      if (previous) await this.dispose(previous.fiber, id)
    }))
  }

  uiFile(id: string): string | undefined {
    const entry = this.activeCatalogEntries().find(({ manifest }) => manifest.id === id)
    return entry?.manifest.ui === undefined ? undefined : resolve(entry.directory, entry.manifest.ui)
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.clearAllStartupRetries()
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = undefined
    }
    this.publishComponents()
    this.closePromise = this.context.observe.run('plugins.close', { componentId: 'teams-core' }, async operation => {
      operation.event('plugins.shutdown.waiting', { componentId: 'teams-core', pendingChanges: this.pending.size, restoring: !!this.restoring, activeCalls: [...this.loaded.values()].reduce((total, bundle) => total + bundle.active, 0) })
      const schedulerClose = await Promise.allSettled([this.scheduler.close(this.drainTimeoutMs)])
      const pending = await Promise.allSettled([...this.pending.values(), ...this.startupRetryInFlight, ...(this.restoring ? [this.restoring] : []), ...(this.evictionSweep ? [this.evictionSweep] : [])])
      const results = await Promise.allSettled([...this.loaded.values()].map(async bundle => {
        await this.revokeLeases(bundle)
        await drained(bundle, this.drainTimeoutMs)
        await this.disableBundle(bundle.manifest.id, false)
      }))
      const failures = [...schedulerClose, ...pending, ...results].filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'bundle host shutdown failed')
      operation.event('plugins.shutdown.disposed', { componentId: 'teams-core', remaining: this.loaded.size })
    })
    return this.closePromise
  }
}
