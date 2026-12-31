// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,writeFile } from 'node:fs/promises'
import { basename,dirname,isAbsolute,join,relative,sep,toNamespacedPath } from 'node:path'
import { isDeepStrictEqual,promisify } from 'node:util'
import { atomicRemoveIfPresent, atomicRemoveTree, atomicRename, cleanupStagingPath } from '../../../shared/atomic-file/atomic-file.js'
import { assembleBootstrapApp } from '../../../../engineering/release/assemble-bootstrap.js'
import { checkedClientPlatformBom } from '../../../../engineering/release/contracts/client-platform.js'
import { compareReleaseVersions } from '../../../../engineering/release/contracts/release-versions.js'
import { checkPlatformUiApiMetadata,checkUiHostCompatibility } from '../../../../engineering/release/contracts/ui-api.js'
import { checkClientHostContractCompatibility, checkPlatformClientHostContractMetadata } from '../../../../engineering/release/contracts/client-host-contracts.js'
import { checkedArtifactDownloadUrl } from '../../../../engineering/release/src/artifact-archive.js'
import { checkedPluginRetirements } from '../../../../engineering/release/src/plugin-retirement.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { observeLocal } from '../../../../observability/telemetry/src/observe-local.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { checkInstallationOperationRecord } from '../../../shared/installation/component-operation.js'
import { checkedCatalogDependencyDeclarations } from '../../../shared/plugin-validation/declarations.js'
import type { ClientBootstrapPlan } from '../contracts/install-plan.js'
import type { InstallationStateCopyPolicy } from '../contracts/state-copy.js'
import { BuiltinSkillStore } from './builtin-skill-store.js'
import { installPlanPlugins } from './install-plan-plugins.js'
import { checkedInstallArtifact } from './install-plan.js'
import { captureInstallationAssets } from './installation-assets.js'
import { readInstallationTransaction } from '../../updates/src/installation-state.js'
import type { InstallationBinding } from '../../application/contracts/installation-binding.js'
import { checkedPlatformDependencies,readPlatformInventory,stagePlatformComponent,writePlatformInventory,type PlatformComponentReference } from './platform-component-store.js'

export class InstallProgress {
  private timer?: ReturnType<typeof setInterval>
  private stage = ''
  constructor(private readonly write: (line: string) => void = line => console.error(line), private readonly intervalMs = 15_000, private readonly journalRoot?: string) {}
  start(stage: string, announce = true) {
    this.stop()
    this.stage = stage
    const started = performance.now()
    if (announce) this.write(`[install] ${stage}`)
    this.timer = setInterval(() => this.write(`[install] ${stage}: still running (elapsed ${Math.floor((performance.now() - started) / 1000)}s)`), this.intervalMs)
    this.timer.unref()
  }
  stop() { clearInterval(this.timer); this.timer = undefined }
  async run<T>(stage: string, operation: (progress: InstallProgress) => Promise<T>, announce = true): Promise<T> {
    if (this.journalRoot) return observeLocal(this.journalRoot, 'client.install.progress', { stage }, () => this.runStage(stage, operation, announce))
    return this.runStage(stage, operation, announce)
  }
  private async runStage<T>(stage: string, operation: (progress: InstallProgress) => Promise<T>, announce: boolean): Promise<T> {
    this.start(stage, announce)
    try { return await operation(this) }
    catch (error) { this.stop(); this.write(`[install] Failed: ${this.stage}`); throw error }
    finally { this.stop() }
  }
}

type Plan = ClientBootstrapPlan
const exec = promisify(execFile)
const hashFile = async (file: string) => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
const environmentFile = async (file: string) => {
  const values: Record<string, string> = Object.create(null)
  for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
    if (!line) continue
    const index = line.indexOf('=')
    const key = line.slice(0, index)
    if (index < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(values, key)) throw new Error('invalid client environment')
    values[key] = line.slice(index + 1)
  }
  return values
}

