// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { upgradeErrorMessage } from './upgrade-error.js'
import { scanUpgradeSessions, type SessionLockCache } from './upgrade-sessions.js'
import type { ChrysInstallation } from './installation-types.js'
import { launcherName, sameHostPath, operationEntries, operationOwnsEntry, resolveRecovery, sameInstallationEntry } from './installation-path.js'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
import { needsInstallationCheck, checkedChrysCatalog, isVersion, type ChrysCatalog, type ChrysCatalogRequest, type ChrysCommandEnvironment, type ChrysLaunchContext, type ChrysLaunchInstructions, type ChrysPlatform, type ChrysProcessBlocker, type ChrysRuntimeRequest, type ChrysRuntimeStatus, type ChrysUpgradeOperation, type UpgradeStep, type UpgradeResult } from '../shared/chrys.js'
import { chooseLocalDirectory, localTerminalContext, selectLocalTerminal, startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { chrysCommandEnvironment, removeManagedWindowsChrysCommand, shellQuote } from './command-environment.js'
import { acquireChrysLock } from './operation-lock.js'
import { defaultActiveProcesses } from './process-detection.js'
import { checkedRequestId, UpgradeControls } from './operation-control.js'
import { assertIcodeIdle, assertIcodeMayStart, maintainIcode, requireIcodeReview } from './process-ownership.js'
import { chrysBinaryPath, chrysEnvironment, chrysPlatform, hostPyappDataRoot, isTrustedPosixIcodeLauncherOwner, officialChrysBinaryPath, probeChrysVersion, probeDetail, removeWithTransientLockRetry, runChrysCommand, runChrysCommandRaw, sha256File, type ChrysIsolationMode, type TraceOperation, type TraceRunner } from './runtime-command.js'
import { cleanupDerivedRuntimePaths, clearInstallTargetOnUninstall, maxOperationControls, OperationSaveError, readInstallTarget, recordedInstallationRootFor, recordedInstallTarget, interruptedOperation, markResultSaveFailure, restoreOperationHistory, saveInstallTarget, saveOperationHistory, readLegacyCheckpoint, verifyUserData, readRecoveryCheckpoint } from './runtime-storage.js'
import { captureInstallationProof, installationCheck, InstallationCheckError, installationIssue, optionalLauncherIdentity, verifyInstallationProof } from './installation-verification.js'
import { operationDiagnostics } from './operation-diagnostics.js'
import { checkIcodeStartup, executeChrysUpgrade, type InstallMethod } from './runtime-upgrade.js'
import { invalidateUvToolEntries, uvToolEntries, uvToolUninstall, type UvToolOptions } from './uv-legacy-tool.js'

export {
  chrysBinaryPath,
  chrysEnvironment,
  chrysPlatform,
  hostPyappDataRoot,
  isTrustedPosixIcodeLauncherOwner,
  materializeChrysRoot,
  officialChrysBinaryPath,
  probeChrysVersion,
  removeWithTransientLockRetry,
  renameWithTransientLockRetry,
  runChrysCommand,
  safeArchiveMember,
  searchPath,
  type ChrysEnvironmentOptions,
  type ChrysIsolationMode,
} from './runtime-command.js'
export {
  chrysPyPackageName,
  invalidateUvToolEntries,
  restoreUvToolInstallation,
  runUvTool,
  uvBinaryPath,
  uvToolEntries,
  uvToolEnvironment,
  uvToolInventory,
  uvToolUninstall,
  type UvInventory,
  type UvRunner,
  type UvToolCommandOptions,
  type UvToolEntry,
  type UvToolOptions,
} from './uv-legacy-tool.js'
export {
  defaultActiveProcesses,
  defaultProcessBlockers,
  executingPaths,
  findActiveChrysProcesses,
  hasActiveChrysProcess,
} from './process-detection.js'
export {
  extractInstaller,
  initializeChrysEngine,
  installRuntimeAndSwap,
  publishChrysLauncher,
  replaceChrysLauncher,
  stageChrysLauncher,
} from './offline-installer.js'

interface ChrysGateway {
  call?(featureId: string, input: ChrysCatalogRequest, operationId: string): Promise<unknown>
  download(featureId: string, url: string, destination: string, signal?: AbortSignal, archiveOrigin?: string): Promise<{ size: number }>
}

export interface ChrysRuntimeOptions {
  gateway: ChrysGateway
  dataDir: string
  terminalDataDir?: string
  binaryPath?: string
  runtimeRoot?: string
  nativeEnvironment?: boolean
  platform?: NodeJS.Platform
  arch?: string
  activeProcesses?: () => Promise<boolean>
  processBlockers?: (scope?: 'installation' | 'user') => Promise<ChrysProcessBlocker[]>
  idlePollMs?: number
  idleTimeoutMs?: number
  installTimeoutMs?: number
  verifyTimeoutMs?: number
  verifyStartup?: boolean
  trace?: TraceRunner
  uvBinary?: string
  uvToolRoot?: string
  selectInstalledEntry?: (entry: string, version: string) => Promise<void>
  retireConnections?: (entries: string[]) => Promise<void>
}

const commandEnvironmentTtlMs = 60_000
type UpgradeIntent = { repair?: boolean; requestId?: string; retryOf?: string; recoveryOf?: string; acknowledged?: boolean; expectedEntry?: string | null }

export class UpgradeStartRejected extends Error {}

class UpgradeExecutionFailure extends Error {
  constructor(operation: ChrysUpgradeOperation) { super(`iCode upgrade ${operation.result ?? operation.state} (${operation.issue?.code ?? 'execution-failed'})`) }
}

export class ChrysRuntime {
  private readonly platform: ChrysPlatform
  private binary: string
  private runtimeRoot?: string
  private isolationMode: ChrysIsolationMode = 'full'
  private manageable = true
  private versionError?: string
  private operation?: ChrysUpgradeOperation
  private running?: Promise<void>
  private stopping = false
  private readonly preparationAbort = new AbortController()
  private operationAbort?: AbortController
  private cancellationRequested = false
  private installationStarted = false
  private completion: { result?: UpgradeResult; released: boolean } = { released: false }
  private releaseReview?: () => void
  private writes = Promise.resolve()
  private readonly controls = new UpgradeControls({
    current: () => this.operation,
    active: () => Boolean(this.running || this.starting || this.removing || this.configuring),
    canCancel: () => Boolean(this.running && !this.stopping && !this.installationStarted && !this.cancellationRequested && !this.completion.result && this.operation?.state === 'preparing'),
    reserveCancellation: () => { this.cancellationRequested = true; return () => { this.cancellationRequested = false } },
    abort: reason => { this.operationAbort?.abort(reason ?? new Error('用户取消升级')); this.syncReviewGate() },
    patch: (op, changes) => this.save(op, () => ({ ...op, ...changes })),
    scan: () => this.scanProcesses(true),
    reconcile: op => this.reconcileOperation(op),
  })
  private ready?: Promise<void>
  private starting?: Promise<void>
  private removing?: Promise<{ removed: boolean; dataRemoved: boolean; skipped?: string[] }>
  private configuring?: Promise<ChrysCommandEnvironment>
  private installMethod: InstallMethod = 'none'
  private runtimePrefix?: string
  private sessionInstallation?: ChrysInstallation
  private dataPaths?: { config: string; sessionRoot: string }
  private adoptedVersion?: string
  private boundProbe?: () => Promise<string>
  private boundEnvironment?: Record<string, string>
  private commandEnvironmentCache?: { at: number; value: ChrysCommandEnvironment }
  private readonly observation = { inFlight: 0, pending: 0, failed: 0, dropped: 0 }
  private readonly history = new Map<string, ChrysUpgradeOperation>()
  private get historyFile() { return join(this.options.dataDir, 'operations', 'upgrade.json') }

  constructor(private readonly options: ChrysRuntimeOptions) {
    if (!options.dataDir || !options.dataDir.trim()) throw new Error('iCode data directory is required')
    this.platform = chrysPlatform(options.platform, options.arch)
    this.binary = resolve(options.binaryPath ?? chrysBinaryPath(options.platform))
    this.runtimeRoot = this.isolatedRoot()
  }

  initialize(prepareInspection?: (op: ChrysUpgradeOperation) => Promise<boolean>): Promise<void> {
    if (this.ready) return this.ready
    const restored = this.restore()
    if (this.options.trace) {
      try {
        void this.options.trace.run('chrys.runtime.initialize', { componentId: 'agent-adapter-icode' }, async operation => {
          await restored
          operation.event('chrys.history.restored', { componentId: 'agent-adapter-icode', operations: this.history.size })
          operation.result({ operations: this.history.size })
        }).catch(() => { this.observation.failed++ })
      } catch { this.observation.failed++ }
    }
    this.ready = restored.then(async () => {
      const op = this.operation
      if (this.stopping || !op || op.abandonedAt || !this.controls.actions.reconcile) return
      if (op.proof && !await sameInstallationEntry(op.proof.entry, this.binary) && !await prepareInspection?.(op)) return
      await this.controls.inspectOnStartup()
    })
    return this.ready
  }

  private async restore() {
    const created = await mkdir(dirname(this.historyFile), { recursive: true, mode: 0o700 })
    let saved: { entry?: unknown; root?: unknown } | undefined
    try { saved = await readInstallTarget(this.options.dataDir) }
    catch (error) { throw error instanceof SyntaxError ? pluginStateError(`iCode installation target is damaged: ${error.message}`) : error }
    if (saved !== undefined) {
      if (typeof saved.entry !== 'string' || !isAbsolute(saved.entry) || !((this.options.platform ?? process.platform) === 'win32' ? ['icode.exe', 'chrys.exe'] : ['icode', 'chrys']).includes(launcherName(saved.entry, this.options.platform ?? process.platform))) throw pluginStateError('invalid saved iCode installation target')
      this.binary = saved.entry
      if (typeof saved.root === 'string' && isAbsolute(saved.root)) this.runtimeRoot = resolve(saved.root)
    }
    const records = await restoreOperationHistory(this.historyFile, created)
    for (const record of records) this.history.set(record.id, record)
    const last = records.at(-1)
    if (!last) return
    this.operation = interruptedOperation(last)
    if (last.state === 'preparing' || last.control?.state === 'running' || last.controls?.some(control => control.state === 'running')) await this.save(this.operation)
    if (last.controls?.length === maxOperationControls && this.controls.actions.reconcile) {
      const check = installationCheck(this.operation)
      await this.save(check)
      this.operation = check
    }
    this.syncReviewGate()
  }

  private syncReviewGate() {
    this.releaseReview?.(); this.releaseReview = undefined
    const op = this.operation
    if (op && needsInstallationCheck(op)) {
      const entries = operationEntries(op)
      const releases = (entries.length ? entries : [this.binary]).map(requireIcodeReview)
      this.releaseReview = () => releases.forEach(release => release())
    }
  }

  private async serializedWrite<T>(write: () => Promise<T>): Promise<T> {
    const previous = this.writes
    let release!: () => void
    this.writes = new Promise<void>(resolve => { release = resolve })
    await previous
    try { return await write() } finally { release() }
  }

  private save(operation: ChrysUpgradeOperation, next: () => ChrysUpgradeOperation = () => operation): Promise<void> {
    return this.serializedWrite(async () => {
      if (this.operation?.id === operation.id && this.operation !== operation) throw new Error('升级任务已变化，旧操作不能覆盖当前结果')
      const candidate = structuredClone({ ...next(), revision: (operation.revision ?? 0) + 1, updatedAt: new Date().toISOString() })
      if (!this.history.has(operation.id) && candidate.requestId && await this.requestRetired(candidate.requestId))
        throw new UpgradeStartRejected('此升级请求已结束，请重新发起升级。')
      await saveOperationHistory(this.historyFile, this.history, candidate)
      Object.assign(operation, candidate)
      if (operation === this.operation) this.syncReviewGate()
    })
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.preparationAbort.abort(new Error('iCode runtime stopped'))
    try { await this.ready; await this.starting; await this.controls.stop(); await this.running; await this.writes; await Promise.allSettled([this.removing, this.configuring]) }
    finally { this.releaseReview?.(); this.releaseReview = undefined }
    if (!this.options.trace) return
    try {
      void this.options.trace.run('chrys.runtime.stop', { componentId: 'agent-adapter-icode' }, async operation => {
        const { pending, inFlight } = this.observation
        operation.event('chrys.runtime.stopped', { componentId: 'agent-adapter-icode', pending, inFlight })
        operation.result({ pending, inFlight })
      }).catch(() => { this.observation.failed++ })
    } catch { this.observation.failed++ }
  }

  private async settleCommittedOperation(): Promise<void> {
    if (this.running && this.completion.result) await this.running
  }

  get busy() { return Boolean(this.controls.busy || this.configuring || this.removing || this.running || this.starting) }

  adoptInstallation(entry: string, method: 'pyapp' | 'external' | 'teams-legacy' | 'managed-runtime' | 'uv', legacyRoot?: string, dataPaths?: { config: string; sessionRoot: string }, version?: string, boundProbe?: () => Promise<string>, boundEnvironment?: Record<string, string>, runtimePrefix?: string, adoptedRoot?: string, isolation: ChrysIsolationMode = 'full') {
    const root = method === 'teams-legacy' || method === 'managed-runtime' ? legacyRoot : adoptedRoot ?? this.isolatedRoot()
    const nextIsolation: ChrysIsolationMode = Boolean(root) && isolation === 'home' && method !== 'teams-legacy' && method !== 'managed-runtime' ? 'home' : 'full'
    const sameInstallation = this.binary === resolve(entry) && this.runtimeRoot === root && this.isolationMode === nextIsolation
    if (this.busy) {
      if (!sameInstallation) throw new Error('iCode installation check is active')
      return
    }
    this.boundProbe = boundProbe
    this.boundEnvironment = boundEnvironment
    if (!sameInstallation || this.installMethod !== method || this.adoptedVersion !== version
      || this.dataPaths?.config !== dataPaths?.config || this.dataPaths?.sessionRoot !== dataPaths?.sessionRoot) this.commandEnvironmentCache = undefined
    this.runtimePrefix = runtimePrefix
    if (sameInstallation) {
      this.adoptedVersion = version
      this.installMethod = method
      this.dataPaths = dataPaths
      this.manageable = method !== 'external' && method !== 'managed-runtime'
      return
    }
    this.adoptedVersion = version
    this.binary = resolve(entry)
    this.runtimeRoot = root
    this.isolationMode = nextIsolation
    this.manageable = method !== 'external' && method !== 'managed-runtime'
    this.installMethod = method
    this.dataPaths = dataPaths
  }

  async forgetInstallation(missingEntry?: string) {
    if (this.busy) return
    const recorded = missingEntry ?? await recordedInstallTarget(this.options.dataDir, this.options.platform)
    const recordedRoot = recorded === undefined ? undefined : await this.recordedInstallationRoot(recorded)
    this.binary = recorded ?? resolve(this.options.binaryPath ?? chrysBinaryPath(this.options.platform))
    this.runtimeRoot = recordedRoot ?? this.isolatedRoot()
    this.forgetAdoptedInstallation()
  }

  private forgetAdoptedInstallation() {
    this.isolationMode = 'full'
    this.manageable = true
    this.installMethod = 'none'
    this.adoptedVersion = undefined
    this.runtimePrefix = undefined
    this.dataPaths = undefined
    this.sessionInstallation = undefined
    this.versionError = undefined
    this.commandEnvironmentCache = undefined
  }

  async recordedInstallationRoot(entry: string): Promise<string | undefined> {
    return recordedInstallationRootFor(this.options.dataDir, entry)
  }

  setSessionInstallation(installation: ChrysInstallation) {
    if (!sameHostPath(installation.entry, this.binary)) throw new Error('会话运行时与当前安装不一致')
    if (this.running || this.starting || this.controls.busy) return
    this.sessionInstallation = structuredClone(installation)
  }

  private saveInstallTarget(entry: string, root?: string): Promise<void> {
    return saveInstallTarget(this.options.dataDir, entry, root)
  }

  private cleanupDerivedRuntimePaths(operationId: string, keepBackup: boolean): Promise<string | undefined> {
    return cleanupDerivedRuntimePaths(this.runtimeRoot, operationId, keepBackup, this.dataPaths)
  }

  private isolatedRoot(): string | undefined {
    return this.options.nativeEnvironment ? undefined : resolve(this.options.runtimeRoot ?? process.env.ICODE_CHRYS_HOME ?? join(this.options.dataDir, 'engine'))
  }

  private defaultLauncherPath(): string {
    return this.runtimeRoot ? join(this.runtimeRoot, 'bin', (this.options.platform ?? process.platform) === 'win32' ? 'icode.exe' : 'icode')
      : resolve(officialChrysBinaryPath(this.options.platform))
  }

  private managedRuntimeRoot(): string {
    const platform = this.options.platform ?? process.platform
    const runtimeRoot = this.runtimeRoot ? join(this.runtimeRoot, 'runtime')
      : platform === 'win32'
        ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'pyapp', 'data', 'chrys')
        : platform === 'darwin'
          ? join(homedir(), 'Library', 'Application Support', 'pyapp', 'chrys')
          : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'pyapp', 'chrys')
    if (!runtimeRoot || !isAbsolute(runtimeRoot) || runtimeRoot === dirname(runtimeRoot)) throw new Error('iCode runtime location is not safe to remove')
    return runtimeRoot
  }

  private ownsManagedRuntime(): boolean {
    if (this.installMethod === 'none' || !this.runtimePrefix) return false
    const root = this.managedRuntimeRoot()
    const prefix = resolve(this.runtimePrefix)
    return prefix === root || prefix.startsWith(root + sep)
  }

  private uvOptions(signal?: AbortSignal, logFile?: string): UvToolOptions {
    return { run: runChrysCommandRaw, binary: this.options.uvBinary, toolRoot: this.options.uvToolRoot, signal, logFile }
  }

  async uninstall(purgeData = false): Promise<{ removed: boolean; dataRemoved: boolean; skipped?: string[] }> {
    await this.initialize()
    if (this.installMethod === 'none') throw new Error('No iCode installation is adopted; nothing to uninstall')
    await this.settleCommittedOperation()
    if (this.busy || this.stopping) throw new Error('another iCode operation is active')
    if (this.installMethod === 'managed-runtime') throw new Error('Bound runtime maintenance requires verified artifact replacement and explicit owner rebind')
    if (!this.manageable || this.installMethod === 'external') throw new Error('external iCode installation cannot be uninstalled by Teams management')
    const remove = async () => {
      const release = await acquireChrysLock(join(dirname(this.binary), '.chrys-management.lock'))
      try {
        const uvInventory = this.installMethod === 'uv' ? await uvToolEntries(this.uvOptions()) : undefined
        const uvEntry = uvInventory?.get(resolve(this.binary))
        if (this.installMethod === 'uv' && !uvEntry) throw new Error('Selected iCode is not present in uv tool inventory; refusing to uninstall another tool')
        if (uvEntry && (!uvEntry.version || this.adoptedVersion !== undefined && uvEntry.version !== this.adoptedVersion)) throw new Error('uv iCode changed before uninstall; refresh the selected installation before retrying')
        const uvLauncherBefore = uvEntry ? await this.launcherDigest() : undefined
        if (await defaultActiveProcesses(this.binary, this.options.platform, runChrysCommand, this.options.trace, uvEntry?.environment)) throw new Error('iCode is in use; close active sessions before uninstalling')
        const skipped: string[] = []
        const dataToRemove = purgeData ? (() => {
          if (!this.dataPaths?.config || !this.dataPaths.sessionRoot) throw new Error('iCode data paths must be verified before deletion')
          const paths = [...new Set([this.dataPaths.config, this.dataPaths.sessionRoot])].map(path => resolve(path))
          if (paths.some(path => !isAbsolute(path))) throw new Error('iCode data paths must be absolute; deletion was not started')
          if (!this.runtimeRoot) {
            const home = resolve(homedir())
            if (paths.some(path => !path.startsWith(`${home}${sep}`))) throw new Error('iCode data path is outside the selected user home; deletion was not started')
            return paths
          }
          const roots = [resolve(this.runtimeRoot), resolve(this.runtimeRoot, 'home')]
          return paths.filter(path => {
            if (roots.some(root => path === root || path.startsWith(`${root}${sep}`))) return true
            skipped.push(path)
            return false
          })
        })() : []
        if (this.installMethod === 'uv') {
          const current = (await uvToolEntries(this.uvOptions())).get(resolve(this.binary))
          if (!current || current.environment !== uvEntry!.environment || current.version !== uvEntry!.version || await this.launcherDigest() !== uvLauncherBefore)
            throw new Error('uv iCode changed during uninstall preparation; refresh the selected installation before retrying')
          const removed = await uvToolUninstall(this.uvOptions())
          if (removed.code !== 0) throw new Error(`uv tool uninstall failed (${removed.code}): ${removed.output.slice(0, 200)}`)
          invalidateUvToolEntries()
        } else {
          await removeWithTransientLockRetry(this.binary)
          if (this.ownsManagedRuntime()) await rm(this.managedRuntimeRoot(), { recursive: true, force: true })
        }
        await removeManagedWindowsChrysCommand(this.binary, { platform: this.options.platform })
        for (const path of dataToRemove) await removeWithTransientLockRetry(path)
        await clearInstallTargetOnUninstall(this.options.dataDir, this.binary)
        return { removed: true, dataRemoved: dataToRemove.length > 0, ...(skipped.length ? { skipped } : {}) }
      } finally { await release() }
    }
    this.removing = remove()
    try {
      const result = await this.removing
      this.binary = resolve(this.options.binaryPath ?? chrysBinaryPath(this.options.platform))
      this.runtimeRoot = this.isolatedRoot()
      this.forgetAdoptedInstallation()
      return result
    } finally { this.removing = undefined }
  }

  entry(): string { return this.binary }

  isManageable(): boolean { return this.manageable }

  async launchContext(): Promise<ChrysLaunchContext> {
    return await localTerminalContext(this.options.terminalDataDir ?? this.options.dataDir, this.options.platform)
  }

  private hostPyappInstallDir(): string | undefined {
    const platform = this.options.platform ?? process.platform
    if (platform === 'win32' || !this.runtimePrefix) return undefined
    const hostRoot = resolve(hostPyappDataRoot(platform))
    const prefix = resolve(this.runtimePrefix)
    if (!prefix.startsWith(`${hostRoot}${sep}`)) return undefined
    const installDir = dirname(prefix)
    return installDir.startsWith(`${hostRoot}${sep}`) ? installDir : undefined
  }

  private runtimeEnvironment(): NodeJS.ProcessEnv {
    if (!this.runtimeRoot) return {}
    const platform = this.options.platform ?? process.platform
    const runtimeInstallDir = this.isolationMode === 'home' ? this.hostPyappInstallDir() : undefined
    return chrysEnvironment(this.runtimeRoot, { isolation: this.isolationMode, platform, ...(runtimeInstallDir ? { runtimeInstallDir } : {}) })
  }

  private async checkLauncherOwner() {
    const linkInfo = await lstat(this.binary)
    const entry = await stat(this.binary)
    const allowSystemRoot = !this.managesUserCommand()
      && !this.isOwnedLauncherPath()
      && (this.installMethod === 'external' || this.installMethod === 'none')
    if (!entry.isFile() || (process.platform !== 'win32' && !isTrustedPosixIcodeLauncherOwner({
      currentUid: process.getuid!(),
      entryUid: entry.uid,
      entryMode: entry.mode,
      ...(linkInfo.isSymbolicLink() ? { linkUid: linkInfo.uid } : {}),
      allowSystemRoot,
    }))) throw new Error('iCode launcher is not owned by the current system user')
  }

  async launchInstructions(cwd = homedir()): Promise<ChrysLaunchInstructions> {
    if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('iCode working directory must be an existing absolute directory')
    await this.checkLauncherOwner()
    const userCommand = this.managesUserCommand() ? await this.commandEnvironment() : undefined
    if (userCommand?.state === 'not-configured') throw new Error('iCode login command is not ready; configure the current user’s command environment before reading launch instructions')
    const onPath = userCommand?.state === 'ready'
    const environment = this.boundEnvironment ?? this.runtimeEnvironment()
    let command: string
    if ((this.options.platform ?? process.platform) === 'win32') {
      const ps = (value: string) => `'${value.replaceAll("'", "''")}'`
      command = onPath ? `${cwd === homedir() ? '' : `Set-Location -LiteralPath ${ps(cwd)}\n`}icode`
        : `Set-Location -LiteralPath ${ps(cwd)}\n` + Object.entries(environment).map(([key, value]) => `$env:${key}=${ps(value!)}`).join('\n') + `\n& ${ps(this.binary)}`
    } else {
      const assignments = Object.entries(environment).map(([key, value]) => `  ${shellQuote(`${key}=${value}`)}`).join(' \\\n')
      command = onPath ? `${cwd === homedir() ? '' : `cd ${shellQuote(cwd)} &&\n`}icode`
        : `cd ${shellQuote(cwd)} &&\n${assignments ? `env \\\n${assignments} \\\n  ` : ''}${shellQuote(this.binary)}`
    }
    return { ...await this.launchContext(), cwd, entry: this.binary, ...(this.dataPaths ? { config: this.dataPaths.config } : {}), command }
  }

  private isOwnedLauncherPath(): boolean {
    const platform = this.options.platform ?? process.platform
    const official = resolve(officialChrysBinaryPath(platform))
    if (this.binary === official) return true
    if (this.runtimeRoot) {
      const root = resolve(this.runtimeRoot)
      if (this.binary === root || this.binary.startsWith(`${root}${sep}`)) return true
    }
    return false
  }

  private get commandTarget() { return { entry: this.binary, method: this.installMethod, isolated: Boolean(this.runtimeRoot) } }
  private managesUserCommand({ entry, method, isolated } = this.commandTarget) {
    return !isolated && method !== 'uv' && entry === resolve(officialChrysBinaryPath(this.options.platform))
  }

  async commandEnvironment(): Promise<ChrysCommandEnvironment> {
    const cached = this.commandEnvironmentCache
    if (cached && Date.now() - cached.at < commandEnvironmentTtlMs) return structuredClone(cached.value)
    const value = await this.readCommandEnvironment()
    this.commandEnvironmentCache = { at: Date.now(), value: structuredClone(value) }
    return value
  }

  private async readCommandEnvironment(target = this.commandTarget): Promise<ChrysCommandEnvironment> {
    const { entry, isolated } = target
    if (isolated) return { state: 'isolated', directory: dirname(entry) }
    if (!this.managesUserCommand(target)) return { state: 'unmanaged', directory: dirname(entry) }
    try { return await chrysCommandEnvironment(entry, runChrysCommand, false, { platform: this.options.platform }) }
    catch (error) { return { state: 'failed', directory: dirname(entry), error: error instanceof Error ? error.message : String(error) } }
  }

  async configureEnvironment(): Promise<ChrysCommandEnvironment> {
    await this.initialize()
    await this.settleCommittedOperation()
    if (this.busy || this.stopping) throw new Error('iCode maintenance is active')
    assertIcodeIdle(this.binary)
    this.configuring = this.configureCommandEnvironment()
    try { return await this.configuring } finally { this.configuring = undefined }
  }

  private async configureCommandEnvironment(): Promise<ChrysCommandEnvironment> {
    if (!this.managesUserCommand()) throw new Error('Only the current user’s official installation can configure the default command; isolated and external instances use explicit launch instructions')
    const release = await acquireChrysLock(join(dirname(this.binary), '.chrys-management.lock'))
    try {
      const entry = await stat(this.binary)
      if (!entry.isFile() || process.platform !== 'win32' && entry.uid !== process.getuid!()) throw new Error('iCode launcher is not owned by the current system user')
      const value = await this.writeCommandEnvironment()
      this.commandEnvironmentCache = { at: Date.now(), value: structuredClone(value) }
      const operation = this.operation
      if (operation?.result === 'failed' && operation.installationEffect === 'target-verified' && operation.resultEntry === this.binary && operation.proof) {
        await verifyInstallationProof(operation.proof)
        if (await this.probe(1, 0) !== operation.toVersion) throw new Error('命令环境已配置，但当前安装版本已变化，请检查安装状态')
        await this.finish(operation, 'completed', undefined, { error: undefined, issue: undefined, control: undefined })
      }
      return value
    } finally { await release() }
  }

  private writeCommandEnvironment() {
    return chrysCommandEnvironment(this.binary, runChrysCommand, true, { platform: this.options.platform })
  }

  async chooseDirectory(cwd = homedir()) {
    return chooseLocalDirectory(cwd)
  }

  async setTerminal(terminal: string): Promise<void> {
    await selectLocalTerminal(this.options.terminalDataDir ?? this.options.dataDir, terminal, this.options.platform)
  }

  async launchDescriptor() {
    await this.settleCommittedOperation()
    if (this.running || this.starting || this.removing || this.stopping || this.controls.busy) throw new Error('iCode maintenance is active or awaiting verification')
    await assertIcodeMayStart(this.binary)
    await this.launchInstructions()
    const environment = this.boundEnvironment ?? Object.fromEntries(Object.entries(this.runtimeEnvironment()).filter((entry): entry is [string, string] => entry[1] !== undefined))
    return { command: this.binary, args: [], environment }
  }

  async launch(cwd = homedir()): Promise<void> {
    const context = await this.launchContext()
    if (context.terminalError) throw new Error(context.terminalError)
    if (context.mode !== 'terminal') throw new Error('This device has no desktop terminal; use launch instructions in an SSH terminal')
    const invocation = await this.launchDescriptor()
    await startLocalTerminal(
      { command: invocation.command, args: invocation.args, environment: invocation.environment },
      { cwd, terminal: context.selectedTerminal, dataDir: this.options.terminalDataDir ?? this.options.dataDir, toolName: 'iCode' },
      this.options.platform,
    )
  }

  async status(probeNative = true, knownVersion?: string, selection?: ChrysInstallation | null): Promise<ChrysRuntimeStatus> {
    const task = this.statusSnapshot(probeNative, knownVersion, selection)
    if (this.options.trace) {
      try {
        void this.options.trace.run('chrys.runtime.status', { componentId: 'agent-adapter-icode', platform: this.platform }, async operation => {
          const status = await task
          operation.event('chrys.status.read', { componentId: 'agent-adapter-icode', installed: status.installed, versionKnown: status.versionKnown })
          operation.result({ installed: status.installed, versionKnown: status.versionKnown })
          return status
        }).catch(() => { this.observation.failed++ })
      } catch { this.observation.failed++ }
    }
    return task
  }

  private async statusSnapshot(probeNative: boolean, knownVersion?: string, selection?: ChrysInstallation | null): Promise<ChrysRuntimeStatus> {
    await this.initialize()
    const common = { platform: this.platform, launch: await this.launchContext(), observation: { enabled: Boolean(this.options.trace), ...this.observation }, ...(this.operation ? { operation: structuredClone(this.operation) } : {}) }
    if (selection === null) return { ...common, installed: false, versionKnown: false }
    if (selection) {
      const { entry, method, paths } = selection
      const isolated = method === 'teams-legacy' || method === 'managed-runtime' || Boolean(this.isolatedRoot() ?? await this.recordedInstallationRoot(entry))
      const version = probeNative ? selection.version : undefined
      return { ...common, installed: true, version, versionKnown: Boolean(version),
        ...(paths.config.path ? { installation: { entry, configDirectory: paths.config.path, isolated } } : {}),
        commandEnvironment: await this.readCommandEnvironment({ entry, method, isolated }) }
    }
    let installed = false
    try { const entry = await lstat(this.binary); installed = entry.isFile() || entry.isSymbolicLink() } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
    if (knownVersion && probeNative) this.versionError = undefined
    const version = installed && probeNative ? knownVersion ?? await this.probe(3, 500) : undefined
    return { ...common, installation: { entry: this.binary, configDirectory: this.dataPaths?.config ?? join(this.runtimeRoot ? join(this.runtimeRoot, 'home') : homedir(), '.chrys'), isolated: Boolean(this.runtimeRoot) }, installed, ...(version ? { version } : {}), ...(installed && !version && this.versionError ? { versionError: this.versionError } : {}), versionKnown: Boolean(version), ...(installed ? { commandEnvironment: await this.commandEnvironment() } : {}) }
  }

  getOperation(id: string): ChrysUpgradeOperation {
    if (this.operation?.id === id) return structuredClone(this.operation)
    const saved = this.history.get(id)
    if (!saved) throw new Error('iCode upgrade operation not found')
    return interruptedOperation(saved)
  }

  get taskSnapshot() { return this.controls.snapshot() }

  async operationSnapshot() {
    await this.initialize()
    const snapshot = this.taskSnapshot
    if (snapshot.actions.recover && snapshot.operation) snapshot.actions.recover = Boolean(await resolveRecovery(snapshot.operation, this.binary))
    return snapshot
  }
  private retirementFile(requestId: string) {
    return join(dirname(this.historyFile), 'retired-' + checkedRequestId(requestId).toLowerCase() + '.json')
  }

  async requestRetired(requestId: string) {
    try { await lstat(this.retirementFile(requestId)); return true }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  }

  async retireRequest(requestId: string) {
    await this.initialize()
    if (this.stopping) throw new Error('iCode runtime is stopping')
    const file = this.retirementFile(requestId)
    return this.serializedWrite(async () => {
      const operation = await this.lookupRequest(requestId)
      if (operation) return { operation }
      if (!await this.requestRetired(requestId)) {
        const temporary = file + '.' + randomUUID() + '.tmp'
        try {
          await writeFile(temporary, JSON.stringify({ requestId }), { flag: 'wx', mode: 0o600, flush: true })
          await rename(temporary, file)
        } finally { await rm(temporary, { force: true }) }
      }
      return { retired: true }
    })
  }

  async abandonOperation(id: string) {
    await this.initialize()
    const op = this.operation
    if (!op || op.id !== id) throw new Error('升级任务已变化，请刷新后再试。')
    if (!op.abandonedAt) {
      if (this.stopping || !this.controls.actions.abandon) throw new Error('当前任务无法放弃，请刷新后再试。')
      this.starting = this.save(op, () => ({ ...op, abandonedAt: new Date().toISOString() }))
      try { await this.starting } finally { this.starting = undefined }
    }
    return this.operationSnapshot()
  }

  async lookupRequest(requestId: string) {
    await this.initialize()
    checkedRequestId(requestId)
    const record = [...this.history.values()].find(op => op.requestId === requestId)
    return record ? this.getOperation(record.id) : undefined
  }
  async acceptedRequest(version: string, request: UpgradeIntent) {
    if (!request.requestId) return
    if (this.starting) await this.starting
    const op = await this.lookupRequest(request.requestId)
    if (!op) return
    if (op.toVersion !== version || !request.retryOf && Boolean(op.repair) !== Boolean(request.repair) || op.retryOf !== request.retryOf || op.recoveryOf !== request.recoveryOf
      || request.expectedEntry !== undefined && (request.expectedEntry === null
        ? op.previousMethod !== 'none'
        : !op.installationEntry || !await sameInstallationEntry(op.installationEntry, request.expectedEntry)))
      throw new UpgradeStartRejected('请求编号已被使用，请重新发起升级。')
    return op
  }

  canRetryRepair(retryOf: string | undefined, version: string): boolean {
    const op = this.operation
    return Boolean(retryOf && op?.id === retryOf && op.repair && op.toVersion === version && this.controls.actions.retry)
  }

  async processPlan(operationId: string, scope: 'installation' | 'user') { await this.initialize(); return this.controls.plan(operationId, scope) }
  async diagnostics(operationId: string, offset?: number) {
    await this.initialize()
    const op = this.getOperation(operationId)
    return operationDiagnostics(this.options.dataDir, op, this.history, offset)
  }
  async controlOperation(input: Extract<ChrysRuntimeRequest, { action: 'operation-terminate' | 'operation-cancel' | 'operation-reconcile' }>) {
    await this.initialize()
    if (this.stopping) throw new Error('iCode runtime is stopping')
    const actions = { 'operation-terminate': 'terminate', 'operation-cancel': 'cancel', 'operation-reconcile': 'reconcile' } as const
    await this.controls.run(input.operationId, actions[input.action], input.requestId,
      input.action === 'operation-terminate' ? input.planId : undefined, input.action === 'operation-terminate' ? input.acknowledged : undefined)
    return this.operationSnapshot()
  }
  private async scanProcesses(authorize = false, cache?: SessionLockCache) {
    if (this.options.processBlockers) return this.options.processBlockers('installation')
    if (this.options.activeProcesses) return await this.options.activeProcesses() ? [{ pid: 0, executable: 'injected', reason: 'injected' as const }] : []
    const selected = this.sessionInstallation && sameHostPath(this.sessionInstallation.entry, this.binary) ? this.sessionInstallation : undefined
    if (selected || this.dataPaths) {
      const context: ChrysInstallation = selected ?? { entry:this.binary,target:this.binary,method:'pyapp',owner:'recorded installation',environment:{},paths:{sessionRoot:{path:this.dataPaths!.sessionRoot,confidence:'verified'},...(this.runtimeRoot ? {pyappRuntime:{path:join(this.runtimeRoot,'runtime'),confidence:'verified'}} : {})} }
      return scanUpgradeSessions(context, { authorize, cache })
    }
    if (this.installMethod !== 'none' && this.adoptedVersion) throw new Error('无法确认会话目录，请重新读取安装信息')
    return []
  }
  private async checkStartup(entry: string, version: string | undefined, id: string) {
    const signal = this.preparationAbort.signal
    const actual = await this.probe(1, 0, signal)
    if (!version || version !== actual) throw new InstallationCheckError('version-mismatch', '无法确认当前 iCode 版本', '请刷新安装信息后重试。')
    await checkIcodeStartup(entry, { signal, env: this.boundEnvironment ?? this.runtimeEnvironment(), logFile: join(this.options.dataDir, 'diagnostics', id + '.log') }, 'iCode')
    return actual
  }

  private async checkCurrentInstallation(op: ChrysUpgradeOperation) {
    const entry = this.binary
    const entries = operationEntries(op)
    const selected = !entries.length || await operationOwnsEntry(op, entry)
    if (!entries.length) entries.push(entry)
    if (!selected || !this.adoptedVersion || !this.dataPaths) {
      if ((await Promise.all(entries.map(optionalLauncherIdentity))).every(value => value === null)) {
        await this.options.retireConnections?.(entries)
        return
      }
      if (!selected) throw new InstallationCheckError('target-changed', '当前选择的 iCode 不属于原任务', '请切换到原安装后重新检查。')
      throw new InstallationCheckError('installation-unverified', '未能识别当前 iCode 或配置目录', '请修复 iCode 后重新检查。')
    }
    const release = await acquireChrysLock(join(dirname(entry), '.chrys-management.lock'))
    try {
      const current = await captureInstallationProof({ entry, root: this.runtimeRoot, dataPaths: this.dataPaths, dataOperationId: op.id, effect: 'unchanged' })
      await this.checkLauncherOwner()
      const actual = await this.checkStartup(entry, this.adoptedVersion, op.id)
      await this.options.retireConnections?.(entries)
      await verifyInstallationProof(current)
      return actual
    } finally { await release() }
  }

  private async reconcileOperation(op: ChrysUpgradeOperation) {
    const proof = op.proof
    let release: (() => Promise<void>) | undefined
    try {
      if (op.abandonedAt) {
        const actualVersion = await this.checkCurrentInstallation(op)
        this.preparationAbort.signal.throwIfAborted()
        await this.finish(op, 'failed', undefined, { installationEffect: undefined, actualVersion, ...(actualVersion ? { resultEntry: this.binary } : {}), cleanupComplete: true, issue: undefined })
        return
      }
      if (!proof || proof.preparationOnly && op.recoveryTarget) {
        await readRecoveryCheckpoint(this.options.dataDir, op.recoveryTarget, this.history)
        throw new InstallationCheckError('installation-unverified', '安装尚未通过验证', '可以恢复安装，或放弃任务并检查当前安装。')
      }
      if (!await sameInstallationEntry(resolve(proof.entry), resolve(this.binary)) || proof.root !== this.runtimeRoot)
        throw new InstallationCheckError('target-changed', '任务安装位置或数据归属与当前实例不一致', '刷新安装列表并查看原任务诊断，不能对其他安装执行检查。')
      release = await acquireChrysLock(join(dirname(proof.entry), '.chrys-management.lock'))
      const signal = this.preparationAbort.signal
      signal.throwIfAborted()
      await verifyInstallationProof(proof)
      const data = proof.preparationOnly ? undefined : await readLegacyCheckpoint(this.options.dataDir, this.history, proof)
      let actual: string | undefined
      if (proof.launcher !== null) actual = await this.checkStartup(proof.entry, proof.version, op.id)
      else if (proof.effect !== 'unchanged' || op.previousMethod !== 'none') {
        throw new InstallationCheckError('target-missing', '安装入口缺失', '执行恢复安装，恢复完成前不能启动。')
      }
      if ((await this.scanProcesses()).length) {
        await delay(this.options.idlePollMs ?? 1_000, undefined, { signal })
        if ((await this.scanProcesses()).length) throw new InstallationCheckError('file-busy', '仍有 iCode 进程使用此安装，暂不能完成清理', '退出相关会话后再次检查安装状态。')
      }
      if (data) await verifyUserData(proof.dataPaths, data)
      await verifyInstallationProof(proof)
      await this.options.retireConnections?.([...new Set([proof.entry, op.installationEntry].filter((entry): entry is string => Boolean(entry)))])
      let original = op
      while (original.checkOf) original = this.history.get(original.checkOf)!
      const note = await this.cleanupDerivedRuntimePaths(original.id, proof.effect === 'unchanged')
      if (note) throw new Error(note)
      signal.throwIfAborted()
      if (this.operation !== op) throw new Error('检查任务已变化，旧结果不会写入')
      await release(); release = undefined
      await this.finish(op, proof.effect === 'unchanged' ? 'failed' : proof.effect === 'previous-restored' ? 'rolled-back' : 'completed', undefined,
        { actualVersion: actual, resultEntry: proof.entry, installationEffect: proof.effect, cleanupComplete: true, cleanupIssue: undefined, connectionWarning: undefined, issue: undefined,
          ...(proof.effect === 'target-verified' ? { error: undefined, failedStep: undefined } : {}) })
    } catch (error) {
      if (!(error instanceof OperationSaveError)) await this.finish(op, undefined, op.error ?? (error instanceof Error ? error.message : String(error)),
        { installationEffect: 'unverified', issue: installationIssue(error, 'verify') })
      throw error
    } finally { await release?.() }
  }

  async confirmOperation(_input: Extract<ChrysRuntimeRequest, { action: 'confirm-operation' }>): Promise<ChrysUpgradeOperation> {
    throw new Error('人工确认安装结果已停用，请升级或刷新客户端，使用“检查安装状态”或“恢复安装”。')
  }

  async start(version: string, catalog?: ChrysCatalog, request?: UpgradeIntent): Promise<ChrysUpgradeOperation> {
    const snapshot = catalog === undefined ? undefined : checkedChrysCatalog(catalog)
    if (this.options.trace) {
      let task: Promise<ChrysUpgradeOperation> | undefined
      const once = () => task ??= this.startOperation(version, snapshot, request)
      try {
        void this.options.trace.run('chrys.runtime.start', { componentId: 'agent-adapter-icode', toVersion: version }, async operation => {
          const started = await once()
          operation.event('chrys.intent.saved', { componentId: 'agent-adapter-icode', toVersion: started.toVersion, state: started.state })
          operation.result({ toVersion: started.toVersion, state: started.state })
          return started
        }).catch(() => { this.observation.failed++ })
      } catch { this.observation.failed++ }
      return once()
    }
    return this.startOperation(version, snapshot, request)
  }

  private async startOperation(version: string, catalog?: ChrysCatalog, request?: UpgradeIntent): Promise<ChrysUpgradeOperation> {
    await this.initialize()
    if (request?.requestId) {
      const existing = await this.acceptedRequest(version, request)
      if (existing) return existing
    }
    if (this.stopping) throw new UpgradeStartRejected('iCode runtime is stopping')
    if (!isVersion(version)) throw new UpgradeStartRejected('invalid iCode target version')
    if (this.installMethod === 'managed-runtime') throw new UpgradeStartRejected('Bound runtime maintenance requires verified artifact replacement and explicit owner rebind')
    if (!request?.recoveryOf && !this.manageable) throw new UpgradeStartRejected('This iCode installation cannot be updated by Teams')
    if (this.installMethod === 'uv' && !request?.recoveryOf) {
      const target = this.defaultLauncherPath()
      if (target !== resolve(this.binary)) {
        try { await lstat(target); throw new UpgradeStartRejected('iCode default installation path is occupied; inspect it before switching installation method') }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      }
    }
    const original = this.operation, entry = this.binary
    if (request?.expectedEntry !== undefined && (request.expectedEntry === null
      ? this.installMethod !== 'none' : !await sameInstallationEntry(entry, request.expectedEntry)))
      throw new UpgradeStartRejected('安装位置已变化，请重新选择 iCode。')
    const recovery = request?.recoveryOf && original ? await resolveRecovery(original, entry) : undefined
    await this.settleCommittedOperation()
    if (this.stopping) throw new UpgradeStartRejected('iCode runtime is stopping')
    if (request?.retryOf && original) {
      const owner = original.resultEntry ?? original.installationEntry ?? original.proof?.entry
      if (!owner || !await sameInstallationEntry(owner, entry) || original.toVersion !== version || this.binary !== entry || this.operation !== original)
        throw new UpgradeStartRejected('原任务的安装位置或版本已变化，请放弃旧任务后重新选择。')
    }
    if (request?.requestId && (this.starting || this.operation?.requestId === request.requestId)) {
      const accepted = await this.acceptedRequest(version, request)
      if (accepted) return accepted
    }
    if (this.stopping || this.binary !== entry || this.busy) throw new UpgradeStartRejected('iCode upgrade is already running or awaiting confirmation')
    if (request?.recoveryOf && (!recovery || this.operation !== original || this.binary !== entry || recovery.id !== request.recoveryOf
      || request.acknowledged !== true || request.retryOf || !this.controls.actions.recover || recovery.toVersion !== version))
      throw new UpgradeStartRejected('恢复目标已变化或尚未确认，请重新核对原任务')
    if (!recovery && this.operation && this.operation.state !== 'finished') throw new UpgradeStartRejected('iCode upgrade is already running or awaiting confirmation')
    if (request?.retryOf && (request.retryOf !== this.operation?.id || !this.controls.actions.retry)) throw new UpgradeStartRejected('原任务结果尚未核实，不能重试')
    if (recovery) { this.releaseReview?.(); this.releaseReview = undefined }
    const gates: Array<() => void> = []
    try { for (const entry of new Set([this.binary, ...(recovery?.recoveryTarget ? [recovery.recoveryTarget.entry] : [])])) gates.push(maintainIcode(entry)) }
    catch (error) { gates.forEach(release => release()); this.syncReviewGate(); throw error }
    const releaseGate = () => gates.forEach(release => release())
    if (recovery?.recoveryTarget) {
      this.runtimeRoot = recovery.recoveryTarget.root
      this.dataPaths = recovery.recoveryTarget.dataPaths
    }
    this.operationAbort = new AbortController()
    this.cancellationRequested = false
    this.installationStarted = false
    this.completion = { released: false }
    const operation: ChrysUpgradeOperation = { id: randomUUID(), verificationScope: 'installation', ...(request?.repair || request?.retryOf && original?.repair ? { repair: true } : {}), ...(request?.requestId ? { requestId: request.requestId } : {}), ...(request?.retryOf ? { retryOf: request.retryOf } : {}), installationEffect: recovery ? 'unverified' : 'unchanged', cleanupComplete: false, installationEntry: this.binary, toVersion: version, previousMethod: this.installMethod === 'none' ? 'none' : this.installMethod === 'uv' ? 'uv' : this.installMethod === 'teams-legacy' ? 'teams-legacy' : 'pyapp', state: 'preparing', step: 'prepare', startedAt: new Date().toISOString() }
    if (recovery?.recoveryTarget) {
      operation.recoveryOf = recovery.id
      operation.recoveryTarget = { ...recovery.recoveryTarget, dataOperationId: recovery.verificationScope ? recovery.recoveryTarget.dataOperationId : operation.id }
    }
    this.starting = this.save(operation)
    try { await this.starting } catch (error) { releaseGate(); this.syncReviewGate(); throw error } finally { this.starting = undefined }
    this.operation = operation
    this.syncReviewGate()
    const execute = async (trace?: TraceOperation) => {
      if (this.stopping) { await this.finish(operation, 'failed', 'iCode runtime stopped before execution', { cleanupComplete: true }); throw new Error(operation.error) }
      await this.execute(operation, trace, catalog, recovery)
      if (this.cancellationRequested) {
        const control = operation.control && { ...operation.control, state: 'completed' as const, completedAt: new Date().toISOString() }
        await this.finish(operation, 'cancelled', undefined, { error: undefined, idleWait: undefined, cleanupComplete: true, control, controls: operation.controls?.map(item => item.id === control?.id ? control : item) })
        trace?.result({ outcome: 'cancelled', toVersion: operation.toVersion })
        return
      }
      await this.finish(operation, this.completion.result, operation.error, { cleanupComplete: this.completion.released })
      if (operation.result === 'rolled-back') trace?.result({ outcome: 'rolled-back', fromVersion: operation.fromVersion, toVersion: operation.toVersion, actualVersion: operation.actualVersion, firstFailurePhase: operation.failedStep, error: operation.issue?.message, issueCode: operation.issue?.code })
      if (operation.result !== 'completed') throw new UpgradeExecutionFailure(operation)
      trace?.result({ outcome: 'completed', fromVersion: operation.fromVersion ?? 'uninstalled', toVersion: operation.toVersion, actualVersion: operation.actualVersion })
    }
    this.running = this.executeObserved(operation, execute).catch(async error => {
      if (error instanceof UpgradeExecutionFailure) return
      try {
        if (error instanceof OperationSaveError) throw error
        const message = upgradeErrorMessage(error)
        if (operation.step) { operation.failedStep ??= operation.step; await this.finish(operation, 'failed', message, { issue: operation.issue ?? installationIssue(error, operation.step), cleanupComplete: this.completion.released }) }
        else if (message !== operation.error) operation.error = `${operation.error ?? operation.state}; background failure: ${message}`.slice(0, 2048)
        if (this.cancellationRequested && operation.control?.kind === 'cancel' && operation.control.state === 'running') {
          const control = { ...operation.control, state: 'failed' as const, error: message.slice(0, 2048), completedAt: new Date().toISOString() }
          await this.save(operation, () => ({ ...operation, control, controls: operation.controls?.map(item => item.id === control.id ? control : item) }))
        }
      } catch (saveError) {
        if (!(saveError instanceof OperationSaveError)) throw saveError
        operation.failedStep = operation.step
        markResultSaveFailure(operation, `${operation.error ? operation.error.slice(0, 1500) + '; ' : ''}${saveError.message}`)
      }
    }).finally(() => { this.running = undefined; this.controls.clearPlans(); this.syncReviewGate(); releaseGate() })
    return structuredClone(operation)
  }

  private executeObserved(operation: ChrysUpgradeOperation, execute: (scope?: TraceOperation) => Promise<void>): Promise<void> {
    let task: Promise<void> | undefined
    let businessFailed = false
    let businessError: unknown
    let finished = false
    const report = (send: () => unknown) => {
      if (this.observation.pending >= 4) { this.observation.dropped++; return }
      this.observation.pending++
      void Promise.resolve().then(send).catch(() => { this.observation.failed++ }).finally(() => { this.observation.pending-- })
    }
    const once = (scope?: TraceOperation) => {
      if (!task) {
        if (!scope && this.options.trace) this.observation.dropped++
        const safe: TraceOperation | undefined = scope && {
          event: (name, attributes) => report(() => scope.event(name, attributes)),
          result: attributes => report(() => scope.result(attributes)),
        }
        task = Promise.resolve().then(() => execute(safe)).then(() => { finished = true }, error => { finished = true; businessFailed = true; businessError = error; throw error })
      }
      return task
    }
    if (this.options.trace) {
      if (this.observation.inFlight >= 1) this.observation.dropped++
      else {
        this.observation.inFlight++
        void Promise.resolve().then(() => this.options.trace!.run('chrys.runtime.upgrade', {
          componentId: 'agent-adapter-icode', 'business.scope': 'agent-management', 'operation.id': operation.id,
          toVersion: operation.toVersion, platform: this.platform,
        }, scope => { if (task) this.observation.dropped++; return once(scope) })).then(
          () => { if (!finished) this.observation.dropped++; this.observation.inFlight-- },
          error => { if (!businessFailed || error !== businessError) this.observation.failed++; this.observation.inFlight-- },
        )
      }
    }
    return Promise.resolve().then(() => once())
  }

  private installing(operation: ChrysUpgradeOperation, step: UpgradeStep, changes: Partial<ChrysUpgradeOperation>) {
    return this.save(operation, () => ({ ...operation, ...changes, state: 'installing', step, idleWait: undefined }))
  }

  private finish(operation: ChrysUpgradeOperation, result: UpgradeResult | undefined, error?: string, changes: Partial<ChrysUpgradeOperation> = {}) {
    return this.save(operation, () => {
      const next = { ...operation, ...changes }
      const settled = result && next.cleanupComplete !== false && next.installationEffect !== 'unverified'
      return { ...next, state: settled ? 'finished' : 'installing', step: undefined, idleWait: next.failedStep === 'wait' ? next.idleWait : undefined,
        result: settled ? result : undefined, completedAt: settled ? new Date().toISOString() : undefined,
        error: error ? error.slice(0, 2048) : next.error }
    })
  }

  private async execute(operation: ChrysUpgradeOperation, operationTrace?: TraceOperation, suppliedCatalog?: ChrysCatalog, recovery?: ChrysUpgradeOperation): Promise<void> {
    const lockCache: SessionLockCache = new Map()
    await executeChrysUpgrade({
      completion: this.completion,
      dataDir: this.options.dataDir,
      platform: this.platform,
      nodePlatform: this.options.platform ?? process.platform,
      trace: this.options.trace,
      idlePollMs: this.options.idlePollMs,
      idleTimeoutMs: this.options.idleTimeoutMs,
      installTimeoutMs: this.options.installTimeoutMs,
      verifyStartup: this.options.verifyStartup,
      signal: AbortSignal.any([this.preparationAbort.signal, this.operationAbort!.signal]),
      cancellationRequested: () => this.cancellationRequested,
      controlBusy: () => this.controls.busy,
      beginInstallation: () => { if (this.cancellationRequested) throw new Error('用户取消升级'); if (this.controls.busy) throw new Error('进程处理尚未结束'); this.installationStarted = true },
      processBlockers: polling => this.scanProcesses(false, polling ? lockCache : undefined),
      selectInstalledEntry: this.options.selectInstalledEntry,
      retireConnections: this.options.retireConnections,
      downloadArtifact: (url, destination, signal, archiveOrigin) => this.options.gateway.download('chrys-release-catalog', url, destination, signal, archiveOrigin),
      history: this.history,
      recovery,
      getBinary: () => this.binary,
      setBinary: value => { this.binary = value },
      getRuntimeRoot: () => this.runtimeRoot,
      setRuntimeRoot: value => { this.runtimeRoot = value },
      getIsolationMode: () => this.isolationMode,
      setIsolationMode: value => { this.isolationMode = value },
      getInstallMethod: () => this.installMethod,
      setInstallMethod: value => { this.installMethod = value },
      setRuntimePrefix: value => { this.runtimePrefix = value },
      setManageable: value => { this.manageable = value },
      getAdoptedVersion: () => this.adoptedVersion,
      getDataPaths: () => this.dataPaths,
      isolatedRoot: () => this.isolatedRoot(),
      defaultLauncherPath: () => this.defaultLauncherPath(),
      managesUserCommand: () => this.managesUserCommand(),
      writeCommandEnvironment: () => this.writeCommandEnvironment(),
      uvOptions: (signal, logFile) => this.uvOptions(signal, logFile),
      setCommandEnvironmentCache: value => { this.commandEnvironmentCache = { at: Date.now(), value: structuredClone(value) } },
      installing: (op, step, changes) => this.installing(op, step, changes),
      save: op => this.save(op),
      saveInstallTarget: (entry, root) => this.saveInstallTarget(entry, root),
      cleanupDerivedRuntimePaths: (operationId, keepBackup) => this.cleanupDerivedRuntimePaths(operationId, keepBackup),
      catalog: operationId => this.catalog(operationId),
      probe: (attempts, interval, signal) => this.probe(attempts, interval, signal),
      probeUntil: (expected, signal) => this.probeUntil(expected, signal),
    }, operation, operationTrace, suppliedCatalog)
  }

  private async catalog(operationId: string): Promise<ChrysCatalog> {
    if (!this.options.gateway.call) throw new Error('iCode catalog gateway is unavailable')
    const value = await this.options.gateway.call('chrys-release-catalog', { action: 'catalog' }, operationId)
    return checkedChrysCatalog(value)
  }

  private async probe(attempts = 1, interval = 0, signal?: AbortSignal): Promise<string | undefined> {
    this.versionError = undefined
    const runtimeInstallDir = this.isolationMode === 'home' ? this.hostPyappInstallDir() : undefined
    for (let attempt = 0; attempt < attempts; attempt++) {
      signal?.throwIfAborted()
      try {
        if (this.installMethod === 'managed-runtime') {
          if (!this.boundProbe) throw new Error('Managed runtime owner contract is unavailable')
          return await this.boundProbe()
        }
        const result = this.installMethod === 'external' || this.installMethod === 'uv'
          ? await runChrysCommand(this.binary, ['--version'], { timeoutMs: 5_000, signal, ...(this.runtimeRoot ? { env: this.runtimeEnvironment() } : {}) })
          : await probeChrysVersion(this.binary, this.runtimeRoot, { timeoutMs: 5_000, signal, isolation: this.isolationMode, ...(runtimeInstallDir ? { runtimeInstallDir } : {}), platform: this.options.platform })
        const version = result.code === 0 ? result.output.match(/\b(?:v)?(\d+\.\d+\.\d+)\b/)?.[1] : undefined
        if (version) { this.versionError = undefined; return version }
        this.versionError = `iCode version probe failed: exit ${result.code}, no valid version returned${probeDetail(result.output)}`
      } catch (error) {
        this.versionError = `iCode version probe failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2048)
      }
      signal?.throwIfAborted()
      if (attempt + 1 < attempts) await delay(interval, undefined, { signal })
    }
  }

  private async probeUntil(expected: string, signal?: AbortSignal): Promise<string | undefined> {
    const deadline = Date.now() + (this.options.verifyTimeoutMs ?? 20_000)
    let actual: string | undefined
    while (Date.now() <= deadline) {
      signal?.throwIfAborted()
      actual = await this.probe(1, 0, signal)
      signal?.throwIfAborted()
      if (actual === expected) return actual
      await delay(500, undefined, { signal })
    }
    return actual
  }

  private async launcherDigest(): Promise<string | undefined> {
    try { return await sha256File(this.binary) } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      throw error
    }
  }
}
