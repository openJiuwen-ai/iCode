// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { chmod, copyFile, cp, link, lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { atomicRemoveIfPresent, atomicRemoveTree, atomicRename } from '../../../shared/atomic-file/atomic-file.js'
import type { ClientInstallPlatform } from '../../../../engineering/release/contracts/client-install.js'
import { isClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { productVersionState } from '../../../../engineering/release/contracts/product-release.js'
import { acquireFileLock } from '../../../shared/file-lock/file-lock.js'
import type { InstallationPermit, InstallationTarget, InstallationTransaction } from '../contracts/installation.js'
import { installationTerminal } from '../contracts/installation.js'
import { beginFullRepair, checkedInstallationTarget, commitInstallationJson, installationDirectory, installationPathPresent, installationStageDirectory, readInstallationOwner, InvalidInstallationJournalError, readInstallationTransaction, removeInstallationFile, removeInstallationFileIfPresent, sameInstallationTarget, withInstallationIntent } from './installation-state.js'
import { UpdateDownloads } from './update-downloads.js'
import { ClientDownloadCapabilityError, ClientDownloadInterruptedError } from '../contracts/client-updates.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { loadInstallation } from '../../installation/src/management/installation.js'
import { assertClientPortsStopped, executeManagement, installationServices } from '../../installation/src/management/execute.js'
import { readPlatformInventory, stagePlatformRelease, verifyPlatformComponent, writePlatformInventory } from '../../installation/src/platform-component-store.js'
import { installPlanPlugins } from '../../installation/src/install-plan-plugins.js'
import { installArtifactRelease, releaseInstallArtifact } from '../../installation/src/install-plan.js'
import { assertNodeSupervisorProgram, deduplicateStagedRuntimeNode, installerJobActive, launchInstaller, pinInstaller, secureInstallerDirectory, verifyPinnedInstaller, retireFullInstallerJob, retireAbandonedFullInstallerJobs, retireInstallerTask } from '../../installation/src/installer-executor.js'
import { parseClientEnvironment } from '../../application/src/bound-installation.js'
import { captureInstallationAssets, publishInstallationAssets } from '../../installation/src/installation-assets.js'
import { checkUiHostCompatibility } from '../../../../engineering/release/contracts/ui-api.js'
import { checkClientHostContractCompatibility } from '../../../../engineering/release/contracts/client-host-contracts.js'
import { observeLocal } from '../../../../observability/telemetry/src/observe-local.js'
import { checkBinding, type InstallationBinding } from '../../installation/src/management/installation.js'
import { downloadInstallPlan, prepareInstall, readInstallPlan, resolveReinstallPlan } from '../../installation/src/client-install.js'
import { finalizeClientReinstall, prepareClientReinstallCopy, previewClientReinstall } from '../../application/src/reinstall-state.js'
import { activateFullInstallationAssets, prepareFullInstallationAssets, restoreFullInstallationAssets, stopFullInstallationServices } from '../../installation/src/full-installation-assets.js'
import { darwinRunnerBinary } from '../../installation/src/installer-material.js'
import { checkDarwinKernel } from '../../installation/src/management/darwin-processes.js'
import { retireInstallationPayloads } from '../../installation/src/installation-retention.js'
import { stageClientRuntime } from '../../installation/src/runtime-staging.js'
import { ARTIFACT_ENVELOPE_FILE } from '../../../shared/installation/artifact-envelope.js'
import { windowsBootProbe, clearDrainedWindowsReceipts, readSupervisorProgram, setSupervisorProgram, shutdownNodeSupervisor, type SupervisorProgram } from '../../installation/src/management/node-supervisor.js'

const exec = promisify(execFile)
const present = installationPathPresent
const RELEASE_STAGE_CONCURRENCY = process.platform === 'win32' ? 2 : 6

async function runBounded<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  if (!items.length) return
  let next = 0
  let failed: unknown
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failed === undefined) {
      const index = next++
      if (index >= items.length) return
      try { await work(items[index]!) }
      catch (error) {
        if (failed === undefined) failed = error
        return
      }
    }
  }))
  if (failed !== undefined) throw failed
}