export async function readInstallPlan(file: string, expectedEnvironment: string, allowBootstrap = false): Promise<Plan> {
  const plan = JSON.parse(await readFile(file, 'utf8')) as Plan
  const { planId, ...content } = plan
  if (plan.schemaVersion !== 2 || !['test', 'prod'].includes(plan.environment) || plan.platform !== `${process.platform}-${process.arch}`
    || !Array.isArray(plan.artifacts) || new Set(plan.artifacts.map(item => item.componentId)).size !== plan.artifacts.length
    || sha256(Buffer.from(JSON.stringify(content))) !== planId) throw new Error('invalid or changed client install plan')
  if (Object.hasOwn(plan, 'release')) {
    const binding = plan.release
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw new Error('invalid frozen release binding')
    if ('confirmationId' in binding) {
      if (Object.keys(binding).join() !== 'confirmationId' || !/^[a-f0-9]{64}$/.test(binding.confirmationId)) throw new Error('invalid frozen MAIN confirmation binding')
    } else if (Object.keys(binding).sort().join() !== 'candidateId,combinationId' || !/^[a-f0-9]{64}$/.test(binding.candidateId)
      || !/^[a-f0-9]{64}$/.test(binding.combinationId)) throw new Error('invalid frozen release binding')
  }
  if (!['test', 'prod'].includes(expectedEnvironment) || plan.environment !== expectedEnvironment) throw new Error('install plan environment mismatch')
  if (plan.transport.node.version !== process.versions.node) throw new Error('install Node runtime version mismatch')
  for (const artifact of plan.artifacts) checkedInstallArtifact(artifact)
  checkUiHostCompatibility(plan.artifacts.filter(artifact => artifact.type !== 'runtime'))
  checkClientHostContractCompatibility(plan.artifacts.filter(artifact => artifact.type !== 'runtime'))
  for (const transport of [plan.transport.app, plan.transport.node]) {
    checkedArtifactDownloadUrl(transport.url)
    if (!Number.isSafeInteger(transport.size) || transport.size <= 0 || !/^[a-f0-9]{64}$/.test(transport.sha256)) throw new Error('invalid bootstrap transport')
  }
  if (plan.retirements !== undefined) {
    const retirements = checkedPluginRetirements(plan.retirements, new Set(plan.artifacts.map(item => item.componentId)))
    if (!retirements.length || retirements.some(item => item.host !== 'core')) throw new Error('invalid client install plan retirements')
  }
  if (plan.bootstrapOnly) {
    if (!allowBootstrap || plan.artifacts.length || plan.retirements?.length) throw new Error('bootstrap transport is not a complete installation plan')
  } else checkedClientPlatformBom({ product: 'icode-teams-client', version: plan.version, components: plan.artifacts.filter(item => item.type === 'platform').map(({ componentId, version }) => ({ componentId, version })) })
  return plan
}

