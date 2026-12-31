// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { upgradeErrorMessage } from './upgrade-error.js'
import { resolveKnownEntry, resolveOperationOwner, sameInstallationEntry } from './installation-path.js'
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Agent } from 'undici'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { createSingleFlight } from '@icode-teams/plugin-sdk/host/async-control'
import { accountServiceCall } from '@icode-teams/plugin-sdk/foundation/identity-service-call'
import { upgradeBlocked, upgradeRunning, availableChrysUpdate, checkedChrysArtifactUrl, checkedChrysCatalog, type ChrysCatalogRequest, type ChrysEngineLocation, type ChrysRuntimeRequest, type ChrysUpgradeOperation } from '../shared/chrys.js'
import { ChrysRuntime, UpgradeStartRejected, chrysEnvironment, invalidateUvToolEntries, runChrysCommand, officialChrysBinaryPath, uvToolInventory, type ChrysIsolationMode, type UvToolEntry } from './runtime.js'
import { OperationSaveError } from './runtime-storage.js'
import { optionalLauncherIdentity } from './installation-verification.js'
import { clearSelectedChrys, discoverChrys, discoverChrysCandidates, inspectChrys, installationPaths, isolatedDiscoveryEntries, readSelectedChrys, saveSelectedChrys, type ChrysInstallation, type SelectedChrysRecord } from './discovery.js'

