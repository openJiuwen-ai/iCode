// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { removeContainedPath } from '@icode-teams/plugin-sdk/node/permissions'
import { orderedLockDirectories, sameHostPath } from './installation-path.js'
import { appendFile, chmod, copyFile, lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { checkedChrysArtifactUrl, legacyReinstall, type ChrysCatalog, type ChrysCommandEnvironment, type ChrysPlatform, type ChrysProcessBlocker, type ChrysUpgradeOperation, type UpgradeStep, type UpgradeResult } from '../shared/chrys.js'
import { acquireChrysLock, maintenanceFailure } from './operation-lock.js'
import { extractInstaller, installRuntimeAndSwap, publishChrysLauncher, replaceChrysLauncher, stageChrysLauncher } from './offline-installer.js'
import { chrysEnvironment, removeWithTransientLockRetry, runChrysCommand, sha256File, type ChrysCommandOptions, type ChrysIsolationMode, type TraceOperation, type TraceRunner } from './runtime-command.js'
import { boundIdleWaitBlockers, cacheWarning, clearOrphanedRuntimePaths, readRecoveryCheckpoint, derivedRuntimePaths, OperationSaveError, readInstallTarget, restoreInstallTarget } from './runtime-storage.js'
import { uvEntryFor, invalidateUvToolEntries, restoreUvToolInstallation, uvToolEntries, uvToolUninstall, type UvToolOptions } from './uv-legacy-tool.js'
import { captureInstallationProof, directoryIdentity, optionalLauncherIdentity, InstallationCheckError, installationIssue, verifyInstallationProof, launcherHash, assertSafeDirectoryMutation, verifyLauncherBackup, verifyLauncherTarget } from './installation-verification.js'
import { windowsLauncherInUse } from './process-control.js'
import { upgradeErrorMessage } from './upgrade-error.js'

export async function checkIcodeStartup(entry: string, options: Pick<ChrysCommandOptions, 'signal' | 'logFile' | 'env'>, label: string) {
  const { code } = await runChrysCommand(entry, ['--help'], { ...options, timeoutMs: 15_000 })
  if (code !== 0) throw new InstallationCheckError('startup-failed', label + ' startup check failed (' + code + ')', '请检查安装状态。')
}

export type InstallMethod = 'pyapp' | 'external' | 'teams-legacy' | 'managed-runtime' | 'uv' | 'none'

export interface UpgradeExecutionContext {
  completion: { result?: UpgradeResult; released: boolean }
  readonly dataDir: string
  readonly platform: ChrysPlatform
  readonly nodePlatform: NodeJS.Platform
  readonly trace?: TraceRunner
  readonly idlePollMs?: number
  readonly idleTimeoutMs?: number
  readonly installTimeoutMs?: number
  readonly verifyStartup?: boolean
  readonly signal: AbortSignal
  cancellationRequested(): boolean
  controlBusy(): boolean
  beginInstallation(): void
  readonly processBlockers: (polling?: boolean) => Promise<ChrysProcessBlocker[]>
  readonly selectInstalledEntry?: (entry: string, version: string) => Promise<void>
  readonly retireConnections?: (entries: string[]) => Promise<void>
  readonly downloadArtifact: (url: string, destination: string, signal: AbortSignal, archiveOrigin?: string) => Promise<{ size: number }>
  readonly history: ReadonlyMap<string, ChrysUpgradeOperation>
  readonly recovery?: ChrysUpgradeOperation
  getBinary(): string
  setBinary(value: string): void
  getRuntimeRoot(): string | undefined
  setRuntimeRoot(value: string | undefined): void
  getIsolationMode(): ChrysIsolationMode
  setIsolationMode(value: ChrysIsolationMode): void
  getInstallMethod(): InstallMethod
  setInstallMethod(value: InstallMethod): void
  setRuntimePrefix(value: string | undefined): void
  setManageable(value: boolean): void
  getAdoptedVersion(): string | undefined
  getDataPaths(): { config: string; sessionRoot: string } | undefined
  isolatedRoot(): string | undefined
  defaultLauncherPath(): string
  managesUserCommand(): boolean
  writeCommandEnvironment(): Promise<ChrysCommandEnvironment>
  uvOptions(signal?: AbortSignal, logFile?: string): UvToolOptions
  setCommandEnvironmentCache(value: ChrysCommandEnvironment): void
  installing(operation: ChrysUpgradeOperation, step: UpgradeStep, changes: Partial<ChrysUpgradeOperation>): Promise<void>
  save(operation: ChrysUpgradeOperation): Promise<void>
  saveInstallTarget(entry: string, root?: string): Promise<void>
  cleanupDerivedRuntimePaths(operationId: string, keepBackup: boolean): Promise<string | undefined>
  catalog(operationId: string): Promise<ChrysCatalog>
  probe(attempts?: number, interval?: number, signal?: AbortSignal): Promise<string | undefined>
  probeUntil(expected: string, signal?: AbortSignal): Promise<string | undefined>
}

function outcome(ctx: UpgradeExecutionContext, operation: ChrysUpgradeOperation, result: UpgradeResult, error?: string, changes?: Partial<ChrysUpgradeOperation>) {
  ctx.completion.result = result
  Object.assign(operation, changes, { error: error?.slice(0, 2048) })
}

export async function executeChrysUpgrade(
  ctx: UpgradeExecutionContext,
  operation: ChrysUpgradeOperation,
  operationTrace?: TraceOperation,
  suppliedCatalog?: ChrysCatalog,
): Promise<void> {
  const previousRoot = ctx.getRuntimeRoot()
  const { recovery } = ctx
  const reinstall = recovery && legacyReinstall(recovery)
  let cleanupComplete = true
  let installationStarted = false
  const previousIsolation = ctx.getIsolationMode()
  const keepsPreviousRoot = previousRoot !== undefined
  const recordBefore = await readInstallTarget(ctx.dataDir)
  let work: string
  try {
    await mkdir(ctx.dataDir || tmpdir(), { recursive: true })
    work = join(ctx.dataDir || tmpdir(), `chrys-upgrade-${operation.id}`)
    await mkdir(work)
  } catch (error) {
    outcome(ctx, operation, 'failed', upgradeErrorMessage(error), { issue: installationIssue(error, operation.step ?? 'prepare') })
    ctx.completion.released = true
    return
  }
  const logFile = join(ctx.dataDir, 'diagnostics', `${operation.id}.log`)
  const previous = join(work, process.platform === 'win32' ? 'previous-chrys.exe' : 'previous-chrys')

  const perform = async (trace?: TraceOperation) => {
    const signal = ctx.signal
    let installedOfflineLauncher = false
    let stagedLauncher: string | undefined
    let uvUninstalled = false
    const crossMethod = operation.previousMethod === 'uv'
    const offlineTarget = crossMethod ? ctx.defaultLauncherPath() : ctx.getBinary()
    let runtimeReplaced = false
    let originalProof: ChrysUpgradeOperation['proof']
    let verifyUnchangedUv: (() => Promise<void>) | undefined
    const stagedRuntime = derivedRuntimePaths(ctx.getRuntimeRoot(), operation.id)
    const installOptions = { cwd: work, timeoutMs: ctx.installTimeoutMs ?? 5 * 60_000, logFile, signal, trace: ctx.trace }
    const checkStartup = async (entry: string, label: string) => {
      if (ctx.verifyStartup === false) return
      const root = ctx.getRuntimeRoot()
      await checkIcodeStartup(entry, { signal, logFile, env: root ? chrysEnvironment(root) : undefined }, label)
    }
    const verify = async (version: string, step: 'verify' | 'restore') => {
      const target = operation.recoveryTarget!
      const restoring = step === 'restore'
      const label = restoring ? 'iCode recovery' : 'iCode'
      const proof = await captureInstallationProof({ entry: ctx.getBinary(), root: ctx.getRuntimeRoot(), dataPaths: ctx.getDataPaths(), dataOperationId: target.dataOperationId!, version, effect: restoring ? 'previous-restored' : 'target-verified' })
      await ctx.installing(operation, step, { proof, resultEntry: proof.entry, recoveryTarget: { ...target, entry: proof.entry, identity: { directory: proof.directory, launcher: proof.launcher } } })
      if (restoring && crossMethod) await ctx.selectInstalledEntry?.(proof.entry, version)
      const actual = await ctx.probeUntil(version, signal)
      if (actual !== version) throw new InstallationCheckError(actual ? 'version-mismatch' : 'version-unknown', `${label} version mismatch: expected ${version}, got ${actual ?? 'unknown'}`, '请核对安装版本。')
      await checkStartup(proof.entry, label)
      await verifyInstallationProof(proof)
      signal.throwIfAborted()
      return { actualVersion: actual, resultEntry: proof.entry, launcherSha256: launcherHash(proof.launcher) }
    }
    const finish = async (actual: string) => {
      if (ctx.managesUserCommand()) {
        try {
          const environment = await ctx.writeCommandEnvironment()
          ctx.setCommandEnvironmentCache(environment)
          trace?.event('chrys.command_environment.configured', { state: 'ready' })
        } catch (error) {
          const detail = upgradeErrorMessage(error)
          ctx.setCommandEnvironmentCache({ state: 'failed', directory: dirname(ctx.getBinary()), error: detail })
          outcome(ctx, operation, 'failed', `Command environment configuration failed: ${detail}`, { actualVersion: actual, issue: { code: 'command-environment', step: 'verify', message: '终端命令配置未完成', guidance: '执行“配置命令环境”，或按启动指引中的完整程序路径启动，无需重新安装。' } })
          trace?.result({ outcome: 'command-environment-failed', actualVersion: actual })
          return
        }
      }
      outcome(ctx, operation, 'completed', undefined, { actualVersion: actual, recoveryPath: undefined, issue: undefined })
    }
    try {
      signal.throwIfAborted()
      const selectedEntry = resolve(ctx.getBinary())
      const selectedVersion = ctx.getAdoptedVersion()
      const selectedDataPaths = ctx.getDataPaths()
      const uvBefore = crossMethod ? uvEntryFor(await uvToolEntries(ctx.uvOptions(signal, logFile)), selectedEntry) : undefined
      if (crossMethod && (!uvBefore?.version || !uvBefore.environment)) throw new Error('Selected iCode is not present with a verified version in uv tool inventory; refusing migration')
      const selectedTarget = crossMethod ? await realpath(selectedEntry) : undefined
      const current = await ctx.probe(3, 500, signal)
      if (current && current.localeCompare(operation.toVersion, undefined, { numeric: true }) > 0) throw new InstallationCheckError('newer-installed', '当前版本已高于目标版本，请选择更新版本', '无需降级，请重新检查更新。')
      const canReuseTarget = async () => {
        if (operation.repair || reinstall || crossMethod || current !== operation.toVersion) return false
        try { await checkStartup(selectedEntry, 'iCode'); return true }
        catch (error) {
          signal.throwIfAborted()
          await appendFile(logFile, '\n继续升级：启动检查失败，按修复流程重新安装。' + upgradeErrorMessage(error) + '\n', { mode: 0o600, flush: true })
          trace?.event('chrys.upgrade.reinstall_required', { reason: 'startup-failed' })
          return false
        }
      }
      if (await canReuseTarget()) {
        const proof = await captureInstallationProof({ entry: selectedEntry, root: ctx.getRuntimeRoot(), dataPaths: selectedDataPaths, dataOperationId: operation.id, version: current, effect: 'target-verified' })
        await ctx.installing(operation, 'verify', { actualVersion: current, installationEffect: 'target-verified', proof, resultEntry: selectedEntry })
        await finish(operation.toVersion)
        return
      }
      if (crossMethod && (!current || current !== uvBefore!.version || selectedVersion !== undefined && current !== selectedVersion))
        throw new Error('uv iCode changed before migration; refresh the selected installation before retrying')
      operation.proof = await captureInstallationProof({ entry: selectedEntry, root: ctx.getRuntimeRoot(), dataPaths: selectedDataPaths, dataOperationId: operation.id, version: current ?? selectedVersion, effect: 'unchanged', preparationOnly: true })
      const launcherBefore = launcherHash(operation.proof.launcher)
      const initialProof = operation.proof
      await ctx.save(operation)
      const assertUvUnchanged = async () => {
        await verifyLauncherTarget(initialProof)
        const currentUv = uvEntryFor(await uvToolEntries(ctx.uvOptions(signal, logFile)), selectedEntry)
        if (!currentUv || currentUv.version !== uvBefore!.version || !sameHostPath(currentUv.environment, uvBefore!.environment)
          || !sameHostPath(ctx.getBinary(), selectedEntry) || ctx.getInstallMethod() !== 'uv'
          || !sameHostPath(ctx.getRuntimeRoot(), previousRoot) || ctx.getIsolationMode() !== previousIsolation
          || !sameHostPath(ctx.getDataPaths()?.config, selectedDataPaths?.config)
          || !sameHostPath(ctx.getDataPaths()?.sessionRoot, selectedDataPaths?.sessionRoot)
          || await realpath(selectedEntry) !== selectedTarget
          || await ctx.probe(1, 0, signal) !== uvBefore!.version)
          throw new Error('uv iCode changed during preparation; refresh the selected installation before retrying')
        const target = ctx.defaultLauncherPath()
        if (!sameHostPath(resolve(target), selectedEntry)) {
          try { await lstat(target); throw new Error('iCode default installation path is occupied; refusing to replace another installation') }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
      }
      if (crossMethod) verifyUnchangedUv = assertUvUnchanged
      signal.throwIfAborted()
      const fromVersion = current ?? ctx.getAdoptedVersion()
      if (fromVersion) operation.fromVersion = fromVersion
      const catalog = suppliedCatalog ?? await ctx.catalog(operation.id)
      signal.throwIfAborted()
      const release = catalog.releases.find(value => value.version === operation.toVersion)
      const artifact = release?.artifacts.find(value => value.platform === ctx.platform)
      if (!artifact) throw new InstallationCheckError('package-unavailable', '此版本暂无适用于当前系统的安装包', '请选择其他版本。')
      operation.artifact = { id: artifact.id, platform: artifact.platform, sha256: artifact.sha256, size: artifact.size }
      Object.assign(operation, { step: 'download', resultEntry: selectedEntry, launcherSha256: launcherBefore }); trace?.event('chrys.upgrade.downloading', { platform: ctx.platform })
      const archive = join(work, artifact.fileName)
      if (!artifact.url) throw new InstallationCheckError('package-unavailable', '此版本缺少安装包下载地址', '请选择其他版本。')
      const url = checkedChrysArtifactUrl(artifact.url, catalog.archiveOrigin)
      const metadata = await ctx.downloadArtifact(url.href, archive, signal, catalog.archiveOrigin)
      signal.throwIfAborted()
      if (metadata.size !== artifact.size || await sha256File(archive) !== artifact.sha256) throw new InstallationCheckError('package-invalid', 'iCode artifact checksum mismatch', '重新下载安装包；校验失败的文件不会执行。')
      trace?.event('chrys.upgrade.verified', { sha256: artifact.sha256 })
      const installer = await extractInstaller(archive, join(work, 'extract'), ctx.nodePlatform, logFile, signal, ctx.trace)
      signal.throwIfAborted()

      if (stagedRuntime.runtimeRoot) await assertSafeDirectoryMutation(selectedDataPaths, [stagedRuntime.staging, stagedRuntime.runtime, stagedRuntime.backup])
      const assertNoNewSessions = async () => {
        if ((await ctx.processBlockers()).length) throw new InstallationCheckError('session-reopened', '安装期间有新会话打开', '退出新会话后重新检查。')
      }
      await waitForIdleSessions(ctx, operation, signal)
      if (crossMethod) await assertUvUnchanged()
      try { await ctx.retireConnections?.([...new Set([operation.installationEntry!, selectedEntry, offlineTarget])]) }
      catch (error) {
        if (error instanceof InstallationCheckError) throw error
        operation.connectionWarning = upgradeErrorMessage(error)
      }
      signal.throwIfAborted()
      if (ctx.nodePlatform === 'win32' && current && !crossMethod) {
        for (let attempt = 0; await windowsLauncherInUse(selectedEntry); attempt++) {
          if (attempt >= 2) throw new InstallationCheckError('file-busy', '启动文件正在使用', '关闭正在使用该文件的程序后重新检查。', undefined, selectedEntry)
          await delay(500, undefined, { signal })
        }
      }
      signal.throwIfAborted()
      while (ctx.controlBusy() || (await ctx.processBlockers()).length) {
        await waitForIdleSessions(ctx, operation, signal)
      }
      signal.throwIfAborted()
      if (crossMethod) await assertUvUnchanged()
      else await verifyInstallationProof(initialProof)
      if (reinstall) await readRecoveryCheckpoint(ctx.dataDir, operation.recoveryTarget, ctx.history)
      if (!crossMethod && initialProof.launcher) {
        await copyFile(selectedEntry, previous)
        if (ctx.nodePlatform !== 'win32') await chmod(previous, 0o755)
        operation.recoveryPath = previous
      }
      signal.throwIfAborted()
      originalProof = { ...initialProof, preparationOnly: undefined }
      ctx.beginInstallation()
      stagedLauncher = await stageChrysLauncher(installer, offlineTarget, ctx.nodePlatform)
      signal.throwIfAborted()
      installationStarted = true
      await ctx.installing(operation, 'install', { installationEffect: 'unverified', proof: undefined, recoveryTarget: { entry: offlineTarget, root: ctx.getRuntimeRoot(), dataPaths: ctx.getDataPaths(), dataOperationId: operation.id, identity: crossMethod ? { directory: await directoryIdentity(dirname(offlineTarget)), launcher: await optionalLauncherIdentity(offlineTarget) } : { directory: originalProof.directory, launcher: originalProof.launcher } } }); trace?.event('chrys.upgrade.installing')
      signal.throwIfAborted()
      await installRuntimeAndSwap(installer, operation.toVersion, stagedRuntime, {
        ...installOptions, dataPaths: selectedDataPaths,
        beforeSwap: async () => {
          await assertNoNewSessions()
          if (!crossMethod) await verifyInstallationProof(initialProof)
        },
      })
      signal.throwIfAborted()
      runtimeReplaced = Boolean(stagedRuntime.runtimeRoot)
      if (crossMethod) {
        await assertUvUnchanged()
        await assertNoNewSessions()
        await ctx.installing(operation, 'remove', {}); signal.throwIfAborted(); trace?.event('chrys.upgrade.uninstalling_previous', { from: operation.previousMethod, to: 'offline' })
        if (keepsPreviousRoot) await ctx.saveInstallTarget(offlineTarget, previousRoot)
        const removed = await uvToolUninstall(ctx.uvOptions(signal, logFile))
        if (removed.code !== 0) {
          if (keepsPreviousRoot) await restoreInstallTarget(ctx.dataDir, ctx.nodePlatform, recordBefore)
          throw new InstallationCheckError('uninstall-failed', `uv tool uninstall failed (${removed.code}): ${removed.output.slice(0, 200)}`, '请检查原安装及文件权限。')
        }
        invalidateUvToolEntries()
        uvUninstalled = true
        ctx.setBinary(ctx.defaultLauncherPath())
        ctx.setInstallMethod('pyapp')
      }
      await publishChrysLauncher(stagedLauncher, ctx.getBinary())
      operation.resultEntry = ctx.getBinary()
      stagedLauncher = undefined
      installedOfflineLauncher = true
      ctx.setIsolationMode('full')
      if (crossMethod || keepsPreviousRoot) await ctx.saveInstallTarget(ctx.getBinary(), ctx.getRuntimeRoot())
      const verified = await verify(operation.toVersion, 'verify')
      if (crossMethod) await ctx.selectInstalledEntry?.(verified.resultEntry, verified.actualVersion)
      await ctx.installing(operation, 'verify', { ...verified, installationEffect: 'target-verified' })
      await finish(verified.actualVersion)
    } catch (error) {
      if (error instanceof OperationSaveError) throw error
      let message = error instanceof InstallationCheckError && !error.cause ? error.message.slice(0, 2048) : upgradeErrorMessage(error)
      if (ctx.cancellationRequested() && operation.installationEffect === 'unchanged') {
        operation.recoveryPath = undefined
        return
      }
      operation.failedStep = operation.step
      operation.issue = installationIssue(error, operation.step ?? 'prepare')
      trace?.event('chrys.upgrade.failed', { phase: operation.failedStep, error: operation.issue.message, issueCode: operation.issue.code })
      if (installationStarted && signal.aborted) {
        operation.error = `${message}; shutdown interrupted installation; inspect the saved operation before recovery`
        operation.failedStep = operation.step
        return
      }
      const replaced = crossMethod ? uvUninstalled : runtimeReplaced || installedOfflineLauncher
      if (installationStarted && !recovery && !replaced && originalProof?.launcher && originalProof.version) {
        try {
          let proof = originalProof
          if (verifyUnchangedUv) {
            await verifyUnchangedUv()
            proof = await captureInstallationProof(originalProof)
            if (proof.launcher !== originalProof.launcher || proof.directory !== originalProof.directory) throw new Error('uv installation identity changed during staging')
          }
          await verifyInstallationProof(proof)
          if (!crossMethod && !stagedRuntime.runtimeRoot && await ctx.probeUntil(originalProof.version, signal) !== originalProof.version) throw new Error('previous iCode version could not be verified')
          outcome(ctx, operation, 'failed', message, { installationEffect: 'unchanged', proof, recoveryTarget: undefined, recoveryPath: undefined })
          trace?.result({ outcome: 'failed', firstFailurePhase: operation.failedStep, installationEffect: 'unchanged' })
          return
        } catch (checkError) {
          if (checkError instanceof InstallationCheckError) operation.issue = installationIssue(checkError, operation.failedStep ?? 'install')
          message = `${message.slice(0, 1000)}; previous installation verification failed: ${String(checkError).slice(0, 900)}`
        }
      }
      const fromVersion = operation.fromVersion
      if (replaced && fromVersion && (crossMethod || operation.recoveryPath)
        && operation.issue.code !== 'target-changed' && operation.issue.code !== 'data-overlap') {
        const target = operation.recoveryTarget
        const expected = operation.proof ?? (target?.identity && { entry: target.entry, ...target.identity })
        await ctx.installing(operation, 'restore', { error: message, proof: undefined })
        trace?.event('chrys.upgrade.restoring', { fromVersion })
        try {
          if (crossMethod) {
            const restored = await restoreUvToolInstallation(fromVersion, ctx.uvOptions(signal, logFile))
            if (restored.code !== 0) throw new InstallationCheckError('installer-failed', `uv recovery install failed (${restored.code})`, '请检查安装日志。')
            invalidateUvToolEntries()
            const entries = await uvToolEntries(ctx.uvOptions(signal, logFile))
            const match = [...entries].find(([, entry]) => entry.version === fromVersion)
            if (!match) throw new Error('uv recovery did not report the previous iCode version')
            ctx.setBinary(match[0])
            ctx.setInstallMethod('uv')
            ctx.setRuntimeRoot(previousRoot ?? ctx.isolatedRoot())
            ctx.setIsolationMode(previousIsolation)
            ctx.setRuntimePrefix(undefined)
          } else {
            if (!expected) throw new InstallationCheckError('evidence-missing', '无法核对需要恢复的安装', '请检查并修复安装。')
            const checkTarget = () => verifyLauncherTarget(expected)
            await checkTarget()
            await verifyLauncherBackup(previous, operation.launcherSha256)
            ctx.setBinary(operation.installationEntry!)
            ctx.setInstallMethod(operation.previousMethod!)
            await installRuntimeAndSwap(previous, fromVersion, stagedRuntime, { ...installOptions, dataPaths: ctx.getDataPaths(), beforeSwap: checkTarget, failureLabel: 'iCode recovery install failed' })
            signal.throwIfAborted()
            await replaceChrysLauncher(previous, ctx.getBinary(), ctx.nodePlatform, checkTarget)
            signal.throwIfAborted()
          }
          ctx.setManageable(true)
          await restoreInstallTarget(ctx.dataDir, ctx.nodePlatform, recordBefore)
          const verified = await verify(fromVersion, 'restore')
          if (!crossMethod) await ctx.selectInstalledEntry?.(verified.resultEntry, fromVersion)
          if (crossMethod && installedOfflineLauncher && !sameHostPath(offlineTarget, operation.installationEntry)) {
            try { await removeWithTransientLockRetry(offlineTarget) }
            catch (cleanupError) { message = `${message.slice(0, 1_000)}; offline launcher cleanup failed: ${(cleanupError instanceof Error ? cleanupError.message : String(cleanupError)).slice(0, 500)}` }
          }
          outcome(ctx, operation, 'rolled-back', message, { ...verified, recoveryPath: undefined, installationEffect: 'previous-restored' })
          return
        } catch (recoveryError) {
          if (recoveryError instanceof OperationSaveError) throw recoveryError
          if (signal.aborted) {
            operation.error = `${message}; shutdown interrupted recovery; inspect the saved operation before recovery`
            operation.failedStep = operation.step
            return
          }
          operation.recoveryIssue = installationIssue(recoveryError, 'restore')
          const systemError = recoveryError as NodeJS.ErrnoException
          const failure = systemError?.code && systemError.syscall ? `${systemError.syscall} failed (${systemError.code})`
            : recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
          message = `${message.slice(0, 1_000)}; ${crossMethod ? 'uv ' : ''}recovery failed: ${failure.slice(0, 1_000)}`
          if (crossMethod && installedOfflineLauncher) message = `${message.slice(0, 1_500)}; the offline installation this upgrade installed is still in place at ${offlineTarget}`
          else if (stagedLauncher) message = `${message.slice(0, 1_500)}; the launcher this switch staged could not be published and is still at ${stagedLauncher}`
        }
      }
      outcome(ctx, operation, 'failed', message, installationStarted ? {} : { recoveryPath: undefined })
      trace?.result({ outcome: 'failed', fromVersion: operation.fromVersion ?? 'uninstalled', toVersion: operation.toVersion, firstFailurePhase: operation.failedStep, error: operation.issue?.message ?? '升级未完成', issueCode: operation.issue?.code ?? 'execution-failed' })
    } finally {
      if (stagedLauncher && (!uvUninstalled || ctx.completion.result === 'rolled-back')) await rm(stagedLauncher, { force: true })
      if (ctx.completion.result || ctx.cancellationRequested()) {
        const note = await ctx.cleanupDerivedRuntimePaths(operation.id, ctx.completion.result === 'failed').catch((cleanupError: unknown) => {
          if (operation.installationEffect !== 'unverified' && !operation.recoveryPath) {
            operation.cleanupWarning = cacheWarning(cleanupError, operation.step ?? 'prepare')
            return
          }
          cleanupComplete = false
          if (ctx.cancellationRequested()) throw cleanupError
          return `runtime directory cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
        })
        if (note) {
          operation.error = `${operation.error ? operation.error.slice(0, 1500) + '; ' : ''}${note}`.slice(0, 2048)
        }
      }
    }
  }

  const releases: Array<() => Promise<void>> = []
  let executionFailed = false, executionError: unknown
  try {
    const destination = recovery?.recoveryTarget?.entry ?? (operation.previousMethod === 'uv' ? ctx.defaultLauncherPath() : ctx.getBinary())
    const lockDirectories = orderedLockDirectories([dirname(ctx.getBinary()), dirname(destination), ...(recovery?.installationEntry ? [dirname(recovery.installationEntry)] : [])])
    for (const directory of lockDirectories) {
      try { await mkdir(directory, { recursive: true }) }
      catch (error) {
        if (['EACCES','EPERM','EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw maintenanceFailure(directory, 'access', error)
        throw error
      }
      releases.push(await acquireChrysLock(join(directory, '.chrys-management.lock')))
    }
    if (recovery) {
      await readRecoveryCheckpoint(ctx.dataDir, operation.recoveryTarget, ctx.history)
      if (recovery.previousMethod === 'uv') {
        invalidateUvToolEntries()
        const uv = uvEntryFor(await uvToolEntries(ctx.uvOptions(ctx.signal, logFile)), resolve(recovery.installationEntry!))
        if (uv && uv.version !== recovery.fromVersion) throw new Error('uv 安装已变化，恢复已停止，请核对当前安装')
        if (uv) { ctx.setBinary(recovery.installationEntry!); ctx.setInstallMethod('uv'); operation.previousMethod = 'uv' }
        else { ctx.setBinary(destination); ctx.setInstallMethod('none'); operation.previousMethod = 'none' }
      } else { ctx.setBinary(destination); ctx.setInstallMethod('none'); operation.previousMethod = 'none' }
      ctx.setManageable(true)
    }
    try { await clearOrphanedRuntimePaths(ctx.getRuntimeRoot(), ctx.history, ctx.getDataPaths()) }
    catch (error) { operation.cleanupWarning = cacheWarning(error, operation.step ?? 'prepare') }
    await perform(operationTrace)
  } catch (error) { executionFailed = true; executionError = error; ctx.completion.result = 'failed' }
  const results = await Promise.allSettled(releases.reverse().map(release => release()))
  const cleanupErrors: unknown[] = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
  if (cleanupErrors.length) operation.cleanupIssue = {
    ...installationIssue(cleanupErrors[0], operation.step ?? 'prepare'), code: 'lock-release',
    message: '未能确认上次升级已解除对安装目录的占用', guidance: '请在实例管理中重新检查。',
  }
  try {
    if (!operation.recoveryPath) {
      await assertSafeDirectoryMutation(ctx.getDataPaths(), [work])
      await removeContainedPath(ctx.dataDir || tmpdir(), work, { force: true })
    }
  } catch (error) {
    try { operation.cleanupWarning = cacheWarning(error, operation.step ?? 'prepare') }
    catch (critical) {
      operation.cleanupIssue ??= { ...installationIssue(critical, operation.step ?? 'prepare'), code: 'work-cleanup',
        message: '升级临时目录未清理完成', guidance: '检查目录权限后重新检查。' }
      cleanupErrors.push(critical)
    }
  }
  ctx.completion.released = cleanupComplete && cleanupErrors.length === 0
  if (cleanupErrors.length) {
    const detail = `iCode maintenance cleanup failed: ${cleanupErrors.map(error => error instanceof Error ? error.message : String(error)).join('; ')}`
    if (executionError instanceof Error) { executionError.message += `; ${detail}`; throw executionError }
    throw new AggregateError([...executionFailed ? [executionError] : [], ...cleanupErrors], detail)
  }
  if (executionFailed) throw executionError
}

async function waitForIdleSessions(
  ctx: UpgradeExecutionContext,
  operation: ChrysUpgradeOperation,
  signal: AbortSignal,
): Promise<void> {
  const waitStartedAt = new Date().toISOString()
  const deadline = Date.now() + (ctx.idleTimeoutMs ?? 24 * 60 * 60_000)
  const runtimeRoot = ctx.getRuntimeRoot()
  const owner = runtimeRoot ? resolve(runtimeRoot, 'home') : homedir()
  let blockerIdentity = ''
  const recordBlockers = (next: ChrysProcessBlocker[]) => {
    const identity = JSON.stringify(next)
    if (identity === blockerIdentity && operation.idleWait) return
    blockerIdentity = identity
    const totalSessions = new Set(next.flatMap(row => row.sessions?.map(session => session.id) ?? [])).size
    operation.idleWait = { owner, startedAt: waitStartedAt, deadline: new Date(deadline).toISOString(), checkedAt: new Date().toISOString(), blockers: boundIdleWaitBlockers(next), totalSessions }
  }
  operation.step = 'wait'
  recordBlockers([])
  recordBlockers(await ctx.processBlockers())
  const idlePollMs = ctx.idlePollMs ?? 1_000
  while (true) {
    signal.throwIfAborted()
    if (Date.now() >= deadline) throw new InstallationCheckError('session-timeout', '等待会话退出已超时', '退出会话后重新检查并继续。')
    const polling = Boolean(operation.idleWait?.blockers.length)
    await delay(idlePollMs, undefined, { signal })
    recordBlockers(await ctx.processBlockers(polling))
    if (!polling && !operation.idleWait?.blockers.length && !ctx.controlBusy()) break
  }
  operation.idleWait = undefined
  if (operation.control?.kind === 'terminate') operation.control = undefined
}