export async function resolveReinstallPlan(planFile: string, root: string, server: string, prepareCopy: InstallationStateCopyPolicy, binding?: InstallationBinding): Promise<void> {
  const original = await readInstallPlan(planFile, process.env.ICODE_PROFILE ?? '', true)
  const inventoryFile = join(root, 'state', 'native-inventory.json')
  let bytes: Buffer | undefined
  try { bytes = await readFile(inventoryFile) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const state = join(root, 'state')
    let failedFirstInstall = false
    if (binding) {
      let attempts: string[] = []
      try { attempts = await readdir(join(root, 'installation/transactions')) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      for (const id of attempts) {
        if (!/^[a-f0-9]{64}$/.test(id)) continue
        const attempt = await readInstallationTransaction(root, id)
        if (attempt?.phase === 'failed' && attempt.baseline?.length === 0 && attempt.bootstrap?.server === server
          && isDeepStrictEqual(attempt.bootstrap.binding, binding)) failedFirstInstall = true
      }
    }
    for (const directory of [join(root, 'app'), join(root, 'runtime'), state]) {
      let info
      try { info = await lstat(directory) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      if (directory !== state || !info.isDirectory() || !failedFirstInstall && (await readdir(directory)).length) throw new Error('existing client installation is missing native inventory')
    }
  }
  let components: import('./install-plan.js').ReinstallComponent[] | undefined
  let baseline: string | undefined
  if (bytes) {
    await prepareCopy(join(root, 'state'))
    const rows: unknown = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(rows)) throw new Error('invalid reinstall inventory')
    const operations = new Set<string>()
    components = rows.flatMap(row => {
      if (row && Object.hasOwn(row, 'operation')) {
        if (Object.keys(row).length !== 1) throw new Error('invalid reinstall operation record')
        checkInstallationOperationRecord(row.operation)
        if (operations.has(row.operation.id)) throw new Error('duplicate reinstall operation record')
        operations.add(row.operation.id)
        if (row.operation.status === 'pending-confirmation') throw new Error('resolve pending plugin operation before reinstalling')
        return []
      }
      if (!row || !row.current?.manifest || typeof row.enabled !== 'boolean') throw new Error('resolve pending or invalid plugin installation before reinstalling')
      return [{ componentId: row.current.manifest.id, version: row.current.manifest.version, enabled: row.enabled,
        hostApi: row.current.manifest.hostApi, uiApi: row.current.manifest.uiApi,
        dependencies: checkedCatalogDependencyDeclarations(row.current.manifest.dependencies ?? [], row.current.manifest.id) }]
    })
    const platforms = await readPlatformInventory(join(root, 'state'))
    components.push(...platforms.components.map(item => ({ componentId: item.componentId, version: item.version, enabled: true, dependencies: [] })))
    const skills = await new BuiltinSkillStore(join(root, 'state')).snapshot()
    components.push(...skills.map(({ release }) => ({ componentId: release.componentId, version: release.version, enabled: true, dependencies: release.dependencies ?? [], hostApi: release.hostApi })))
    baseline = sha256(Buffer.concat([bytes, Buffer.from(JSON.stringify(platforms)), Buffer.from(JSON.stringify(skills))]))
  }
  const response = await fetch(`${server.replace(/\/$/, '')}/api/bootstrap/install-plan.json?platform=${original.platform}`, {
    method: components ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(60_000),
    ...(components ? { body: JSON.stringify({ components, inventorySha256: baseline }) } : {}) })
  if (!response.ok) throw new Error(`installation planning failed (${response.status}): ${await response.text()}`)
  const selected = await response.json() as Plan
  if (selected.reinstallBaseline !== baseline || selected.environment !== original.environment || selected.platform !== original.platform
    || JSON.stringify(selected.transport) !== JSON.stringify(original.transport)) throw new Error('reinstall plan changed baseline or bootstrap transport')
  if (!isDeepStrictEqual(selected.release, original.release)) throw new Error('reinstall plan changed frozen release binding')
  if (!isDeepStrictEqual(selected.productRelease, original.productRelease)) throw new Error('reinstall plan changed frozen product version')
  const temporary = `${planFile}.${randomUUID()}.reinstall`
  let primaryError: unknown
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(selected))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await readInstallPlan(temporary, original.environment)
    await atomicRename(temporary, planFile)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (primaryError !== undefined) await cleanupStagingPath(temporary, primaryError)
  }
}

export async function downloadInstallPlan(plan: Plan, directory: string) {
  return observeLocal(dirname(directory), 'client.installation.download', { planId: plan.planId }, async operation => new InstallProgress().run('Download and verify client base and artifacts', async progress => {
    try { await mkdir(directory) }
    catch (error) { operation.event('client.installation.download.directory', { owned: false }); throw error }
    operation.event('client.installation.download.directory', { owned: true })
    try {
      const verified = new Map<string, number>()
      for (const [index, artifact] of plan.artifacts.entries()) {
        checkedInstallArtifact(artifact)
        progress.start(`Artifact ${index + 1}/${plan.artifacts.length}: ${artifact.componentId}`)
        if (verified.has(artifact.sha256)) {
          if (verified.get(artifact.sha256) !== artifact.size) throw new Error('inconsistent install artifact size')
          continue
        }
        const file = join(directory, artifact.sha256)
        const handle = await open(file, 'wx', 0o600)
        const abort = new AbortController()
        try {
          const response = await fetch(checkedArtifactDownloadUrl(artifact.url), { redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60_000)]) })
          if (!response.ok || !response.body) throw new Error(`install download failed: ${artifact.componentId} (${response.status})`)
          let size = 0
          const hash = createHash('sha256')
          for await (const chunk of response.body) {
            size += chunk.byteLength
            if (size > artifact.size) throw new Error(`install download exceeds declared size: ${artifact.componentId}`)
            hash.update(chunk)
            await handle.writeFile(chunk)
          }
          if (size !== artifact.size || hash.digest('hex') !== artifact.sha256) throw new Error(`install download checksum mismatch: ${artifact.componentId}`)
          await handle.sync()
        } finally {
          abort.abort()
          await handle.close()
        }
        verified.set(artifact.sha256, artifact.size)
      }
      operation.event('client.installation.download.verified', { artifacts: plan.artifacts.length, blobs: verified.size })
    } catch (error) {
      try { await atomicRemoveTree(directory) }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'install download failed and cleanup failed') }
      operation.event('client.installation.download.cleaned', { removed: true })
      throw error
    }
  }, false))
}