export async function requiresLegacyClientInstaller(root: string): Promise<boolean> {
  const dispatcher = join(root, 'app/dist/deploy/platform-command.js')
  try {
    const content = await readFile(dispatcher, 'utf8')
    return !content.includes(ARTIFACT_ENVELOPE_FILE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

class CandidateCoreExitedError extends Error {}

export class ClientInstaller {
  constructor(private readonly root: string) {}
  private data() { return join(this.root, 'state') }
  private directory(id: string) { return installationDirectory(this.root, id) }
  private save(record: InstallationTransaction) { return commitInstallationJson(join(this.directory(record.target.id), 'record.json'), record) }
  private stageDirectory(id: string) { return installationStageDirectory(this.root, id) }
  private freshTargetPorts(profile: InstallationBinding['profile']) {
    const defaults = profile === 'test' ? { core: 46831, daemon: 46832, ui: 46833 } : { core: 45831, daemon: 45832, ui: 45833 }
    const parse = (raw: string | undefined, fallback: number, name: string) => {
      if (raw === undefined || raw === '') return fallback
      if (!/^\d+$/.test(raw)) throw new Error(`invalid ${name} port: ${raw}`)
      const value = Number(raw)
      if (value < 1 || value > 65535) throw new Error(`invalid ${name} port: ${raw}`)
      return value
    }
    return {
      core: parse(process.env.ICODE_CORE_PORT, defaults.core, 'core'),
      daemon: parse(process.env.ICODE_DAEMON_PORT, defaults.daemon, 'daemon'),
      ui: parse(process.env.ICODE_UI_PORT, defaults.ui, 'ui'),
    }
  }
  private async bound() {
    const environment = parseClientEnvironment(await readFile(join(this.data(), 'client.env'), 'utf8'))
    const installation = await loadInstallation(this.root, environment.ICODE_PROFILE)
    return { environment, installation }
  }
  private async selected(id: string) {
    const { current } = JSON.parse(await readFile(join(this.data(), 'client-update.json'), 'utf8')) as { current?: { target?: { id?: string } } }
    if (current?.target?.id !== id) throw new Error('installation target was superseded before execution')
  }
  async bootstrap(planFile: string, server: string, runtime: string, binding: InstallationBinding, migrateServiceManager = false) {
    checkBinding(binding)
    if (binding.root !== this.root || binding.platform !== process.platform) throw new Error('bootstrap binding differs from this device')
    if (migrateServiceManager && binding.serviceManager !== 'node') throw new Error('service-manager migration requires a Node supervisor target')
    if (migrateServiceManager && binding.platform === 'win32') throw new Error('Windows service-manager migration is not supported')
    if (resolve(this.root) !== this.root || dirname(this.root) === this.root || this.root === homedir()
      || process.platform === 'win32' && [process.env.ProgramData, process.env.SystemRoot].some(path => path?.toLowerCase() === this.root.toLowerCase())) throw new Error('refusing unsafe installation root')
    const hasExistingBinding = await present(join(this.data(), 'client-management.json'))
    const hasExistingEnv = await present(join(this.data(), 'client.env'))
    if (!hasExistingBinding && !hasExistingEnv) {
      await assertClientPortsStopped(this.root, this.freshTargetPorts(binding.profile), 'fresh installation target ports are already in use', { observe: false })
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (await realpath(this.root) !== this.root) throw new Error('installation root must be canonical')
    await mkdir(this.data(), { recursive: true, mode: 0o700 })
    await this.yieldToFullRepair()
    await secureInstallerDirectory(this.root, binding.owner)
    await resolveReinstallPlan(planFile, this.root, server, prepareClientReinstallCopy, binding)
    const plan = await readInstallPlan(planFile, binding.profile)
    const releases = plan.artifacts.filter(item => item.type !== 'runtime').map(item => installArtifactRelease(item.type === 'platform' ? { ...item, publisher: 'icode-teams-official' } : item))
    const executor = releases.find(item => item.componentId === 'client-installer')
    if (!executor) throw new Error('full installation requires a verified Installer')
    const id = sha256(Buffer.from(JSON.stringify({ planId: plan.planId, localAuthorization: randomUUID() })))
    const directory = this.directory(id), downloads = join(directory, 'downloads')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await downloadInstallPlan(plan, downloads)
    const runtimeNodeRel = process.platform === 'win32' ? 'node.exe' : 'bin/node'
    const runtimeNode = join(runtime, runtimeNodeRel)
    if (sha256(await readFile(runtimeNode)) !== sha256(await readFile(process.execPath))) throw new Error('bootstrap runtime differs from the verified running runtime')
    const stagedRuntime = join(directory, 'runtime')
    await stageClientRuntime(runtime, stagedRuntime)
    const stagedRuntimeNode = join(stagedRuntime, runtimeNodeRel)
    const pinned = await pinInstaller(this.root, executor, executor.artifact, undefined, {
      repair: true,
      artifactFile: join(downloads, executor.sha256),
      serviceManager: binding.serviceManager,
      nodeSource: stagedRuntimeNode,
    })
    await deduplicateStagedRuntimeNode(this.root, stagedRuntimeNode, pinned.node, binding.serviceManager)
    if (binding.platform === 'darwin' && binding.serviceManager === 'node') await checkDarwinKernel(join(pinned.directory, darwinRunnerBinary()))
    const target: InstallationTarget = { id, revision: 1, nodeId: 'local-bootstrap', releases, executor, ...(plan.productRelease ? { productRelease: plan.productRelease } : {}),
      artifactUrls: Object.fromEntries(releases.map(release => [release.sha256, release.artifact])) }
    checkedInstallationTarget(target, target.nodeId, true)
    const record: InstallationTransaction = { schema: 1, root: this.root, platform: `${process.platform}-${process.arch}`, target,
      executor: { sha256: pinned.sha256, nodeSha256: pinned.nodeSha256 }, phase: 'prepared', bootstrap: { plan, server, binding, ...(migrateServiceManager ? { migrateServiceManager } : {}),
        environment: Object.fromEntries(['ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_UI_PORT', 'ICODE_INSTALL_INSTANCE', 'ICODE_BUSINESS_URL'].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]])) } }
    await this.save(record)
    await launchInstaller(this.root, id, 'full', record.executor, binding)
    const deadline = Date.now() + 10 * 60_000
    while (Date.now() < deadline) {
      const current = await readInstallationTransaction(this.root, id)
      if (current && installationTerminal(current.phase)) {
        if (current.cleanupError) throw new Error(`installation cleanup needs recovery: ${current.cleanupError}`)
        if (current.phase === 'repair-required') {
          const detail = [current.error, current.recoveryError && current.recoveryError !== current.error ? `recovery failed: ${current.recoveryError}` : undefined].filter(Boolean).join('\n')
          throw new Error(detail || 'full installation requires repair')
        }
        if (!await present(join(this.root, 'installation/full-repair.json')) && (await readInstallationOwner(this.root))?.target.id !== id) {
          if (current.phase !== 'applied') throw new Error(current.error ?? current.recoveryError ?? 'full installation failed')
          return current
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    throw new Error('full installation has not reached a terminal result; inspect its durable transaction')
  }
  private async yieldToFullRepair(id?: string) {
    let previous: InstallationTransaction | undefined
    try { previous = await readInstallationOwner(this.root) }
    catch (error) {
      if (!(error instanceof InvalidInstallationJournalError)) throw error
      const archive = join(this.root, 'installation/damaged-journals', randomUUID())
      await mkdir(archive, { recursive: true, mode: 0o700 })
      const bytes = await readFile(join(this.root, 'installation/owner.json'))
      await cp(join(this.root, 'installation/owner.json'), join(archive, 'owner.json'), { errorOnExist: true })
      let owner: { id?: string } | undefined
      try { owner = JSON.parse(bytes.toString()) } catch (parseError) { if (!(parseError instanceof SyntaxError)) throw parseError }
      if (owner?.id && /^[a-f0-9]{64}$/.test(owner.id)) {
        const file = join(this.directory(owner.id), 'record.json')
        if (await present(file)) await cp(file, join(archive, 'record.json'), { errorOnExist: true })
      }
      return { damaged: true }
    }
    if (!previous || previous.target.id === id) return { previous }
    await commitInstallationJson(join(this.root, 'installation/repair.request'), { id: previous.target.id })
    const deadline = Date.now() + 120_000
    while (await installerJobActive(this.root, previous.target.id, previous.executor, previous.bootstrap?.binding)) {
      if (Date.now() >= deadline) throw new Error('the previous Installer still owns this device')
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    return { previous }
  }
  async prepare(target: InstallationTarget) {
    const { environment, installation } = await this.bound()
    checkedInstallationTarget(target, environment.ICODE_NODE_ID)
    await mkdir(this.directory(target.id), { recursive: true, mode: 0o700 })
    let failedRecord: InstallationTransaction | undefined
    let prepareError: unknown
    const release = await acquireFileLock(join(this.directory(target.id), 'prepare.lock'))
    try {
      let record = await readInstallationTransaction(this.root, target.id)
      if (record && !sameInstallationTarget(record.target, target)) throw new Error('installation target identity changed')
      if (record && record.phase !== 'preparing') return record
      const transportId = sha256(Buffer.from(JSON.stringify(target.artifactUrls)))
      if (record?.rejectedTransport === transportId) throw new ClientDownloadCapabilityError('download needs a renewed authenticated capability for this exact target')
      if (!record) {
        const installedNode = join(this.root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'bin/node')
        let nodeSource: string | undefined
        try {
          if ((await lstat(installedNode)).isFile() && sha256(await readFile(installedNode)) === sha256(await readFile(process.execPath))) {
            nodeSource = installedNode
          }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        const pinned = await pinInstaller(this.root, target.executor, target.executor && target.artifactUrls[target.executor.sha256], undefined, {
          serviceManager: installation.binding.serviceManager,
          ...(nodeSource ? { nodeSource } : {}),
        })
        record = { schema: 1, root: this.root, platform: `${process.platform}-${process.arch}`, target: structuredClone(target),
          executor: { sha256: pinned.sha256, nodeSha256: pinned.nodeSha256 }, phase: 'preparing' }
      }
      record.target.artifactUrls = structuredClone(target.artifactUrls)
      await this.save(record)
      try {
        const downloads = new UpdateDownloads(this.data())
        const installedDispatcher = join(this.root, 'app/dist/deploy/platform-command.js')
        const legacyClientInstaller = await requiresLegacyClientInstaller(this.root)
        for (const original of target.releases) {
          const transport = { ...original, artifact: target.artifactUrls[original.sha256] }
          const file = await downloads.downloadFile(transport)
          if (isClientPlatformId(original.componentId)) {
            const candidate = await stagePlatformRelease(this.data(), original, await readFile(file), { legacyClientInstaller })
            if (original.componentId === 'client-installer') {
              const check = await exec(process.execPath, [join(candidate.directory, 'deploy/platform-command.js'), this.root, 'client-installer', '--pin'], {
                env: { ...process.env, ICODE_INSTALLER_SHA256: original.sha256 }, timeout: 10_000,
              })
              if (check.stdout.trim() !== original.sha256) throw new Error('candidate installer preflight returned another artifact')
              if (await present(installedDispatcher)) {
                const hostCheck = await exec(process.execPath, [installedDispatcher, this.root, 'client-installer', '--pin'], {
                  env: { ...process.env, ICODE_INSTALLER_SHA256: original.sha256 }, timeout: 10_000,
                })
                if (hostCheck.stdout.trim() !== original.sha256) throw new Error('installed bootstrap dispatcher preflight returned another artifact')
              }
            }
          }
        }
        record.phase = 'prepared'; delete record.error
        delete record.rejectedTransport
        await this.save(record)
      } catch (error) {
        record.error = error instanceof Error ? error.message : String(error)
        if (error instanceof ClientDownloadCapabilityError) record.rejectedTransport = transportId
        if (!(error instanceof ClientDownloadInterruptedError) && !(error instanceof ClientDownloadCapabilityError)) record.phase = 'failed'
        await this.save(record)
        if (record.phase === 'failed') {
          failedRecord = record
          prepareError = error
        } else {
          throw error
        }
      }
      if (!failedRecord) return record
    } finally { await release() }
    try {
      await this.retireTerminalPayloads(failedRecord!)
    } catch (cleanupError) {
      failedRecord!.cleanupError = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      await this.save(failedRecord!)
      throw new AggregateError([prepareError, cleanupError], failedRecord!.error ?? 'installation preparation and cleanup failed')
    }
    throw prepareError
  }
  async cancel(id: string, reason: string, options: { retirePayloads?: boolean } = {}) {
    let cancelledRecord: InstallationTransaction | undefined
    const release = await acquireFileLock(join(this.directory(id), 'prepare.lock'))
    try {
      const record = await readInstallationTransaction(this.root, id)
      if (!record || !['preparing', 'prepared'].includes(record.phase)) return
      record.phase = 'cancelled'; record.error = reason.slice(0, 4096)
      await this.save(record)
      cancelledRecord = record
    } finally { await release() }
    if (cancelledRecord && options.retirePayloads !== false) {
      await this.retireTerminalPayloads(cancelledRecord)
    }
  }
  async apply(id: string, permit?: InstallationPermit) {
    const request = await readInstallationTransaction(this.root, id)
    if (request?.bootstrap) {
      const binding = checkBinding(request.bootstrap.binding)
      Object.assign(process.env, request.bootstrap.environment, { ICODE_PROFILE: binding.profile })
      await mkdir(dirname(binding.commandPath), { recursive: true })
      const shared = await acquireFileLock(join(dirname(binding.commandPath), '.icode-teams-install.lock'))
      try {
        const inspected = await this.yieldToFullRepair(id)
        await beginFullRepair(this.root, request.bootstrap.plan.planId,
          await previewClientReinstall(this.root, request.bootstrap.server, request.bootstrap.plan.planId), { ...inspected, requestId: id })
        return await this.applyLocked(id, permit)
      } catch (error) {
        const record = await readInstallationTransaction(this.root, id)
        const lease = join(this.root, 'installation/full-repair.json')
        if (record?.phase === 'prepared' && await present(lease)) {
          if (JSON.parse(await readFile(lease, 'utf8')).requestId === id) await removeInstallationFile(lease)
        }
        throw error
      } finally { await shared() }
    }
    return this.applyLocked(id, permit)
  }
  private async applyLocked(id: string, permit?: InstallationPermit) {
    return observeLocal(this.root, 'client.installation.apply', { targetId: id }, async () => {
      const release = await acquireFileLock(join(this.root, 'client-management.lock'))
      try {
        const record = await readInstallationTransaction(this.root, id)
        if (!record) throw new Error('installation transaction is missing')
        if (installationTerminal(record.phase)) return record
        if (record.phase !== 'prepared') return await this.recoverOwned(record)
        if (record.bootstrap) await retireAbandonedFullInstallerJobs(record.bootstrap.binding, id)
        await withInstallationIntent(this.root, async () => {
          if (!record.bootstrap) {
            await this.selected(id)
            const { environment } = await this.bound()
            if (!permit || permit.targetId !== id || permit.revision !== record.target.revision || permit.nodeId !== environment.ICODE_NODE_ID
              || !Number.isFinite(Date.parse(permit.expiresAt)) || Date.parse(permit.expiresAt) < Date.now()) throw new Error('installation execution permit is missing or expired')
          }
          if (!record.bootstrap) {
            const previous = await readInstallationOwner(this.root)
            if (previous && previous.target.id !== id && (!installationTerminal(previous.phase) || previous.phase === 'repair-required')) throw new Error('an unfinished installation must recover before another target can execute')
          }
          await verifyPinnedInstaller(this.root, record.executor)
          await commitInstallationJson(join(this.root, 'installation', 'owner.json'), { id })
          record.permit = permit; record.phase = 'applying'; record.step = 'stopping'
          await this.save(record)
        })
        try { return await this.applyOwned(record) }
        catch (error) {
          const committed = await readInstallationTransaction(this.root, id)
          if (committed?.phase === 'applied') {
            committed.cleanupError = error instanceof Error ? error.message : String(error)
            await this.save(committed)
            throw error
          }
          record.error = error instanceof Error ? error.message : String(error)
          await this.save(record)
          return this.restoreOwned(record)
        }
      } finally { await release() }
    })
  }
  private sameSupervisorProgram(left: SupervisorProgram | undefined, right: SupervisorProgram | undefined) {
    return !!left && !!right && left.sha256 === right.sha256 && left.nodeSha256 === right.nodeSha256
  }
  private async switchSupervisorProgram(binding: InstallationBinding, target: SupervisorProgram, executor: SupervisorProgram = target) {
    if (binding.serviceManager !== 'node') return
    const current = await readSupervisorProgram(this.root)
    if (this.sameSupervisorProgram(current, target)) return
    const pinned = await verifyPinnedInstaller(this.root, target)
    await assertNodeSupervisorProgram(pinned.directory, binding.platform)
    await shutdownNodeSupervisor(binding)
    await clearDrainedWindowsReceipts(binding, windowsBootProbe(binding, executor))
    await setSupervisorProgram(binding, target)
  }
  private async applyOwned(record: InstallationTransaction) {
    if (record.bootstrap) return this.applyFullOwned(record)
    const { installation, environment } = await this.bound()
    const directory = this.directory(record.target.id), candidate = this.stageDirectory(record.target.id), previous = join(directory, 'previous')
    record.baseline = (await readPlatformInventory(this.data())).components
    const currentSupervisor = installation.binding.serviceManager === 'node' ? await readSupervisorProgram(this.root) : undefined
    if (currentSupervisor) record.supervisorBaseline ??= currentSupervisor
    await this.save(record)
    await executeManagement(installation, 'stop', { services: installationServices(installation, record.executor) })
    record.step = 'building'; await this.save(record)
    await mkdir(dirname(candidate), { recursive: true, mode: 0o700 })
    await mkdir(candidate, { mode: 0o700 })
    await captureInstallationAssets(this.data(), previous, { root: this.root })
    await captureInstallationAssets(this.data(), join(candidate, 'state'))
    const selected = new Map(record.baseline.map(item => [item.componentId, item]))
    const downloads = new UpdateDownloads(this.data())
    const artifacts = record.target.releases.map(r => releaseInstallArtifact({ ...r, artifact: record.target.artifactUrls[r.sha256] }))
    const files = join(directory, 'downloads')
    await mkdir(files, { recursive: true, mode: 0o700 })
    const legacyClientInstaller = await requiresLegacyClientInstaller(this.root)
    const filesDirStat = await lstat(files, { bigint: true })
    const stagedPlatformMetadata = new Map<string, Awaited<ReturnType<typeof verifyPlatformComponent>>>()
    await runBounded(record.target.releases, RELEASE_STAGE_CONCURRENCY, async release => {
      const file = await downloads.downloadFile({ ...release, artifact: record.target.artifactUrls[release.sha256] })
      const destFile = join(files, release.sha256)
      const srcStat = await lstat(file, { bigint: true })
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) throw new Error(`invalid downloaded artifact file: ${release.componentId}`)
      if (srcStat.dev === filesDirStat.dev) {
        try { await link(file, destFile) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      } else {
        await copyFile(file, destFile)
      }
      if (isClientPlatformId(release.componentId)) {
        const prepared = await stagePlatformRelease(join(candidate, 'state'), release, await readFile(file), { legacyClientInstaller })
        selected.set(release.componentId, { componentId: release.componentId, version: prepared.version, sha256: prepared.sha256 })
        stagedPlatformMetadata.set(release.componentId, prepared)
      }
    })
    await writePlatformInventory(join(candidate, 'state'), [...selected.values()])
    const platformMetadata: Array<Awaited<ReturnType<typeof verifyPlatformComponent>> & { hostApi: string }> = await Promise.all(
      [...selected.values()].map(async reference => {
        const staged = stagedPlatformMetadata.get(reference.componentId)
        const verified = staged && staged.version === reference.version && staged.sha256 === reference.sha256
          ? staged
          : await verifyPlatformComponent(join(candidate, 'state'), reference)
        return { ...verified, hostApi: 'component-v1' }
      }),
    )
    checkUiHostCompatibility([...platformMetadata, ...artifacts.filter(a => a.type === 'feature')])
    checkClientHostContractCompatibility([...platformMetadata, ...artifacts.filter(a => a.type === 'feature')])
    const plan = { schemaVersion: 2 as const, planId: record.target.id, environment: installation.profile,
      platform: `${process.platform}-${process.arch}` as ClientInstallPlatform, version: selected.get('client-core')!.version,
      artifacts }
    await installPlanPlugins({ plan, downloads: files, dataDir: join(candidate, 'state'), businessUrl: environment.ICODE_BUSINESS_URL,
      nodeId: environment.ICODE_NODE_ID, pending: false, validateOnly: record.target.releases.filter(r => r.type === 'feature').map(r => r.componentId),
      uiHostCapabilities: () => platformMetadata, retirement: record.target.retirement?.installations, platformInventory: [...selected.values()] })
    const core = selected.get('client-core')!
    await commitInstallationJson(join(candidate, 'state/platform.json'), { currentVersion: core.version, bootstrapReference: core })
    await atomicRemoveIfPresent(join(candidate, 'state/platform-updates.json'))
    record.step = 'saving-baseline'; await this.save(record)
    record.step = 'selecting'; await this.save(record)
    await publishInstallationAssets(join(candidate, 'state'), this.data(), { root: this.root })
    await this.switchSupervisorProgram(installation.binding, record.executor)
    record.phase = 'verifying'; record.step = 'starting'; await this.save(record)
    await executeManagement(installation, 'start')
    await this.verify(record, [...selected.values()], record.target.releases.filter(r => r.type === 'feature').map(r => ({ id: r.componentId, version: r.version, sha256: r.sha256 })))
    await this.save({ ...record, phase: 'applied', step: undefined })
    record.phase = 'applied'; delete record.step
    await this.releaseOwner(record)
    return record
  }
  private async applyFullOwned(record: InstallationTransaction) {
    const { plan, server, binding, migrateServiceManager } = record.bootstrap!
    if (migrateServiceManager && binding.platform === 'win32') throw new Error('Windows service-manager migration is not supported')
    const directory = this.directory(record.target.id), previous = join(directory, 'previous'), candidate = this.stageDirectory(record.target.id)
    const existing = await present(join(this.data(), 'client.env'))
    record.baseline = existing ? (await readPlatformInventory(this.data())).components : []
    const currentSupervisor = binding.serviceManager === 'node' ? await readSupervisorProgram(this.root) : undefined
    if (currentSupervisor) record.supervisorBaseline ??= currentSupervisor
    await this.save(record)
    const pinned = await verifyPinnedInstaller(this.root, record.executor)
    await prepareFullInstallationAssets(binding, previous, pinned.directory, migrateServiceManager, record.executor)
    await stopFullInstallationServices(binding, previous, migrateServiceManager, pinned.directory, record.executor)
    record.step = 'building'; await this.save(record)
    if (await present(join(this.data(), 'client-update.json'))) {
      await mkdir(join(previous, 'retired-work'), { recursive: true, mode: 0o700 })
      await cp(join(this.data(), 'client-update.json'), join(previous, 'retired-work/client-update.json'), { errorOnExist: true, force: false })
    }
    await captureInstallationAssets(this.data(), previous, { full: true, root: this.root })
    for (const name of ['app', 'runtime']) if (await present(join(this.root, name))) await cp(join(this.root, name), join(previous, name), { recursive: true, errorOnExist: true, force: false })
    record.fullBaseline = { programs: (await Promise.all(['app', 'runtime'].map(async name => await present(join(previous, name)) ? name : undefined))).filter((name): name is string => !!name), switching: false }
    await this.save(record)
    await mkdir(dirname(candidate), { recursive: true, mode: 0o700 })
    await mkdir(candidate, { mode: 0o700 })
    await prepareInstall(plan, join(directory, 'downloads'), candidate, this.root, server, prepareClientReinstallCopy)
    if (process.platform !== 'win32') for (const script of ['posix-start.sh', 'posix-desktop.sh']) await chmod(join(candidate, 'app/dist/deploy', script), 0o755)
    record.step = 'selecting'; record.fullBaseline.switching = true; await this.save(record)
    for (const [name, source] of [['app', join(candidate, 'app')], ['runtime', join(directory, 'runtime')]] as const) {
      if (await present(join(this.root, name))) await atomicRename(join(this.root, name), join(directory, 'replaced-' + name))
      await atomicRename(source, join(this.root, name))
    }
    await publishInstallationAssets(join(candidate, 'state'), this.data(), { full: true, root: this.root })
    await activateFullInstallationAssets(binding, previous, migrateServiceManager)
    await this.switchSupervisorProgram(binding, record.executor)
    record.phase = 'verifying'; record.step = 'starting'; await this.save(record)
    await executeManagement((await this.bound()).installation, 'start')
    await this.verify(record, (await readPlatformInventory(this.data())).components,
      record.target.releases.filter(item => item.type === 'feature').map(item => ({ id: item.componentId, version: item.version, sha256: item.sha256 })))
    record.phase = 'applied'; delete record.step
    await this.save(record)
    await this.finishFullOwned(record)
    return record
  }
  private async finishFullOwned(record: InstallationTransaction) {
    const directory = this.directory(record.target.id)
    await this.retireExecutors(record)
    await finalizeClientReinstall(record.bootstrap!.plan, this.root)
    if (await present(join(this.root, 'base-install.pending'))) await atomicRename(join(this.root, 'base-install.pending'), join(directory, 'legacy-base-install.pending'))
    await removeInstallationFileIfPresent(join(this.root, 'installation/repair.request'))
    await this.releaseOwner(record)
  }
  private async retireExecutors(record: InstallationTransaction) {
    const completed = join(this.directory(record.target.id), 'executors-retired.json')
    if (await present(completed)) {
      if (JSON.parse(await readFile(completed, 'utf8')).id !== record.target.id) throw new Error('executor retirement belongs to another installation')
      return
    }
    const active = `${record.executor.sha256}-${record.executor.nodeSha256}`
    const supervisor = await readSupervisorProgram(this.root)
    const activeSupervisor = supervisor && `${supervisor.sha256}-${supervisor.nodeSha256}`
    const directory = join(this.root, 'installation/executors')
    const archive = join(this.directory(record.target.id), 'previous/executors')
    await mkdir(archive, { recursive: true, mode: 0o700 })
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === active || entry.name === activeSupervisor || !/^[a-f0-9]{64}-[a-f0-9]{64}$/.test(entry.name)) continue
      await atomicRename(join(directory, entry.name), join(archive, entry.name))
    }
    await commitInstallationJson(completed, { id: record.target.id })
  }
  private async verify(record: InstallationTransaction, platforms: NonNullable<InstallationTransaction['baseline']>, plugins: Array<{ id: string; version: string; sha256: string }>, restoring = false) {
    const { environment } = await this.bound()
    const core = platforms.find(r => r.componentId === 'client-core')!
    const deadline = Date.now() + 240_000
    let last: unknown
    let stableSince: number | undefined, stableIdentity: string | undefined
    while (Date.now() < deadline) {
      if (!restoring && await present(join(this.root, 'installation/repair.request'))) {
        const request = JSON.parse(await readFile(join(this.root, 'installation/repair.request'), 'utf8')) as { id: string }
        if (request.id === record.target.id) throw new Error('installation yielded to an explicit full repair request')
      }
      try {
        const status = await executeManagement((await this.bound()).installation, 'status')
        if (!('healthy' in status) || !status.healthy) throw new Error('installed Daemon/Gateway is not healthy')
        const identity = JSON.stringify(status.health)
        if (stableIdentity !== identity) { stableIdentity = identity; stableSince = undefined }
        if (!restoring) {
          const channel = await fetch(`http://127.0.0.1:${environment.ICODE_DAEMON_PORT}/api/recovery/client-update/status`, {
            headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}` }, signal: AbortSignal.timeout(1000), redirect: 'error',
          })
          const readiness = await channel.json() as { updates?: { planId: string }; repair?: { targetId: string; planId: string } }
          if (!channel.ok || (record.bootstrap ? readiness.repair?.targetId !== record.target.id || readiness.repair.planId !== record.bootstrap.plan.planId
            : readiness.updates?.planId !== record.target.id)) throw new Error('local update channel is not ready for this installation')
        }
        const supervisor = await fetch(`http://127.0.0.1:${environment.ICODE_DAEMON_PORT}/api/state`, {
          headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}` }, signal: AbortSignal.timeout(1000), redirect: 'error',
        })
        if (!supervisor.ok) throw new Error('local supervisor state is unavailable')
        const daemonState = await supervisor.json() as {
          status?: string
          restarts?: number
          restart?: { attempts?: number; exhausted?: boolean }
          processes?: Array<{ componentId?: string; phase?: string; exitCode?: number; signal?: string; error?: string }>
        }
        const coreExited = daemonState.status !== 'running' && (restoring
          ? daemonState.restart?.exhausted === true
          : (daemonState.restarts ?? 0) > 0 || (daemonState.restart?.attempts ?? 0) > 0 || daemonState.restart?.exhausted === true)
        if (coreExited) {
          const exited = [...(daemonState.processes ?? [])].reverse().find(item => item.componentId === 'client-core' && item.phase === 'exited')
          const detail = exited?.error || (exited?.signal ? `signal ${exited.signal}` : exited?.exitCode !== undefined ? `exit code ${exited.exitCode}` : `restarts=${daemonState.restarts ?? daemonState.restart?.attempts ?? 1}`)
          throw new CandidateCoreExitedError(restoring
            ? `restored Core exhausted its restart budget before readiness (${detail})`
            : `candidate Core exited before readiness (${detail})`)
        }
        const response = await fetch(`http://127.0.0.1:${environment.ICODE_CORE_PORT}/api/install/readiness`, {
          headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}` }, signal: AbortSignal.timeout(1000), redirect: 'error',
        })
        const result = await response.json() as { components?: import('../../../shared/component-contracts/component-state.js').ComponentState[] }
        if (!response.ok || !result.components) throw new Error('candidate Core is not ready')
        const facts = result.components
        for (const target of [{ id: 'client-core', version: core.version }]) if (!facts.some(item => item.id === target.id && item.version === target.version && item.health === 'healthy')) throw new Error(`installed component is not ready: ${target.id}`)
        for (const target of plugins) if (!facts.some(item => item.id === target.id && item.version === target.version && item.installation?.enabled && item.installation.artifactSha256 === target.sha256)) throw new Error(`installed plugin identity differs: ${target.id}`)
        if (!restoring) for (const [id, expected] of Object.entries(record.target.retirement?.installations ?? {})) {
          const actual = facts.find(item => item.id === id)?.installation
          if (!actual || actual.enabled || actual.version !== expected.version || actual.digest !== expected.digest || actual.artifactSha256 !== expected.artifactSha256) throw new Error(`retired plugin identity differs: ${id}`)
        }
        const inventory = (await readPlatformInventory(this.data())).components
        if (!restoring && record.target.productRelease) {
          const actual = [...facts.filter(item => !inventory.some(platform => platform.componentId === item.id)), ...inventory.map(item => ({ id: item.componentId,
            version: item.version, installation: { version: item.version, artifactSha256: item.sha256, enabled: true } }))]
          const baseline = { release: record.target.productRelease, deploymentId: record.target.id }
          const membership = productVersionState(baseline, actual)
          if (membership.status !== 'verified') throw new Error(`installed product differs from target: ${membership.differences.join(', ')}`)
        }
        for (const expected of platforms) {
          if (!inventory.some(item => item.componentId === expected.componentId && item.version === expected.version && item.sha256 === expected.sha256)) throw new Error('installed platform selection differs from transaction')
        }
        const enteringStability = stableSince === undefined
        const commitReady = !enteringStability && Date.now() - stableSince! >= 2000
        if (enteringStability || commitReady) {
          await Promise.all(platforms.map(expected => verifyPlatformComponent(this.data(), expected)))
        }
        stableSince ??= Date.now()
        if (commitReady) {
          if (!restoring && record.target.productRelease) await commitInstallationJson(join(this.data(), 'product-release.json'), { release: record.target.productRelease, deploymentId: record.target.id })
          return
        }
        await new Promise(resolve => setTimeout(resolve, 200))
      } catch (error) {
        if (error instanceof CandidateCoreExitedError) throw error
        last = error; stableSince = undefined; await new Promise(resolve => setTimeout(resolve, 200))
      }
    }
    throw new Error(`installation readiness failed: ${last instanceof Error ? last.message : String(last)}`, { cause: last })
  }
  async recover(id: string) {
    const request = await readInstallationTransaction(this.root, id)
    if (request?.bootstrap) Object.assign(process.env, request.bootstrap.environment, { ICODE_PROFILE: request.bootstrap.binding.profile })
    return observeLocal(this.root, 'client.installation.recover', { targetId: id }, async () => {
      const release = await acquireFileLock(join(this.root, 'client-management.lock'))
      try {
        const record = await readInstallationTransaction(this.root, id)
        if (!record) throw new Error('installation recovery record is missing')
        return await this.recoverOwned(record)
      } finally { await release() }
    })
  }
  async restorePointer(id: string) {
    const release = await acquireFileLock(join(this.root, 'client-management.lock'))
    try {
      if (await present(this.data())) return
      const record = await readInstallationTransaction(this.root, id)
      if (!record || !['applying', 'verifying', 'rolling-back'].includes(record.phase) || !record.baseline) throw new Error('missing state has no verifiable installation recovery intent')
      await verifyPinnedInstaller(this.root, record.executor)
      throw new Error('missing installation state requires explicit full repair')
    } finally { await release() }
  }
  private async recoverOwned(record: InstallationTransaction) {
    const owner = await readInstallationOwner(this.root)
    if (record.phase === 'applied' || record.phase === 'rolled-back') {
      if (owner?.target.id !== record.target.id) return record
      if (record.bootstrap && record.phase === 'applied') {
        await this.finishFullOwned(record)
        return record
      }
      if (record.bootstrap && record.phase === 'rolled-back') await this.clearFailedFullRepair(record)
      await this.releaseOwner(record)
      return record
    }
    if (['failed', 'cancelled'].includes(record.phase)) {
      if (owner?.target.id === record.target.id) {
        if (record.bootstrap) await this.clearFailedFullRepair(record)
        await this.releaseOwner(record)
      }
      return record
    }
    if (['preparing', 'prepared'].includes(record.phase)) {
      if (owner?.target.id === record.target.id) {
        record.phase = 'failed'; record.error = 'installation interrupted before program mutation'
        await this.save(record)
        const lease = join(this.root, 'installation/full-repair.json')
        if (await present(lease) && JSON.parse(await readFile(lease, 'utf8')).requestId === record.target.id) await removeInstallationFile(lease)
        await this.releaseOwner(record)
      }
      return record
    }
    if (owner?.target.id !== record.target.id) throw new Error('installation recovery no longer owns this root')
    await verifyPinnedInstaller(this.root, record.executor)
    record.error ??= 'installation interrupted before a verified commit'
    await this.save(record)
    return this.restoreOwned(record)
  }
  private async restoreOwned(record: InstallationTransaction) {
    if (record.bootstrap) return this.restoreFullOwned(record)
    const directory = this.directory(record.target.id), previous = join(directory, 'previous')
    record.phase = 'rolling-back'; await this.save(record)
    try {
      const { installation } = await this.bound()
      await executeManagement(installation, 'stop', { services: installationServices(installation, record.executor) })
      if (await present(previous)) {
        record.step = 'restoring'; await this.save(record)
        for (const reference of record.baseline ?? []) await verifyPlatformComponent(previous, reference)
        await publishInstallationAssets(previous, this.data(), { restore: true, root: this.root })
      }
      if (!record.baseline) throw new Error('rollback baseline was not captured')
      if (installation.binding.serviceManager === 'node' && record.supervisorBaseline) {
        await this.switchSupervisorProgram(installation.binding, record.supervisorBaseline, record.executor)
      }
      await executeManagement(installation, 'start')
      await this.verify(record, record.baseline, [], true)
      await this.save({ ...record, phase: 'rolled-back', step: undefined })
      record.phase = 'rolled-back'; delete record.step
      await this.releaseOwner(record)
    } catch (error) {
      if (record.phase === 'rolled-back') {
        record.cleanupError = error instanceof Error ? error.message : String(error)
        await this.save(record)
        throw error
      }
      record.phase = 'repair-required'; record.recoveryError = error instanceof Error ? error.message : String(error)
      await this.save(record)
      throw new Error('installation recovery requires explicit repair', { cause: error })
    }
    return record
  }
  private async restoreFullOwned(record: InstallationTransaction) {
    const { binding, migrateServiceManager } = record.bootstrap!
    const directory = this.directory(record.target.id), previous = join(directory, 'previous')
    record.phase = 'rolling-back'; await this.save(record)
    let restarted = false
    try {
      if (migrateServiceManager && binding.platform === 'win32') throw new Error('Windows service-manager migration is not supported')
      const savedAssets = await present(join(previous, 'management/transaction.json'))
      if (record.fullBaseline && !savedAssets) throw new Error('full installation asset baseline is missing')
      if (savedAssets) {
        const darwinInstaller = migrateServiceManager && binding.platform === 'darwin' ? await verifyPinnedInstaller(this.root, record.executor) : undefined
        await stopFullInstallationServices(binding, previous, migrateServiceManager, darwinInstaller?.directory, record.executor)
        if (record.fullBaseline?.switching) {
          for (const name of ['app', 'runtime']) {
            await atomicRemoveTree(join(this.root, name))
            if (record.fullBaseline.programs.includes(name)) await cp(join(previous, name), join(this.root, name), { recursive: true, errorOnExist: true })
          }
        }
        if (await present(join(previous, 'installation-assets.json'))) {
          for (const reference of record.baseline ?? []) await verifyPlatformComponent(previous, reference)
          await publishInstallationAssets(previous, this.data(), { restore: true, full: true, root: this.root })
        }
        if (binding.serviceManager === 'node' && !migrateServiceManager && record.supervisorBaseline) {
          await this.switchSupervisorProgram(binding, record.supervisorBaseline, record.executor)
        }
        restarted = await restoreFullInstallationAssets(binding, previous, migrateServiceManager)
      }
      if (record.baseline?.length) {
        if (restarted) await this.verify(record, record.baseline, [], true)
        record.phase = 'rolled-back'
      } else record.phase = 'failed'
      delete record.step
      await this.save(record)
      await this.clearFailedFullRepair(record)
      await this.releaseOwner(record)
      return record
    } catch (error) {
      if (record.phase === 'rolled-back' || record.phase === 'failed') {
        record.cleanupError = error instanceof Error ? error.message : String(error)
        await this.save(record)
        throw error
      }
      record.phase = 'repair-required'; record.recoveryError = error instanceof Error ? error.message : String(error)
      await this.save(record)
      throw new Error('full installation recovery requires explicit repair', { cause: error })
    }
  }
  private async clearFailedFullRepair(record: InstallationTransaction) {
    const file = join(this.root, 'installation/full-repair.json')
    if (await present(file)) {
      const lease = JSON.parse(await readFile(file, 'utf8'))
      if (lease.requestId !== record.target.id || lease.root !== this.root || lease.planId !== record.bootstrap!.plan.planId) throw new Error('full repair cleanup no longer owns this installation')
      await removeInstallationFile(file)
    }
    await removeInstallationFileIfPresent(join(this.root, 'installation/repair.request'))
  }
  private async retireTerminalPayloads(record: InstallationTransaction) {
    const release = await acquireFileLock(join(this.root, 'client-management.lock'))
    try {
      await withInstallationIntent(this.root, () => observeLocal(this.root, 'client.installation.retention', { targetId: record.target.id }, async operation => {
        const result = await retireInstallationPayloads(this.root, record)
        operation.result({ retired: result.retired.length, retainedDamaged: result.retainedDamaged.length })
      }))
    } finally { await release() }
  }
  private async releaseOwner(record: InstallationTransaction) {
    await withInstallationIntent(this.root, () => observeLocal(this.root, 'client.installation.retention', { targetId: record.target.id }, async operation => {
      const result = await retireInstallationPayloads(this.root, record)
      operation.result({ retired: result.retired.length, retainedDamaged: result.retainedDamaged.length })
    }))
    if (record.bootstrap) await retireFullInstallerJob(record.bootstrap.binding, record.target.id, record.executor)
    else await retireInstallerTask(this.root, record.target.id, record.executor, false, true)
    await withInstallationIntent(this.root, async () => {
      const file = join(this.root, 'installation/owner.json')
      if (await present(file)) {
        const owner = JSON.parse(await readFile(file, 'utf8')) as { id: string }
        if (owner.id === record.target.id) await removeInstallationFile(file)
      }
    })
    if (record.cleanupError) { delete record.cleanupError; await this.save(record) }
  }
}