import { bindManagedRuntime, inspectManagedRuntime } from './managed-runtime.js'
import { managedRootName, absentPath } from './managed-root.js'
import { resolveTeamsAuthEnvironment } from './auth-env.js'
import { disposeReadonlyConfigAcps } from './configuration/acp.js'
import { chrysAvailability } from '../shared/chrys-availability.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export async function createChrysLifecycle(ctx: Context, config: ClientPluginConfig, retireConnections?: (entries: string[]) => Promise<void>) {
  const pluginStateDir = dirname(dirname(dirname(config.dataDir)))
  const pluginsDir = basename(dirname(dirname(config.dataDir)))
  const dataDirName = basename(dirname(config.dataDir))
  const inferredInstallRoot = ['agent-adapter-icode', 'agent-adapter-chrys'].includes(dataDirName) && pluginsDir === 'plugins'
    && basename(pluginStateDir) === 'state' ? dirname(pluginStateDir) : undefined
  const installRoot = process.env.ICODE_INSTALL_ROOT ?? inferredInstallRoot
  const explicitRootRaw = process.env.ICODE_CHRYS_HOME?.trim()
  if (explicitRootRaw && !isAbsolute(explicitRootRaw)) throw new Error('ICODE_CHRYS_HOME must be an absolute path')
  const explicitRoot = explicitRootRaw ? resolve(explicitRootRaw) : undefined
  const managedRoot = !explicitRoot && installRoot ? await managedRootName(config.dataDir, installRoot) : undefined
  const legacyRoot = explicitRoot ?? (installRoot && managedRoot ? join(installRoot, managedRoot) : undefined)
  const isolatedRoot = explicitRoot
  const uvRoot = isolatedRoot ? join(isolatedRoot, 'uv') : undefined
  const runtime = new ChrysRuntime({
    gateway: {
      async call(_featureId, input) {
        if (!config.dependencies) throw new Error('background dependency contract is unavailable')
        return accountServiceCall<ChrysCatalogRequest>(config.dependencies.call, 'chrys-release-catalog-server')(input)
      },
      async download(_featureId, url, destination, signal, archiveOrigin) {
        const artifact = checkedChrysArtifactUrl(url, archiveOrigin)
        const downloadSignal = AbortSignal.any([AbortSignal.timeout(10 * 60_000), ...(signal ? [signal] : [])])
        const options = { dispatcher: new Agent(), redirect: 'error', signal: downloadSignal } as const
        try {
          let response: Response
          try { response = await fetch(artifact, options) }
          catch (error) { throw new Error(`iCode artifact download failed: ${upgradeErrorMessage(error, artifact.host)}`, { cause: error }) }
          if (!response.ok || !response.body) throw new Error(`iCode artifact download failed (${response.status}); host=${artifact.host}`)
          let file
          try { file = await open(destination, 'wx', 0o600) } catch (error) { await response.body.cancel(); throw error }
          try { await pipeline(response.body, file.createWriteStream(), { signal: downloadSignal }) }
          catch (error) { await file.close(); await rm(destination, { force: true }); throw new Error(`iCode artifact download failed: ${upgradeErrorMessage(error, artifact.host)}`, { cause: error }) }
          finally { await file.close() }
          return { size: (await stat(destination)).size }
        } finally {
          await options.dispatcher.destroy()
        }
      },
    },
    dataDir: config.dataDir,
    terminalDataDir: join(dirname(dirname(config.dataDir)), 'agent-management', 'data'),
    binaryPath: isolatedRoot ? join(isolatedRoot, 'bin', process.platform === 'win32' ? 'icode.exe' : 'icode') : officialChrysBinaryPath(),
    nativeEnvironment: !isolatedRoot,
    ...(isolatedRoot ? { runtimeRoot: isolatedRoot } : {}),
    verifyStartup: true,
    ...(isolatedRoot ? { uvToolRoot: uvRoot } : {}),
    selectInstalledEntry: async entry => { await addKnownEntry(config.dataDir, entry) },
    retireConnections,
    trace: ctx.observe as unknown as ConstructorParameters<typeof ChrysRuntime>[0]['trace'],
  })
  type MaintenanceState = NonNullable<Awaited<ReturnType<typeof runtime.status>>['maintenance']>
  const knownEntriesFile = join(config.dataDir, 'known-entries.json')
  const readKnownEntries = async (): Promise<string[]> => {
    let raw: string
    try { raw = await readFile(knownEntriesFile, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const entries = (parsed as { entries?: unknown }).entries
    if (!Array.isArray(entries)) return []
    return [...new Set(entries.filter((value): value is string => typeof value === 'string' && value.length > 0 && isAbsolute(value)).map(value => resolve(value)))]
  }
  const writeKnownEntries = async (entries: string[]): Promise<void> => {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
    const unique = [...new Set(entries.map(value => resolve(value)))].sort()
    const staged = `${knownEntriesFile}.part-${randomUUID()}`
    try {
      const handle = await open(staged, 'wx', 0o600)
      try { await handle.writeFile(JSON.stringify({ schemaVersion: 1, entries: unique })); await handle.sync() }
      finally { await handle.close() }
      await rename(staged, knownEntriesFile)
    } finally { await rm(staged, { force: true }) }
  }
  const addKnownEntry = async (_dataDir: string, entry: string): Promise<void> => {
    const resolved = resolve(entry)
    const current = await readKnownEntries()
    if (current.includes(resolved)) return
    await writeKnownEntries([...current, resolved])
  }
  const removeKnownEntry = async (_dataDir: string, entry: string): Promise<void> => {
    const resolved = resolve(entry)
    const current = await readKnownEntries()
    if (!current.includes(resolved)) return
    await writeKnownEntries(current.filter(item => item !== resolved))
  }
  let maintenance: MaintenanceState = { state: 'idle' }
  const maintenanceByTarget = new Map<string, MaintenanceState>()
  const updateTarget = (installation?: ChrysInstallation) => JSON.stringify([installation?.entry, installation?.target, installation?.version, installation?.method])
  const explicitBinary = process.env.ICODE_CHRYS_BINARY?.trim()
  const discoveryOptions: { legacyRoot?: string; entries?: string[]; extraEntries?: string[] } = {
    legacyRoot,
    ...(explicitBinary ? { entries: [resolve(explicitBinary)] }
      : isolatedRoot ? { entries: isolatedDiscoveryEntries(isolatedRoot, process.platform) }
        : {}),
  }
  const readUvInventory = async (fresh: boolean) => {
    const absent = Boolean(uvRoot) && await stat(uvRoot!).then(() => false, error => { if (absentPath(error)) return true; throw error })
    return absent ? undefined : uvToolInventory({ run: runChrysCommand, toolRoot: uvRoot, fresh })
  }
  const inspectInstallation = async (entry: string, managedEntry = runtime.isManageable() && resolve(entry) === resolve(runtime.entry()), fresh = false, inventoryRead?: () => ReturnType<typeof readUvInventory>): Promise<ChrysInstallation> => {
    const selected = await readSelectedChrys(config.dataDir)
    const required = selected.state === 'selected' && selected.entry === resolve(entry) && selected.runtimeContract === 'bound-v1'
    const bound = await inspectManagedRuntime(config.dataDir, entry, legacyRoot, required,
      legacyRoot ? Object.fromEntries(Object.entries(chrysEnvironment(legacyRoot)).filter((v): v is [string, string] => v[1] !== undefined)) : {}, runChrysCommand)
    if (bound) return { entry: bound.entry, target: bound.target, version: bound.version, owner: String(process.getuid?.() ?? 'current-user'), method: 'managed-runtime',
      runtimeBindingDigest: bound.bindingDigest, environment: bound.environment, paths: installationPaths(bound.configRoot, bound.sessionRoot, bound.interpreter, bound.prefix) }
    const inventory = await (inventoryRead?.() ?? readUvInventory(fresh))
    const uvEntries = inventory?.ok ? inventory.entries : new Map<string, UvToolEntry>()
    const uvError = inventory?.ok === false ? inventory.error : undefined
    const official = officialChrysBinaryPath()
    entry = await resolveKnownEntry(resolve(entry), [...uvEntries.keys(), official])
    const uv = uvEntries.get(entry)
    const entryLegacyRoot = legacyRoot && resolve(entry).startsWith(resolve(legacyRoot) + sep) ? legacyRoot : undefined
    const recordedRoot = await runtime.recordedInstallationRoot(entry)
    const ownedRoot = entryLegacyRoot ?? recordedRoot
    const probeRoot = ownedRoot ?? isolatedRoot
    const isolation: ChrysIsolationMode = !ownedRoot && Boolean(isolatedRoot) ? 'home' : 'full'
    if (uv) {
      if (!uv.environment) throw new Error('uv iCode 安装信息未提供 Python 环境')
      const inspected = await inspectChrys(entry, entryLegacyRoot, managedEntry, probeRoot, uv.environment, isolation, { fresh, version: uv.version })
      if (!inspected.error && uv.version && uv.version !== inspected.version)
        return { ...inspected, error: 'uv 安装版本与原生自报不一致' }
      return inspected
    }
    const inspected = await inspectChrys(entry, entryLegacyRoot, managedEntry, probeRoot, undefined, isolation, { fresh })
    return uvError ? { ...inspected, uvError } : inspected
  }
  let adoptedEntry: string | undefined
  const adopt = async (selected: ChrysInstallation) => {
    adoptedEntry = selected.entry
    const legacyMethod = selected.method === 'teams-legacy' || selected.method === 'managed-runtime'
    const recordedRoot = legacyMethod ? undefined : await runtime.recordedInstallationRoot(selected.entry)
    const isolation: ChrysIsolationMode = !legacyMethod && !recordedRoot && Boolean(isolatedRoot) ? 'home' : 'full'
    runtime.adoptInstallation(selected.entry, selected.method,
      legacyMethod ? legacyRoot : undefined,
      selected.paths.config.path && selected.paths.sessionRoot.path ? { config: selected.paths.config.path, sessionRoot: selected.paths.sessionRoot.path } : undefined, selected.version,
      selected.method === 'managed-runtime' ? async () => {
        const current = await inspectInstallation(selected.entry)
        if (current.runtimeBindingDigest !== selected.runtimeBindingDigest) throw new Error('Managed runtime binding changed')
        return current.version!
      } : undefined, selected.method === 'managed-runtime' ? selected.environment : undefined, selected.paths.pyappRuntime.path,
      recordedRoot, isolation)
    runtime.setSessionInstallation(selected)
  }
  const explicitOverride = Boolean(explicitBinary)
  const discoveryRequest = async (fresh = false, uvFresh = fresh) => {
    const entry = runtime.entry()
    const managedEntry = runtime.isManageable() ? entry : undefined
    const known = await readKnownEntries()
    let inventoryRead: ReturnType<typeof readUvInventory> | undefined
    const inventory = () => inventoryRead ??= readUvInventory(uvFresh)
    const inspect = (candidate: string, managed: boolean) => inspectInstallation(candidate, managed, fresh, inventory)
    if (explicitOverride) return { ...discoveryOptions, inspect }
    return discoveryOptions.entries
      ? { ...discoveryOptions, entries: [...new Set([...discoveryOptions.entries, entry, ...known])], ...(managedEntry ? { managedEntry } : {}), inspect }
      : { ...discoveryOptions, extraEntries: [...new Set([...(discoveryOptions.extraEntries ?? []), entry, ...known])], ...(managedEntry ? { managedEntry } : {}), inspect }
  }
  const resolveTargetInstallation = async (
    installations: readonly ChrysInstallation[],
    requestedEntry?: string | null,
    fallbackSelected?: ChrysInstallation,
  ): Promise<ChrysInstallation | undefined> => {
    if (typeof requestedEntry === 'string' && requestedEntry.trim()) {
      const resolved = resolve(requestedEntry)
      const exact = installations.find(item => item.entry === resolved)
      if (exact) return exact
      for (const item of installations) {
        if (await sameInstallationEntry(resolved, item.entry)) return item
      }
      return undefined
    }
    if (fallbackSelected) return fallbackSelected
    return installations.length === 1 ? installations[0] : undefined
  }
  const adoptOperation = async (op: ChrysUpgradeOperation, expectedEntry?: string | null) => {
    const discovery = await discoverChrys(await discoveryRequest(true))
    if (discovery.state === 'failed') return false
    const owner = resolveOperationOwner(op, discovery.installations)
    if (!owner || expectedEntry !== undefined && (!expectedEntry || !await sameInstallationEntry(owner, expectedEntry))) return false
    const target = await resolveTargetInstallation(discovery.installations, owner)
    if (target) await adopt(target)
    else if (await optionalLauncherIdentity(owner) === null) await runtime.forgetInstallation(owner)
    else return false
    return sameInstallationEntry(owner, runtime.entry())
  }
  if (config.lifecycle !== 'installation-validation') await runtime.initialize(adoptOperation)
  const maintenanceFlight = createSingleFlight(async (options: { requireSelected?: boolean; entry?: string } = {}) => {
    const requested = options.entry?.trim() ? resolve(options.entry) : undefined
    if (options.requireSelected && !requested && (await readSelectedChrys(config.dataDir)).state !== 'selected' && !adoptedEntry && !(await readKnownEntries()).length) {
      return true
    }
    await performMaintenance(requested)
    return false
  })
  const checkMaintenance = (requireSelected = false, entry?: string) => maintenanceFlight.run({ requireSelected, ...(entry ? { entry } : {}) })
  const discoverSelection = async (record?: SelectedChrysRecord, fresh = false, uvFresh = fresh) => {
    const recorded = record ?? await readSelectedChrys(config.dataDir)
    const preferredEntry = recorded.state === 'selected' ? resolve(recorded.entry) : undefined
    const discovery = await discoverChrys({ ...(await discoveryRequest(fresh, uvFresh)), preferredEntry })
    const selected = recorded.state === 'selected' ? discovery.installations.find(item => item.entry === discovery.selected)
      : recorded.state === 'absent' && discovery.state === 'single' ? discovery.installations[0] : undefined
    let selectionError = recorded.state === 'corrupt' ? recorded.problem : undefined
    const missingSelected = recorded.state === 'selected' && !selected && discovery.state !== 'failed'
    if (selected?.error) selectionError = `Selected iCode could not be inspected: ${selected.error}`
    return {
      selected,
      discovery: {
        ...discovery,
        installations: discovery.installations.map(item => ({ ...item, availability: chrysAvailability(item) })),
        ...(selectionError ? { state: 'failed' as const, error: selectionError } : {}),
        ...(missingSelected ? { missingSelected: true as const } : {}),
        ...(selected ? { selected: selected.entry } : recorded.state === 'selected' ? { selected: recorded.entry } : {}),
      },
    }
  }
  const discoveryStatus = async (record?: SelectedChrysRecord, fresh = false, uvFresh = fresh, maintenanceEntry?: string) => {
    const { selected, discovery } = await discoverSelection(record, fresh, uvFresh)
    const busy = runtime.busy
    if (!busy) {
      if (discovery.missingSelected) { adoptedEntry = undefined; await runtime.forgetInstallation() }
      if (selected) await adopt(selected)
    }
    const status = await runtime.status(discovery.state !== 'failed', selected?.version, busy ? selected ?? null : undefined)
    const operationOwner = resolveOperationOwner(status.operation, discovery.installations)
    const maintenanceByEntry: Record<string, MaintenanceState> = {}
    for (const item of discovery.installations) {
      const cached = maintenanceByTarget.get(updateTarget(item))
      if (cached) maintenanceByEntry[item.entry] = cached
    }
    const maintenanceOwner = (maintenanceEntry ? discovery.installations.find(item => item.entry === resolve(maintenanceEntry)) : undefined) ?? selected
    const activeMaintenance = maintenanceOwner ? maintenanceByTarget.get(updateTarget(maintenanceOwner)) ?? { state: 'idle' as const } : { state: 'idle' as const }
    return { ...status,
      ...(operationOwner ? { operationOwner } : {}),
      ...(selected ? {} : { installed: false, versionKnown: false, version: undefined }),
      maintenance: activeMaintenance,
      ...(Object.keys(maintenanceByEntry).length ? { maintenanceByEntry } : {}),
      discovery,
    }
  }
  const locateEngine = async (requestedEntry?: string): Promise<ChrysEngineLocation> => {
    if (typeof requestedEntry === 'string' && requestedEntry.trim()) {
      const current = await discoveryStatus()
      const target = await resolveTargetInstallation(current.discovery.installations, requestedEntry)
      if (!target) {
        return { state: 'failed', reason: current.discovery.error ?? `Requested iCode is unavailable: ${resolve(requestedEntry)}` }
      }
      if (target.error) return { state: 'failed', reason: `Selected iCode could not be inspected: ${target.error}` }
      const configRoot = target.paths.config.path
      const sessionRoot = target.paths.sessionRoot.path
      const python = target.paths.python.path
      return {
        state: 'ready',
        entry: target.entry,
        ...(target.version ? { version: target.version } : {}),
        ...(Object.keys(target.environment).length ? { environment: target.environment } : {}),
        ...(configRoot ? { config: configRoot } : {}),
        ...(sessionRoot ? { sessionRoot } : {}),
        ...(python ? { python } : {}),
      }
    }
    const record = await readSelectedChrys(config.dataDir)
    const current = await discoveryStatus(record)
    if (record.state === 'corrupt') return { state: 'failed', reason: record.problem }
    const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
    if (selected?.error) return { state: 'failed', reason: `Selected iCode could not be inspected: ${selected.error}` }
    if (current.discovery.selected !== undefined && !selected) {
      return { state: 'failed', reason: current.discovery.error ?? `Previously selected iCode is unavailable: ${current.discovery.selected}` }
    }
    if (!current.installed || !selected) {
      const reason = current.discovery.state === 'failed' ? current.discovery.error ?? 'iCode discovery failed'
        : current.discovery.state === 'multiple' ? 'Several iCode installations are available, but none is selected'
          : 'No iCode installation is available on this device'
      return { state: 'none', reason }
    }
    const configRoot = selected.paths.config.path
    const sessionRoot = selected.paths.sessionRoot.path
    const python = selected.paths.python.path
    return {
      state: 'ready',
      entry: selected.entry,
      ...(selected.version ?? current.version ? { version: selected.version ?? current.version } : {}),
      ...(Object.keys(selected.environment).length ? { environment: selected.environment } : {}),
      ...(configRoot ? { config: configRoot } : {}),
      ...(sessionRoot ? { sessionRoot } : {}),
      ...(python ? { python } : {}),
    }
  }
  const performMaintenance = async (requestedEntry?: string) => {
    const checking: MaintenanceState = { state: 'checking', checkedAt: new Date().toISOString() }
    maintenance = checking
    let targetKey: string | undefined
    try {
      const current = await discoveryStatus()
      const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
      const target = await resolveTargetInstallation(current.discovery.installations, requestedEntry, selected)
      targetKey = target ? updateTarget(target) : undefined
      if (!target || !target.version || target.error || current.discovery.state === 'failed' || target.method === 'external' || target.method === 'managed-runtime' || upgradeBlocked(current.operation)) {
        const idle: MaintenanceState = { state: 'idle', checkedAt: new Date().toISOString() }
        maintenance = idle
        if (targetKey) maintenanceByTarget.set(targetKey, idle)
        return
      }
      if (targetKey) maintenanceByTarget.set(targetKey, checking)
      const fetchCatalog = async () => {
        const value = await accountServiceCall<ChrysCatalogRequest>(config.dependencies!.call, 'chrys-release-catalog-server')({ action: 'catalog' })
        return checkedChrysCatalog(value)
      }
      const { releases } = await fetchCatalog()
      const checked: MaintenanceState = { state: 'idle', checkedAt: new Date().toISOString(), availableVersion: availableChrysUpdate(releases, current.platform, target.version) }
      maintenance = checked
      if (targetKey) maintenanceByTarget.set(targetKey, checked)
    } catch (error) {
      const failed: MaintenanceState = { state: 'failed', checkedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }
      maintenance = failed
      if (targetKey) maintenanceByTarget.set(targetKey, failed)
    }
  }
  if (config.lifecycle === 'installation-validation') ctx.observe.event('chrys.runtime.installation_validation', { componentId: 'agent-adapter-icode', externalManagement: false })
  ctx.effect(() => async () => {
    await runtime.stop()
  })
  let requestTail = Promise.resolve()
  const enqueue = async <T>(run: (queueMs: number) => Promise<T>) => {
    const queuedAt = Date.now()
    const previous = requestTail
    let release!: () => void
    requestTail = new Promise<void>(resolve => { release = resolve })
    await previous
    try { return await run(Date.now() - queuedAt) }
    finally { release() }
  }
  type ReadMode = 'adapter.probe' | 'status'
  const enqueueRead = <T>(action: ReadMode, run: () => Promise<T>) => enqueue(queueMs => ctx.observe.run('chrys.runtime.call', {
    action, queueMs,
    componentId: 'agent-adapter-icode', version, 'business.scope': 'agent-management', 'release.id': `agent-adapter-icode@${version}`, 'component.role': 'client',
  }, run))
  const loadInstances = () => enqueueRead('adapter.probe', async () => ({ status: { discovery: (await discoverSelection()).discovery } }))
  const loadStatus = (mode: ReadMode) => enqueueRead(mode, async () => ({ status: await discoveryStatus(undefined, false, mode === 'status') }))
  let reading: { mode: 'instances'; flight: ReturnType<typeof loadInstances> } | { mode: ReadMode; flight: ReturnType<typeof loadStatus> } | undefined
  const readStatus = async (mode: ReadMode) => {
    if (reading?.mode === mode) return reading.flight
    const flight = loadStatus(mode)
    reading = { mode, flight }
    try { return await flight }
    finally { if (reading?.flight === flight) reading = undefined }
  }
  return {
    async skillDiscovery() {
      const selected = await readSelectedChrys(config.dataDir)
      if (selected.state === 'corrupt') throw new Error(selected.problem)
      const options = await discoveryRequest()
      const candidates = await discoverChrysCandidates({ ...options, preferredEntry: selected.state === 'selected' ? resolve(selected.entry) : undefined })
      return { detected: candidates.length > 0 }
    },
    version,
    inspectInstallation,
    health() { return true },
    stop() { return runtime.stop() },
    async probeStatus(instancesOnly = false) {
      if (config.lifecycle === 'installation-validation') throw new Error('iCode management is unavailable during installation validation')
      if (!instancesOnly) return readStatus('adapter.probe')
      if (reading?.mode === 'instances') return reading.flight
      const flight = loadInstances()
      reading = { mode: 'instances', flight }
      try { return await flight }
      finally { if (reading?.flight === flight) reading = undefined }
    },
    async call(input: ChrysRuntimeRequest | { action: 'adapter.launch'; id?: unknown } | { command?: unknown }, callPlugin?: CallClientPlugin) {
      if (config.lifecycle === 'installation-validation') throw new Error('iCode management is unavailable during installation validation')
      if (input && typeof input === 'object' && 'action' in input && input.action === 'chrys.maintenance') {
        return ctx.observe.run('chrys.runtime.call', {
          componentId: 'agent-adapter-icode', version, 'business.scope': 'agent-management', 'release.id': `agent-adapter-icode@${version}`, 'component.role': 'client',
        }, async () => {
          if (!config.dependencies) return { skipped: true, maintenance }
          const skipped = await checkMaintenance(true)
          return skipped ? { skipped: true, maintenance } : { maintenance }
        })
      }
      if (input && typeof input === 'object' && 'action' in input && input.action === 'status' && !input.fresh && !('command' in input)) return readStatus('status')
      reading = undefined
      return enqueue(queueMs => ctx.observe.run('chrys.runtime.call', {
        queueMs,
        componentId: 'agent-adapter-icode', version, 'business.scope': 'agent-management', 'release.id': `agent-adapter-icode@${version}`, 'component.role': 'client',
      }, async operation => {
        if (!input || typeof input !== 'object') throw new Error('invalid iCode runtime request')
        if ('command' in input && input.command === 'chrys-runtime.refresh') return { status: await discoveryStatus(undefined, true) }
        if (!('action' in input) || typeof input.action !== 'string') throw new Error('invalid iCode runtime request')
        if (input.action === 'confirm-operation') return runtime.confirmOperation(input)
        if (input.action === 'operation-diagnostics') return runtime.diagnostics(input.operationId, input.offset)
        if (input.action === 'operation-current') return runtime.taskSnapshot
        if (input.action === 'operation-lookup') return { operation: await runtime.lookupRequest(input.requestId), retired: await runtime.requestRetired(input.requestId) }
        if (input.action === 'operation-retire-request') return runtime.retireRequest(input.requestId)
        if (input.action === 'operation-abandon' || input.action === 'operation-reconcile') {
          const { operation: op, actions } = runtime.taskSnapshot
          if (!op || op.id !== input.operationId) throw new Error('升级任务已变化，请刷新后再试。')
          if (actions.reconcile && !await adoptOperation(op, input.expectedEntry)) throw new Error('无法确认原任务的安装位置，请刷新后重新检查。')
          if (input.action === 'operation-abandon') {
            const snapshot = await runtime.abandonOperation(input.operationId)
            if (!snapshot.actions.reconcile) return snapshot
          }
          return runtime.controlOperation({ action: 'operation-reconcile', operationId: input.operationId, requestId: input.requestId ?? randomUUID() })
        }
        if (input.action === 'operation-process-plan') return { plan: await runtime.processPlan(input.operationId, input.scope) }
        if (input.action === 'operation-terminate' || input.action === 'operation-cancel') return runtime.controlOperation(input)
        if (input.action === 'upgrade' && input.requestId) {
          try {
            const existing = await runtime.acceptedRequest(input.version, input)
            if (existing) return { operation: existing }
          } catch (error) {
            if (error instanceof UpgradeStartRejected) return { rejected: { requestId: input.requestId, error: error.message } }
            throw error
          }
        }
        if ((input.action === 'catalog' || input.action === 'upgrade') && 'method' in input
          || input.action === 'upgrade' && 'installDirectory' in input) {
          throw new Error('iCode installation and upgrades only support offline packages; install method and directory selection are not supported')
        }
        if (input.action === 'upgrade' && input.recoveryOf) {
          try {
            const { operation: op, actions } = runtime.taskSnapshot
            if (op?.id !== input.recoveryOf || !actions.recover || !await adoptOperation(op, input.expectedEntry))
              throw new UpgradeStartRejected('恢复目标已变化或尚未确认，请重新核对原任务')
            if (!callPlugin) throw new Error('client plugin call contract is required')
            const releases = checkedChrysCatalog(await accountServiceCall<ChrysCatalogRequest>(callPlugin, 'chrys-release-catalog-server')({ action: 'catalog' }))
            await disposeReadonlyConfigAcps()
            return { operation: await runtime.start(input.version, releases, input) }
          } catch (error) {
            if (input.requestId && !(error instanceof OperationSaveError)) return { rejected: { requestId: input.requestId, error: error instanceof Error ? error.message : String(error) } }
            throw error
          }
        }
        if (input.action === 'bind-runtime') {
          const keys = ['action', 'operationId', 'expectedRevision', 'root', 'entry', 'interpreter', 'runtimeDirectory', 'configRoot', 'sessionRoot', 'version', 'launcherArtifact', 'runtimeArtifact', ...(input.expectedEntry === undefined ? [] : ['expectedEntry'])]
          if (Object.keys(input).some(key => !keys.includes(key)) || keys.some(key => !(key in input))) throw new Error('Invalid managed runtime owner request')
          const selected = await readSelectedChrys(config.dataDir)
          if (selected.state === 'corrupt') throw new Error(selected.problem)
          if (input.expectedEntry !== undefined && input.expectedEntry !== (selected.state === 'selected' ? selected.entry : null)) throw new Error('Selected iCode changed before runtime binding')
          const { action: _action, expectedEntry: _expectedEntry, ...binding } = input
          const result = await bindManagedRuntime(config.dataDir, legacyRoot, binding,
            legacyRoot ? Object.fromEntries(Object.entries(chrysEnvironment(legacyRoot)).filter((v): v is [string, string] => v[1] !== undefined)) : {}, runChrysCommand)
          await addKnownEntry(config.dataDir, input.entry)
          await saveSelectedChrys(config.dataDir, input.entry, 'bound-v1')
          return { binding: result, status: await discoveryStatus() }
        }
        if (input.action === 'adapter.launch') {
          const current = await discoveryStatus()
          if (current.discovery.state === 'failed') throw new Error('Select an available iCode before launch')
          const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
          const requestedId = 'id' in input && typeof input.id === 'string' ? input.id : undefined
          const target = await resolveTargetInstallation(current.discovery.installations, requestedId, selected)
          if (!target || target.error) throw new Error(requestedId ? 'Selected iCode instance changed; select and verify this installation before launch' : 'Select an available iCode before launch')
          await adopt(target)
          const descriptor = await runtime.launchDescriptor()
          const authEnv = await resolveTeamsAuthEnvironment(callPlugin)
          return { invocation: Object.keys(authEnv).length ? { ...descriptor, environment: { ...descriptor.environment, ...authEnv } } : descriptor }
        }
        if (input.action === 'status') return { status: await discoveryStatus(undefined, input.fresh === true, true) }
        if (input.action === 'chrys.engine.locate') return { engine: await locateEngine(typeof input.entry === 'string' ? input.entry : undefined) }
        if (input.action === 'inspect') {
          if (typeof input.entry !== 'string' || !input.entry.trim()) throw new Error('iCode entry path is required')
          const installation = await inspectInstallation(input.entry)
          if (installation.error) throw new Error(installation.error)
          return { installation }
        }
        let reviewed: Awaited<ReturnType<typeof discoveryStatus>> | undefined
        const explicitTargetEntry = ('entry' in input && typeof input.entry === 'string' && input.entry.trim())
          ? input.entry
          : ('expectedEntry' in input && typeof input.expectedEntry === 'string' && input.expectedEntry.trim())
            ? input.expectedEntry
            : undefined
        const targetScopedAction = ['check-update', 'upgrade', 'repair', 'uninstall', 'configure-environment', 'launch', 'launch-instructions', 'open-path'].includes(input.action)
        try {
          if ('expectedEntry' in input) {
            reviewed = await discoveryStatus()
            if (targetScopedAction) {
              if (typeof input.expectedEntry === 'string') {
                const matched = await resolveTargetInstallation(reviewed.discovery.installations, input.expectedEntry)
                if (!matched) throw new Error('iCode instance changed; refresh and verify the target before continuing')
              } else if (input.expectedEntry === null && input.action !== 'upgrade' && reviewed.discovery.selected) {
                throw new Error('iCode instance changed; refresh and verify the target before continuing')
              }
            } else if (input.action !== 'locate' && input.expectedEntry !== (reviewed.discovery.selected ?? null)) {
              throw new Error('iCode instance changed; refresh and verify the target before continuing')
            }
          }
          if (maintenanceFlight.isRunning() && ['select', 'locate', 'upgrade', 'repair', 'uninstall', 'configure-environment'].includes(input.action)) throw new Error('iCode background maintenance is active; retry after it finishes')
        } catch (error) {
          if (input.action === 'upgrade' && input.requestId) return { rejected: { requestId: input.requestId, error: error instanceof Error ? error.message : String(error) } }
          throw error
        }
        if (input.action === 'select' || input.action === 'locate') {
          if (typeof input.entry !== 'string' || !input.entry.trim()) throw new Error('iCode entry path is required')
          let candidate: ChrysInstallation | undefined
          if (input.action === 'locate') candidate = await inspectInstallation(input.entry)
          else {
            const declared = resolve(input.entry)
            candidate = reviewed?.discovery.installations.find(item => item.entry === declared)
            if (!candidate) {
              const inspected = await inspectInstallation(input.entry)
              const discovered = reviewed?.discovery.installations.find(item => item.target === inspected.target)
                ?? (await discoverChrys(await discoveryRequest())).installations.find(item => item.target === inspected.target)
              if (!discovered) throw new Error('selected iCode was not discovered; use locate for a custom path')
              candidate = discovered
            }
          }
          const current = await runtime.status(true, candidate.version)
          if (upgradeRunning(current.operation)) throw new Error('Resolve the original iCode operation before changing installation')
          if (candidate.error) throw new Error(candidate.error)
          await disposeReadonlyConfigAcps()
          await adopt(candidate)
          await addKnownEntry(config.dataDir, candidate.entry)
          if (input.action === 'select') {
            await saveSelectedChrys(config.dataDir, candidate.entry, candidate.method === 'managed-runtime' ? 'bound-v1' : undefined)
          } else {
            const previous = await readSelectedChrys(config.dataDir)
            if (previous.state === 'selected' && previous.entry !== candidate.entry) {
              const previousMissing = await stat(previous.entry).then(() => false, error => { if (absentPath(error)) return true; throw error })
              if (previousMissing) await clearSelectedChrys(config.dataDir)
            }
          }
          return { installation: candidate, status: await discoveryStatus() }
        }
        const catalog = async () => {
          if (!callPlugin) throw new Error('client plugin call contract is required')
          const value = await accountServiceCall<ChrysCatalogRequest>(callPlugin, 'chrys-release-catalog-server')({ action: 'catalog' })
          return checkedChrysCatalog(value)
        }
        if (input.action === 'catalog') {
          const value = await catalog()
          operation.event('validation.evaluated', { scenario: 'chrys.catalog', check: 'catalog-readable', verdict: 'pass' })
          operation.result({ outcome: 'catalog-read', releases: value.releases.length })
          return value
        }
        if (input.action === 'check-update') {
          if (await checkMaintenance(false, explicitTargetEntry)) await checkMaintenance(false, explicitTargetEntry)
          return { status: await discoveryStatus(undefined, false, false, explicitTargetEntry) }
        }
        if (input.action === 'upgrade') {
          const rejected = (error: unknown) => {
            if (!input.requestId) throw error
            return { rejected: { requestId: input.requestId, error: error instanceof Error ? error.message : String(error) } }
          }
          let releases: Awaited<ReturnType<typeof catalog>>
          try {
            const current = reviewed ?? await discoveryStatus()
            if (current.discovery.state === 'failed') throw new Error('Resolve iCode discovery before installing or updating')
            const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
            const target = explicitTargetEntry
              ? await resolveTargetInstallation(current.discovery.installations, explicitTargetEntry)
              : (input.expectedEntry === null ? undefined : await resolveTargetInstallation(current.discovery.installations, undefined, selected))
            if (explicitTargetEntry && !target) throw new Error('iCode instance changed; refresh and verify the target before continuing')
            if (!target && current.discovery.installations.length > 0 && !current.discovery.missingSelected) {
              throw new Error('Resolve iCode discovery before installing or updating')
            }
            if (target) {
              if (target.error || !target.version) throw new Error('iCode version is unknown; inspect or repair the installation')
              const comparison = target.version.localeCompare(input.version, undefined, { numeric: true })
              if (comparison > 0 || comparison === 0 && !runtime.canRetryRepair(input.retryOf, input.version))
                throw new Error('当前版本已达到或高于目标版本，无需重复升级。')
              await adopt(target)
            } else {
              await runtime.forgetInstallation()
            }
            releases = await catalog()
            await disposeReadonlyConfigAcps()
          } catch (error) { return rejected(error) }
          try { return { operation: await runtime.start(input.version, releases, input) } }
          catch (error) { if (error instanceof UpgradeStartRejected) return rejected(error); throw error }
        }
        if (input.action === 'repair') {
          const current = reviewed ?? await discoveryStatus()
          const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
          const target = await resolveTargetInstallation(current.discovery.installations, explicitTargetEntry, selected)
          if (current.discovery.state === 'failed' || !target || target.error || target.method === 'external' || target.method === 'managed-runtime') throw new Error('Select a Teams-managed iCode installation before repair')
          await adopt(target)
          const value = await catalog()
          const latest = value.releases[0]
          if (!latest) throw new Error('No stable iCode release is available for repair')
          await disposeReadonlyConfigAcps()
          return { operation: await runtime.start(latest.version, value, { repair: true }) }
        }
        if (input.action === 'uninstall') {
          if (typeof input.purgeData !== 'boolean') throw new Error('data deletion choice is required')
          const current = reviewed ?? await discoveryStatus()
          const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
          const target = await resolveTargetInstallation(current.discovery.installations, explicitTargetEntry, selected)
          if (current.discovery.state === 'failed' || !target) throw new Error('Select an available iCode before uninstall')
          await adopt(target)
          await disposeReadonlyConfigAcps()
          const result = await runtime.uninstall(input.purgeData)
          invalidateUvToolEntries()
          await removeKnownEntry(config.dataDir, target.entry)
          const recorded = await readSelectedChrys(config.dataDir)
          if (recorded.state === 'selected' && await sameInstallationEntry(recorded.entry, target.entry)) {
            await clearSelectedChrys(config.dataDir)
          }
          operation.result({ outcome: 'uninstalled', dataRemoved: result.dataRemoved })
          return result
        }
        if (input.action === 'choose-directory') {
          if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.trim())) throw new Error('invalid working directory')
          const result = await runtime.chooseDirectory(input.cwd)
          operation.result({ outcome: result.cancelled ? 'directory-selection-cancelled' : 'directory-selected' })
          return result
        }
        if (input.action === 'set-terminal') {
          if (typeof input.terminal !== 'string') throw new Error('invalid terminal choice')
          await runtime.setTerminal(input.terminal)
          operation.result({ outcome: 'terminal-selected' })
          return { status: await discoveryStatus() }
        }
        if (input.action === 'configure-environment') {
          const current = reviewed ?? await discoveryStatus()
          const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
          const target = await resolveTargetInstallation(current.discovery.installations, explicitTargetEntry, selected)
          if (current.discovery.state === 'failed' || !target || target.error || !target.version) throw new Error('Select and verify iCode before configuring the command environment')
          await adopt(target)
          const environment = await runtime.configureEnvironment()
          operation.event('chrys.command_environment.configured', { state: environment.state })
          operation.result({ outcome: 'command-environment-configured' })
          return { status: await discoveryStatus() }
        }
        if (input.action === 'launch' || input.action === 'launch-instructions') {
          const current = reviewed ?? await discoveryStatus()
          const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
          const target = await resolveTargetInstallation(current.discovery.installations, explicitTargetEntry, selected)
          if (current.discovery.state === 'failed' || !target || target.error) throw new Error('Select an available iCode before launch')
          if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.trim())) throw new Error('invalid iCode working directory')
          await adopt(target)
          if (input.action === 'launch-instructions') {
            const instructions = await runtime.launchInstructions(input.cwd)
            operation.event('chrys.launch_instructions.read', { mode: instructions.mode })
            operation.result({ outcome: 'instructions-read' })
            return { instructions }
          }
          await runtime.launch(input.cwd)
          operation.result({ outcome: 'terminal-requested' })
          return { terminalRequested: true }
        }
        if (input.action === 'open-path') {
          const current = reviewed ?? await discoveryStatus()
          const selected = current.discovery.installations.find(item => item.entry === current.discovery.selected)
          const target = await resolveTargetInstallation(current.discovery.installations, explicitTargetEntry, selected)
          if (!target || typeof input.name !== 'string' || !Object.hasOwn(target.paths, input.name)) throw new Error('unknown iCode path')
          const value = target.paths[input.name].path
          if (!value) throw new Error('iCode path is not confirmed')
          const inspected = await stat(value)
          const directory = inspected.isDirectory() ? value : dirname(value)
          const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open'
          await new Promise<void>((resolveOpen, reject) => {
            const child = spawn(command, [directory], { detached: true, stdio: 'ignore', windowsHide: false })
            child.once('error', reject)
            child.once('spawn', () => { child.unref(); resolveOpen() })
          })
          return { opened: directory }
        }
        if (input.action === 'operation') return { operation: runtime.getOperation(input.operationId) }
        throw new Error('invalid iCode runtime action')
      }))
    },
  }
}