export async function copyInstallState(root: string, candidate: string, prepareCopy: InstallationStateCopyPolicy) {
  return observeLocal(candidate, 'client.installation.copy', {}, async operation => {
  const actualRoot = await realpath(root)
  for (const name of ['state']) {
    const source = join(root, name)
    const info = await lstat(source)
    if (!info.isDirectory()) throw new Error(`installed ${name} must be a directory, not a file or link`)
    const excluded = new Set((await prepareCopy(source)).map(name => {
      if (name !== basename(name) || name === '.' || name === '..') throw new Error('invalid installation state copy exclusion')
      return join(source, name)
    }))
    const destination = join(candidate, name)
    await cp(source, destination, { recursive: true, errorOnExist: true, force: false, dereference: true, filter: async path => {
      if (excluded.has(path)) return false
      const suffix = relative(actualRoot, await realpath(path))
      if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new Error('installed data link escapes installation root')
      return true
    } })
  }
  operation.event('client.installation.copy.preserved', { independent: true })
  })
}

export async function prepareInstall(plan: Plan, downloads: string, candidate: string, root: string, server: string, _prepareCopy: InstallationStateCopyPolicy, _repairOffer?: { id: string; planId: string }) {
  return new InstallProgress(undefined, undefined, root).run('Prepare client runtime directory', async progress => {
    if (plan.reinstallBaseline && sha256(Buffer.concat([await readFile(join(root, 'state', 'native-inventory.json')), Buffer.from(JSON.stringify(await readPlatformInventory(join(root, 'state')))), Buffer.from(JSON.stringify(await new BuiltinSkillStore(join(root, 'state')).snapshot()))])) !== plan.reinstallBaseline) throw new Error('reinstall inventory changed after planning')
    for (const artifact of plan.artifacts) {
      const file = join(downloads, artifact.sha256)
      if (!(await lstat(file)).isFile() || (await lstat(file)).size !== artifact.size || await hashFile(file) !== artifact.sha256) throw new Error(`prepared download mismatch: ${artifact.componentId}`)
    }
    const componentRoot = join(candidate, 'install-components')
    for (const artifact of plan.artifacts.filter(item => item.type === 'platform')) {
      await mkdir(join(componentRoot, 'components', artifact.componentId), { recursive: true })
      await cp(join(downloads, artifact.sha256), join(componentRoot, 'components', artifact.componentId, 'artifact.json'))
    }
    await mkdir(join(componentRoot, 'platform'), { recursive: true })
    await writeFile(join(componentRoot, 'platform', 'bom.json'), JSON.stringify({ product: 'icode-teams-client', version: plan.version,
      components: plan.artifacts.filter(item => item.type === 'platform').map(item => ({ componentId: item.componentId, version: item.version })) }))
    await assembleBootstrapApp(componentRoot, join(candidate, 'app'), plan.version, { deployOnly: true, platform: process.platform, arch: process.arch })
    await atomicRemoveTree(componentRoot)
    await captureInstallationAssets(join(root, 'state'), join(candidate, 'state'), { full: true })
    const platformComponents: PlatformComponentReference[] = []
    for (const artifact of plan.artifacts.filter(item => item.type === 'platform')) {
      const reference = artifact as PlatformComponentReference
      const staged = await stagePlatformComponent(join(candidate, 'state'), reference, await readFile(join(downloads, artifact.sha256)))
      checkPlatformUiApiMetadata(staged, artifact)
      checkPlatformClientHostContractMetadata(staged, artifact)
      if (JSON.stringify(staged.dependencies) !== JSON.stringify(checkedPlatformDependencies(artifact.dependencies, artifact.componentId))) throw new Error(`install artifact dependencies mismatch: ${artifact.componentId}`)
      platformComponents.push(reference)
    }
    await writePlatformInventory(join(candidate, 'state'), platformComponents)
    const candidateEnvironment: NodeJS.ProcessEnv = { ...process.env, ICODE_INSTALL_ROOT: candidate, ICODE_DATA_DIR: join(candidate, 'state'), ICODE_PROFILE: plan.environment,
      ICODE_SERVER_URL: server, ICODE_BUSINESS_URL: process.env.ICODE_BUSINESS_URL ?? server, ICODE_COMPONENT_VERSION: plan.version, ICODE_CORE_BOOTSTRAP_VERSION: plan.artifacts.find(item => item.componentId === 'client-core')!.version,
    }
    delete candidateEnvironment.ICODE_CHRYS_HOME
    delete candidateEnvironment.ICODE_CHRYS_BINARY
    await exec(process.execPath, [join(candidate, 'app', 'dist', 'deploy', 'bootstrap-client.js'), '--output', join(candidate, 'state', 'client.env')], { env: candidateEnvironment })
    const values = await environmentFile(join(candidate, 'state', 'client.env'))
    const diagnosticRoot = join(root, 'logs', 'client-install')
    await mkdir(diagnosticRoot, { recursive: true, mode: 0o700 })
    const diagnostics = await mkdtemp(toNamespacedPath(join(diagnosticRoot, 'attempt-')))
    await writeFile(join(diagnostics, 'install-plan.json'), JSON.stringify(plan), { mode: 0o600, flag: 'wx' })
    progress.start('Install default business plugins')
    const pluginTraceHeaders: Record<string, string> = {}
    traceHeaders(pluginTraceHeaders)
    const pluginPreparation = await exec(process.execPath, [join(candidate, 'app', 'dist', 'deploy', 'client-install.js'),
      'plugins', join(diagnostics, 'install-plan.json'), downloads, candidate],
      { env: { ...candidateEnvironment, ICODE_INSTALL_TRACEPARENT: pluginTraceHeaders.traceparent } })
    if (pluginPreparation.stdout) process.stdout.write(pluginPreparation.stdout)
    if (pluginPreparation.stderr) process.stderr.write(pluginPreparation.stderr)
    const platformFile = join(candidate, 'state', 'platform.json')
    await atomicRemoveIfPresent(join(candidate, 'state', 'platform-updates.json'))
    const coreArtifact = plan.artifacts.find(item => item.componentId === 'client-core')!
    await writeFile(platformFile, JSON.stringify({ currentVersion: coreArtifact.version,
      bootstrapReference: { componentId: 'client-core', version: coreArtifact.version, sha256: coreArtifact.sha256 } }))
    Object.assign(values, { ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: join(root, 'state') })
    delete values.ICODE_CHRYS_HOME
    delete values.ICODE_CHRYS_BINARY
    await writeFile(join(candidate, 'state', 'client.env'), Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
    await writeFile(join(candidate, 'state', 'install-plan.json'), JSON.stringify(plan))
  }, false)
}

export async function installPreparedPlugins(plan: Plan, downloads: string, candidate: string) {
  const values = await environmentFile(join(candidate, 'state', 'client.env'))
  return installPlanPlugins({ plan, downloads, dataDir: join(candidate, 'state'), businessUrl: values.ICODE_BUSINESS_URL,
    nodeId: values.ICODE_NODE_ID ?? values.ICODE_PENDING_NODE_ID, pending: !values.ICODE_NODE_ID })
}

export async function verifyInstalled(plan: Plan, root: string) {
  return verifyClientReadiness(plan.artifacts, root)
}

export class ClientNotReadyError extends Error {}

export async function verifyClientReadiness(artifacts: readonly { componentId: string; version: string; type: string }[], root: string) {
  return observeLocal(root, 'client.installation.verify', {}, async operation => {
  const values = await environmentFile(join(root, 'state', 'client.env'))
  for (const [service, port] of [['daemon', values.ICODE_DAEMON_PORT], ['gateway', values.ICODE_UI_PORT]]) {
    const componentId = service === 'daemon' ? 'client-daemon' : 'client-web-gateway'
    const component = artifacts.find(item => item.componentId === componentId)
    if (!component) throw new Error(`${componentId} missing from install plan`)
    if (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error(`invalid ${service} install port`)
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(15_000), redirect: 'error' })
    if (!response.ok) throw new (response.status === 503 ? ClientNotReadyError : Error)(`${componentId} ${service} readiness failed (${response.status})`)
    const health = await response.json() as { componentId?: string; service?: string; version?: string; status?: string }
    const matched = Boolean(health && health.componentId === componentId && health.service === service && health.version === component.version && health.status === 'healthy')
    operation.event('client.installation.service_checked', { 'target.componentId': componentId, service, matched })
    if (!health || health.componentId !== componentId || health.service !== service || typeof health.version !== 'string' || typeof health.status !== 'string' || !['healthy', 'unhealthy', 'starting', 'stopped'].includes(health.status)) throw new Error(`${componentId} ${service} version or health mismatch`)
    compareReleaseVersions(health.version, health.version)
    if (!matched) throw new ClientNotReadyError(`${componentId} ${service} version or health mismatch`)
  }
  const core = artifacts.find(item => item.componentId === 'client-core')
  if (!core) throw new Error('client-core missing from install plan')
  const deadline = Date.now() + 60_000
  while (true) {
    const response = await fetch(`http://127.0.0.1:${values.ICODE_DAEMON_PORT}/api/state`, {
      headers: { authorization: `Bearer ${values.ICODE_LOCAL_CREDENTIAL}` }, signal: AbortSignal.timeout(15_000), redirect: 'error',
    })
    if (!response.ok) throw new Error(`Daemon startup state failed (${response.status})`)
    const state = await response.json() as { corePid?: number; restarts?: number; components?: Array<{ id: string; version: string; health: string; lastError?: string }> }
    const actual = Array.isArray(state?.components) ? state.components.find(item => item.id === core.componentId) : undefined
    if (!Array.isArray(state?.components) || !actual || typeof actual.version !== 'string' || !['healthy', 'pending', 'critical', 'offline', 'degraded'].includes(actual.health)) throw new Error('invalid Daemon startup state')
    compareReleaseVersions(actual.version, actual.version)
    if (actual.version !== core.version) throw new ClientNotReadyError('Daemon Core startup version mismatch')
    if (actual.health !== 'pending') operation.event('client.installation.startup_checked', { health: actual.health, 'target.version': actual.version })
    if (actual.health === 'healthy') break
    if (actual.health !== 'pending') throw new ClientNotReadyError(`Core startup failed: ${actual.lastError ?? actual.health}`)
    if (Date.now() >= deadline) throw new ClientNotReadyError(`Core remained pending during installation startup (pid ${state.corePid ?? 'none'}, restarts ${state.restarts ?? 0})`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const response = await fetch(`http://127.0.0.1:${values.ICODE_CORE_PORT}/api/install/readiness`, {
    headers: { authorization: `Bearer ${values.ICODE_LOCAL_CREDENTIAL}` }, signal: AbortSignal.timeout(15_000),
  })
  operation.event('client.installation.core_readiness', { statusCode: response.status })
  if (!response.ok) throw new (response.status === 503 ? ClientNotReadyError : Error)(`client readiness failed (${response.status})`)
  const { components } = await response.json() as { components: Array<{ id: string; version: string; health: string }> }
  if (!Array.isArray(components) || components.some(item => !item || typeof item.id !== 'string' || typeof item.version !== 'string' || !['healthy', 'pending', 'critical', 'offline', 'degraded', 'unhealthy', 'stopped'].includes(item.health))) throw new Error('invalid client readiness response')
  for (const component of components) compareReleaseVersions(component.version, component.version)
  for (const item of artifacts.filter(item => item.type === 'feature' || item.componentId === 'client-core')) {
    if (!components.some(component => component.id === item.componentId && component.version === item.version && (item.type === 'feature' || component.health === 'healthy'))) throw new ClientNotReadyError(`client component not ready: ${item.componentId}`)
  }
  })
}
