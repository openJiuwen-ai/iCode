// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { rejectLegacyAnalyticsDatabase } from '../server/database-url.js'
import { serverInstallationDerivedKeys } from '../server/env-file.js'
import { serverInstallationReleases, serverReleaseSelectionId } from '../../../../../engineering/release/src/server-release-selection.js'
import { serverInstallationProfile } from '../../contracts/deployment-policy.js'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { mainTaskJournal } from '../../src/main-task-journal.js'
import { mainPreviewRequest, recoverMainPreviewRequest, readMainControlHold } from '../../src/main-preview-request.js'
import { assertHostInstallationHold, serverInstallStatus } from '../server/install-recovery.js'
import { mainEnvironmentTargets, assertMainTargetInstallations } from '../../src/main-targets.js'
import { checkedMainCandidate } from '../../../../../engineering/release/src/main-candidate.js'
import { normalizePluginFeeds, pluginPackageName } from '../../../../../engineering/release/src/private-plugins.js'
import { isClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { resolveEnvironmentPlugins } from '../../src/environment-plugins.js'
import { execFile } from 'node:child_process'
import type { Readable } from 'node:stream'
import { isDeepStrictEqual, promisify } from 'node:util'
import { chmod, chown, link, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { hostDatabaseConnection, prepareBusinessDatabase } from './database.js'
import { checkedBusinessSpec, checkBusinessStorageContent, checkBusinessStorageSecrets, stackValues, type BusinessDeploymentSpec } from './spec.js'
import { checkedObjectStorageConfig } from '../../../../../framework/shared/plugin-validation/object-storage-config.js'
import { parseObsKeyPair, readObsKeyFile } from '../../../../../framework/shared/plugin-validation/object-storage-key-file.js'
import { pluginRetirementTargets } from '../../src/plugin-retirement.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { reconcileRuntimeSeed } from './runtime-inputs.js'
import { assertMigrationRelease, reconcileDeploymentMigration } from './migrations.js'

const exec = promisify(execFile)
const hash = (source: string | Buffer) => createHash('sha256').update(source).digest('hex')
const requestMainPreview = (input: Parameters<typeof mainPreviewRequest>[0] & { recoverId?: string }) => input.recoverId
  ? recoverMainPreviewRequest({ ...input, recoverId: input.recoverId }) : mainPreviewRequest(input)

export interface RemoteBusinessInput {
  candidateContent?: string
  infrastructure?: { runtime: { version: string; sha256: string }; installation?: { version: string; sha256: string; materialsSha256: string }; materials?: { version: string; sha256: string }; hosts?: Partial<Record<'control' | 'business', { version: string; sha256: string }>> }
  retirementBaseline?: import('../../../../../framework/shared/component-contracts/component-state.js').ComponentState[]
  resumePreviewIds?: { server?: string; disable?: string }
  targets?: Array<{ componentId: string; version: string }>
  action: 'inspect' | 'disable-selection' | 'disable-plugins' | 'selection' | 'plan' | 'prepare' | 'migrate' | 'ingress' | 'retirement-plan' | 'retirements' | 'plugins' | 'verify'
  spec: BusinessDeploymentSpec
  stack: string
  databaseConnection: string
  secrets: Array<{ target: string; content: string }>
  nginx: string
  staging: string
  objectStorage?: string
  runtimeFiles?: Array<{ componentId: string; path: string; content: string }>
  migrationPrograms?: Array<{ componentId: string; content: string }>
}

export async function recoverArchivedServerPreview(input: Pick<RemoteBusinessInput, 'spec' | 'stack' | 'staging' | 'targets' | 'resumePreviewIds'>) {
  const id = input.resumePreviewIds?.server
  if (!id || !/^[a-f0-9]{64}$/.test(id) || !input.spec.releases || !input.targets?.length) throw new Error('archived recovery requires its exact preview ID and frozen targets')
  const values = stackValues(input.stack)
  const identity = await runBusinessControl(input, ['server', 'identity'])
  if (identity.purpose !== (input.spec.purpose ?? (input.spec.environment === 'test' ? 'dev' : 'prod')) || identity.channel !== input.spec.environment
    || new URL(identity.origin).href !== new URL(values.ICODE_ARTIFACT_ARCHIVE_ORIGIN!).href) throw new Error('archived recovery Control environment differs from the original specification')
  const record = await runBusinessControl(input, ['deployments', 'show', '--id', id])
  const preview = record.preview
  const originalId = input.spec.deployment?.planId
  const targets = [...input.targets].sort((a, b) => a.componentId.localeCompare(b.componentId))
  const enabled = targets.map(item => item.componentId)
  const selectionMatches = (selection: any) => selection && Object.keys(selection).every(key => ['requestKey', 'requestExpiresAt', 'scope', 'nodeIds', 'targets', 'enableTargets'].includes(key))
    && selection.scope === 'server' && isDeepStrictEqual(selection.nodeIds, [])
    && Array.isArray(selection.targets) && isDeepStrictEqual([...selection.targets].sort((a, b) => a.componentId.localeCompare(b.componentId)), targets)
    && Array.isArray(selection.enableTargets) && isDeepStrictEqual([...selection.enableTargets].sort(), [...enabled].sort())
    && /^[a-f0-9]{64}$/.test(selection.requestKey ?? '') && Number.isFinite(Date.parse(selection.requestExpiresAt))
  if (!preview || preview.id !== id || preview.error || preview.withdrawnAt || preview.supersededBy || preview.blockingReasons?.length || preview.operationConflicts?.length
    || !selectionMatches(preview.requestSelection) || !selectionMatches(preview.selection)
    || preview.requestSelection.requestKey !== preview.selection.requestKey || preview.requestSelection.requestExpiresAt !== preview.selection.requestExpiresAt
    || !preview.plan || preview.plan.hosts.length !== 1 || preview.plan.hosts[0].role !== 'server' || preview.plan.hosts[0].nodeId !== 'server') throw new Error('archived recovery preview differs from the exact frozen server authorization')
  const host = preview.plan.hosts[0]
  for (const target of targets) {
    const release = input.spec.releases.find(item => item.componentId === target.componentId)
    const components = host.components.filter((item: any) => item.release.componentId === target.componentId)
    if (!release || components.length !== 1 || !components[0].enabled || components[0].release.version !== release.version || components[0].release.sha256 !== release.sha256) throw new Error(`archived recovery plan differs from frozen release: ${target.componentId}`)
  }
  if (host.components.some((item: any) => item.change && !enabled.includes(item.release.componentId))
    || record.execution && (record.execution.withdrawnAt || record.execution.error || record.execution.hosts.some((item: any) => item.error || ['failed', 'rolled-back', 'superseded', 'revoked'].includes(item.phase)))) throw new Error('archived recovery preview has extra changes or a terminal failed execution')
  if (originalId && originalId !== id) {
    const original = await runBusinessControl(input, ['deployments', 'show', '--id', originalId])
    const withdrawn = original.preview?.withdrawnAt && (!original.execution || original.execution.withdrawnAt && original.execution.hosts?.length
      && original.execution.hosts.every((item: any) => ['completed', 'failed', 'rolled-back', 'superseded', 'revoked'].includes(item.phase)))
    const rolledBack = !original.preview?.withdrawnAt && !original.execution?.withdrawnAt && original.execution?.hosts?.length === 1
      && original.execution.hosts[0].nodeId === 'server' && original.execution.hosts[0].phase === 'rolled-back'
    if (original.preview?.id !== originalId || !(withdrawn || rolledBack) || !selectionMatches(original.preview.requestSelection) || !selectionMatches(original.preview.selection) || original.preview.createdBy !== preview.createdBy
      || !isDeepStrictEqual(original.preview.createdActor, preview.createdActor)) throw new Error('original archived deployment must be withdrawn and settled or rolled back before binding a successor')
    return { preview, previousPreviewId: originalId }
  }
  return { preview }
}

export function businessServerAction(installed: Record<string, string> | undefined, values: Record<string, string>, release: string,
  infrastructure: RemoteBusinessInput['infrastructure'], storageAction: string, installedHosts?: Partial<Record<'control' | 'business', Record<string, string>>>, materialsPresent = true): 'retain' | 'install' {
  const runtime = infrastructure?.runtime, materials = infrastructure?.materials, installation = infrastructure?.installation
  const identityMatches = !infrastructure || installed?.ICODE_SERVER_RUNTIME_VERSION === runtime!.version
    && installed.ICODE_SERVER_RUNTIME_SHA256 === runtime!.sha256
    && (!materials || materialsPresent && installed.ICODE_SERVER_DEPLOYMENT_VERSION === materials.version && installed.ICODE_SERVER_DEPLOYMENT_SHA256 === materials.sha256 && installed.ICODE_SERVER_INSTALL_MATERIALS === materials.sha256)
    && (!installation || installed.ICODE_SERVER_INSTALL_MATERIALS === installation.materialsSha256)
    && Object.entries(infrastructure.hosts ?? {}).every(([role, identity]) => installedHosts?.[role as 'control' | 'business']?.ICODE_COMPONENT_VERSION === identity.version
      && installedHosts?.[role as 'control' | 'business']?.ICODE_COMPONENT_SHA256 === identity.sha256)
  return storageAction !== 'create' && installed?.ICODE_TEAMS_VERSION === release && identityMatches
    && Object.entries(values).every(([key, value]) => serverInstallationDerivedKeys.has(key) || installed[key] === value) ? 'retain' : 'install'
}

async function optionalFile(file: string): Promise<Buffer | undefined> {
  try {
    const info = await lstat(file)
    if (!info.isFile()) throw new Error('business resource must be a regular file')
    return await readFile(file)
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

async function privateWrite(file: string, content: string, uid: number) {
  await mkdir(join(file, '..'), { recursive: true, mode: 0o700 })
  const temporary = `${file}.business-candidate`
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600, flush: true })
  try { await chown(temporary, uid, uid); await rename(temporary, file) }
  finally { await rm(temporary, { force: true }) }
}

export async function reconcileBusinessStorage(spec: Pick<BusinessDeploymentSpec, 'objectStorage'>, values: Record<string, string>, content: string | undefined, apply: boolean) {
  const file = spec.objectStorage
  if (!file) {
    if (content !== undefined || values.ICODE_OBJECT_STORAGE_CONFIG_FILE || values.ICODE_OBJECT_STORAGE_KEYS_DIRECTORY) throw new Error('undeclared object storage configuration')
    return { action: 'disabled' as const }
  }
  if (content === undefined || values.ICODE_OBJECT_STORAGE_CONFIG_FILE !== file.target) throw new Error('object storage configuration path or content is missing')
  checkBusinessStorageContent(file, content)
  if ((values.ICODE_OBJECT_STORAGE_KEYS_DIRECTORY || undefined) !== file.keysDirectory) throw new Error('object storage key directory differs from generated specification')
  if (file.keysDirectory) {
    const keysDirectory = file.keysDirectory
    const checkKeys = async () => {
      const info = await lstat(keysDirectory)
      if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o755) throw new Error('object storage key directory has incorrect ownership or permissions')
    }
    try { await checkKeys() }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (apply) {
        await mkdir(keysDirectory, { recursive: true, mode: 0o755 })
        await chmod(keysDirectory, 0o755)
        await checkKeys()
      }
    }
  }
  const parent = join(file.target, '..')
  const checkDirectory = async () => {
    const info = await lstat(parent)
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o755) throw new Error('object storage configuration directory has incorrect ownership or permissions')
  }
  try { await checkDirectory() }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const current = await optionalFile(file.target)
  if (current) {
    if (!current.equals(Buffer.from(content))) throw new Error('immutable object storage configuration differs')
    const info = await lstat(file.target)
    if (info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o644) throw new Error('object storage configuration has incorrect ownership or permissions')
    return { action: 'retain' as const, sha256: file.sha256 }
  }
  if (apply) {
    const created = await mkdir(parent, { recursive: true, mode: 0o755 })
    if (created !== undefined) await chmod(parent, 0o755)
    await checkDirectory()
    const candidate = `${file.target}.business-candidate`
    await writeFile(candidate, content, { flag: 'wx', mode: 0o644 })
    try { await chmod(candidate, 0o644); await link(candidate, file.target) }
    finally { await rm(candidate, { force: true }) }
  }
  return { action: 'create' as const, sha256: file.sha256 }
}

export async function verifyBusinessStorage(spec: Pick<BusinessDeploymentSpec, 'objectStorage'>, values: Record<string, string>, content: string | undefined, health: { objectStorage?: { configured?: boolean; configurationSha256?: string } }, secrets: Array<{ target: string; content: string }> = []) {
  const storage = await reconcileBusinessStorage(spec, values, content, false)
  if (spec.objectStorage) {
    if (storage.action !== 'retain' || health.objectStorage?.configured !== true || health.objectStorage.configurationSha256 !== spec.objectStorage.sha256) throw new Error('Business Host has not loaded the declared object storage configuration')
    const config = checkedObjectStorageConfig(JSON.parse(content!))
    for (const store of Object.values(config.stores)) {
      if (store.provider !== 'huawei-obs' || store.credentials.type !== 'ak-sk-file') continue
      const file = store.credentials.file, expected = secrets.find(secret => secret.target === file)
      if (!expected || JSON.stringify(await readObsKeyFile(file)) !== JSON.stringify(parseObsKeyPair(expected.content))) throw new Error('deployed OBS credential file differs from its declared content')
    }
  } else if (health.objectStorage?.configured) throw new Error('Business Host has undeclared object storage configuration')
  return storage
}

export function businessCertificateCheckArgs(certificate: string, hostname: string): string[] {
  const unbracketed = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  if (isIP(unbracketed) !== 0) return ['x509', '-in', certificate, '-noout', '-checkip', unbracketed]
  return ['x509', '-in', certificate, '-noout', '-checkhost', hostname]
}

export async function verifyBusinessCertificate(
  certificate: string,
  hostname: string,
  run: (file: string, args: string[]) => Promise<{ stdout: string }> = exec,
): Promise<void> {
  const result = await run('openssl', businessCertificateCheckArgs(certificate, hostname))
  if (!result.stdout.includes('does match certificate')) throw new Error('provided TLS certificate does not match the business domain')
}

async function probeExternalOrigins(ingress: BusinessDeploymentSpec['ingress']) {
  const origin = new URL(`https://${ingress.hostname}:${ingress.port}`).origin
  for (const endpoint of new Set([origin, ...(ingress.backendUrl ? [ingress.backendUrl] : [])])) {
    const health = await fetch(endpoint + '/health', { redirect: 'error', signal: AbortSignal.timeout(15_000) })
    if (!health.ok || !(await health.json() as { ok?: boolean }).ok) throw new Error('external Control ingress is unhealthy')
  }
}

async function ingress(input: RemoteBusinessInput, apply: boolean) {
  const { spec } = input
  if (spec.ingress.external) {
    const { hostname, port, certificate, backendUrl } = spec.ingress
    await verifyBusinessCertificate(certificate, hostname)
    await exec('openssl', ['x509', '-in', certificate, '-noout', '-checkend', '86400'])
    if (apply) await probeExternalOrigins(spec.ingress)
    return { changed: false, external: true, hostname, port, backendUrl }
  }
  const file = `/etc/nginx/sites-available/${spec.ingress.site}`
  const link = `/etc/nginx/sites-enabled/${spec.ingress.site}`
  const previous = await optionalFile(file)
  const marker = `# Managed Teams business instance: ${spec.instance}\n`
  if (previous && !previous.toString().startsWith(marker) && hash(previous) !== spec.ingress.previousSha256) throw new Error('existing nginx site requires its exact previousSha256 to establish ownership')
  let priorLink: string | undefined
  try { priorLink = await readlink(link) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('nginx enabled site must be a symlink') }
  if (priorLink && priorLink !== file) throw new Error('nginx enabled site points to another resource')
  for (const site of await readdir('/etc/nginx/sites-enabled')) {
    if (site === spec.ingress.site) continue
    const source = await readFile(`/etc/nginx/sites-enabled/${site}`, 'utf8')
    const ports = [...source.matchAll(/\blisten\s+([^;]+);/g)].map(match => Number(match[1].trim().split(/\s+/)[0].split(':').at(-1)))
    if (!ports.includes(spec.ingress.port)) continue
    for (const names of source.matchAll(/\bserver_name\s+([^;]+);/g)) {
      if (names[1].trim().split(/\s+/).includes(spec.ingress.hostname)) throw new Error('configured domain is already served by another nginx site')
    }
  }
  await verifyBusinessCertificate(spec.ingress.certificate, spec.ingress.hostname)
  await exec('openssl', ['x509', '-in', spec.ingress.certificate, '-noout', '-checkend', '86400'])
  if (!(await stat(spec.ingress.certificateKey)).isFile()) throw new Error('provided TLS private key is unavailable')
  const changed = !previous?.equals(Buffer.from(input.nginx)) || !priorLink
  if (changed && apply) {
    const backup = join(input.staging, 'previous-nginx.conf')
    if (previous) await writeFile(backup, previous, { mode: 0o600 })
    try {
      await privateWrite(file, input.nginx, 0)
      if (!priorLink) await symlink(file, link)
      await exec('nginx', ['-t'])
      await exec('systemctl', ['reload', 'nginx'])
    } catch (error) {
      try {
        if (previous) await privateWrite(file, previous.toString(), 0)
        else await rm(file)
        if (!priorLink) await rm(link, { force: true })
        await exec('nginx', ['-t']); await exec('systemctl', ['reload', 'nginx'])
      } catch (recovery) { throw new AggregateError([error, recovery], 'nginx update and recovery failed; private backup retained') }
      throw error
    }
  }
  return { action: changed ? 'update' : 'retain' }
}

export async function runBusinessControl(input: Pick<RemoteBusinessInput, 'staging' | 'spec'>, args: string[]) {
  const waiting = args[0] === 'deployments' && args[1] === 'wait'
  const deploymentId = waiting ? args[args.indexOf('--id') + 1] : undefined
  for (;;) {
    try {
      const response = await exec(process.execPath, [join(input.staging, 'control-cli.js'), ...args, '--context', `deploy-${input.spec.instance}`, '--json'], { maxBuffer: 8 * 1024 * 1024 })
      const result = JSON.parse(response.stdout)
      if (waiting && (result.outcome || result.error || !result.hosts?.length
        || result.hosts.some((host: { phase: string; error?: string }) => host.phase !== 'completed' || host.error)
        || result.plan?.id !== deploymentId && result.requestId !== deploymentId)) throw new Error('Control deployment wait did not prove completion of the original deployment')
      return result
    } catch (error) {
      const failure = error as { code?: number; stdout?: string }
      if (!failure.stdout) throw error
      const result = JSON.parse(failure.stdout)
      if (waiting && failure.code === 4) {
        if (result.timeout !== true || result.deploymentId !== deploymentId || result.error || result.outcome) throw new Error('Control deployment timeout does not match the original deployment')
        continue
      }
      const failures = [result.error, ...((result.hosts ?? []).map((host: { error?: string }) => host.error))].filter(Boolean)
      throw new Error(`Control ${args.slice(0, 2).join(' ')} failed: ${failures.length ? failures.join('; ') : 'terminal result did not succeed'}`)
    }
  }
}

async function authenticate(input: RemoteBusinessInput, values: Record<string, string>) {
  await exec(process.execPath, [join(input.staging, 'control-cli.js'), 'contexts', 'set', `deploy-${input.spec.instance}`, '--server', values.ICODE_ARTIFACT_ARCHIVE_ORIGIN, '--environment', input.spec.purpose ?? (input.spec.environment === 'test' ? 'dev' : 'prod'), '--json'])
  await exec(process.execPath, [join(input.staging, 'control-cli.js'), 'auth', 'login', '--context', `deploy-${input.spec.instance}`, '--username', values.ICODE_ADMIN_USERNAME, '--json'],
    { env: { ...process.env, ICODE_TEAMS_CONTROL_PASSWORD: values.ICODE_ADMIN_PASSWORD } })
}

export async function businessDeploymentOverview(input: Pick<RemoteBusinessInput, 'staging' | 'spec'>) {
  const overview = await runBusinessControl(input, ['server', 'overview', ...(input.spec.releases ? ['--view', 'current'] : input.spec.purpose === 'main' ? ['--view', 'deployment'] : [])])
  if (input.spec.purpose === 'main' && !input.spec.releases && (overview.selection !== 'deployment-only' || input.spec.candidate && overview.candidateId !== input.spec.candidate.id)) throw new Error('Control deployment inspection differs from the fixed MAIN candidate')
  return overview
}

export async function businessDeploymentReleases(input: Pick<RemoteBusinessInput, 'staging' | 'spec'>, overview: Awaited<ReturnType<typeof businessDeploymentOverview>>) {
  return input.spec.releases ?? (input.spec.purpose === 'main' ? overview.releases : (await runBusinessControl(input, ['releases', 'list'])).releases)
}

export async function businessPluginDisable(input: Pick<RemoteBusinessInput, 'staging' | 'spec' | 'resumePreviewIds'>, overview: Awaited<ReturnType<typeof businessDeploymentOverview>>, apply: boolean) {
  const deployment = input.spec.deployment
  if (!deployment?.disabledPlugins?.length) return {}
  if (!overview.deploymentCapabilities?.environmentPlugins) throw new Error('Control must support environment plugins before applying this YAML')
  let id = apply ? deployment.disablePlanId : undefined
  if (!id) {
    const clients: Array<{ id: string; components: ComponentState[] }> = []
    const catalogInput = input.spec.releases ?? (Array.isArray((overview as { releases?: unknown }).releases) ? (overview as { releases: ReleaseManifest[] }).releases : undefined)
    const resolvedDisable = resolveEnvironmentPlugins({ defaults: [], disabled: deployment.disabledPlugins, config: {} }, catalogInput)
    const components = new Set([...resolvedDisable.disabledComponents, ...deployment.disabled])
    for (const retirement of input.spec.testRetirements ?? []) components.delete(retirement.componentId)
    const affected = clients.filter((node: { lifecycle?: string; components: Array<{ id: string; installation?: { enabled: boolean } }> }) => !['revoked', 'uninstalled'].includes(node.lifecycle ?? '') && node.components.some(item => components.has(item.id) && item.installation?.enabled))
    const hasEnabled = affected.length > 0 || overview.components.some((item: { id: string; installation?: { enabled: boolean } }) => components.has(item.id) && item.installation?.enabled)
    const journal = input.spec.purpose === 'main' && input.spec.candidate ? await mainTaskJournal(`/opt/icode-teams/${serverInstallationProfile(input.spec.environment, input.spec.purpose)}/main-tasks/${input.spec.candidate.id}`) : undefined
    const previous = await journal?.read('disable')
    if (!hasEnabled && !previous) return {}
    const args = ['--scope', 'server', '--plugins', deployment.disabledPlugins.join(','), '--plugin-action', 'disable', ...(affected.length ? ['--clients', affected.map((node: { id: string }) => node.id).join(',')] : [])]
    const preview = input.spec.purpose === 'main' && input.spec.candidate ? await requestMainPreview({ candidateId: input.spec.candidate.id, key: hash(`${input.spec.candidate.id}:disable`), name: 'disable', args,
      selection: { scope: 'server', nodeIds: [], targets: [], pluginIds: deployment.disabledPlugins, pluginAction: 'disable' }, requestIdentity: overview.deploymentCapabilities?.requestIdentity === true,
      journal: journal!, recoverId: input.resumePreviewIds?.disable, command: args => runBusinessControl(input, args) })
      : await runBusinessControl(input, ['deployments', 'preview', ...args])
    if (preview.error || preview.blockingReasons?.length || !preview.plan && !preview.predecessorIds?.length
      || typeof preview.id !== 'string' || !/^[a-f0-9]{64}$/.test(preview.id)) throw new Error('Control could not preview the requested plugin disable')
    if (previous) {
      const record = await runBusinessControl(input, ['deployments', 'show', '--id', preview.id])
      if (record.preview?.id !== preview.id || record.preview.error || record.preview.withdrawnAt || record.preview.supersededBy
        || record.execution?.error || record.execution?.withdrawnAt || record.execution?.hosts?.some((host: { phase: string; error?: string }) => host.error || ['failed', 'rolled-back'].includes(host.phase))) throw new Error(`original plugin disable requires recovery: ${preview.id}`)
      if (record.execution?.hosts?.length && record.execution.hosts.every((host: { phase: string }) => host.phase === 'completed')) {
        if (hasEnabled) throw new Error(`completed plugin disable no longer matches installed state: ${preview.id}`)
        return {}
      }
    }
    if (!apply) return { disablePreviewId: preview.id as string, disable: preview, selectionDeferredUntilDisable: true }
    id = String(preview.id)
  }
  await runBusinessControl(input, ['deployments', 'start', '--id', id])
  await runBusinessControl(input, ['deployments', 'wait', '--id', id, '--timeout', '180'])
  return { disableDeploymentId: id, disabled: 'verified', data: 'retained' }
}

export async function retireBusinessPlugins(input: Pick<RemoteBusinessInput, 'staging' | 'spec'>, targets: ComponentState[]) {
  const retired = []
  for (const before of targets) {
    const result = await runBusinessControl(input, ['components', 'disable', '--component', before.id])
    if (result.componentId !== before.id || result.disabled !== true) throw new Error(`Service plugin retirement was not acknowledged: ${before.id}`)
    const actual = await businessDeploymentOverview(input)
    if (actual.components.some((item: { id: string }) => item.id === before.id)) throw new Error(`Service plugin remains registered after retirement: ${before.id}`)
    retired.push({ componentId: before.id, installation: before.installation, status: 'disabled', data: 'retained' })
  }
  return retired
}

export function businessVerificationClientArtifact(spec: Pick<BusinessDeploymentSpec, 'purpose'>, releases: ReleaseManifest[]) {
  const release = releases.find(item => spec.purpose === 'main' ? isClientPlatformId(item.componentId) : item.clientInstall)
  if (!release) throw new Error('no published client artifact is available for download verification')
  return release
}

export async function prepareBusinessInstallation<T>(input: {
  root: string; state: string; selectionId: string; command(args: string[]): Promise<any>
}, prepare: () => Promise<T>): Promise<T> {
  if (!/^[a-f0-9]{64}$/.test(input.selectionId)) throw new Error('exact server installation selection required')
  const unlock = await acquireFileLock(join(input.root, '.server-install.lock'))
  try {
    const assertNoTransaction = async () => {
      const directory = await lstat(input.state)
      if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('installed server state must be a local directory')
      const pending = (await serverInstallStatus(input.root, input.state)).transactions
      if (pending.length) throw new Error(`original server installation requires recovery; installation hold retained: ${pending.map(item => item.transaction).join(',')}`)
    }
    await assertNoTransaction()
    const prepared = await prepare()
    await assertNoTransaction()
    const overview = await input.command(['server', 'overview', '--view', 'current'])
    if (overview.deploymentCapabilities?.serverInstallationHold !== true) throw new Error('installed Control must support the local server installation hold before deployment; perform its explicit Host upgrade first')
    const status = await readMainControlHold(overview.deploymentCapabilities, input.command)
    if (status.hold) {
      try {
        const original = await assertHostInstallationHold(input.state, status.hold.candidateId)
        if (!isDeepStrictEqual(original, status.hold)) throw new Error('original installation hold identity changed; retain it and recover the exact original installation')
        if (original.candidateId !== input.selectionId) {
          throw new Error('another task owns this installation; absence of an installer transaction does not prove that task ended. Prove its failure or completion and inspect installer --status before an explicit deployments main-hold --action reconcile with the exact previous hold identity')
        }
      } catch (error) {
        throw new Error(`installation hold ${status.hold.candidateId} owned by ${status.hold.createdBy} at ${status.hold.createdAt} requires exact recovery; inspect deployments main-hold-status and the server installer's --status before retrying: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }
    const result = await input.command(['deployments', 'main-hold', '--action', 'acquire', '--candidate', input.selectionId])
    if (result?.candidateId !== input.selectionId || result.held !== true) throw new Error('Control did not acknowledge the exact installation hold acquisition')
    return prepared
  } finally { await unlock() }
}

export function verifyBusinessCatalogOrigins(
  releases: ReadonlyArray<{ npmArtifact?: { registry: string }; publisher?: string }> | undefined,
  configuredRegistry: string,
  feedScopes: ReadonlySet<string> = new Set(),
): void {
  if (!releases?.length || releases.some(release => release.npmArtifact
    ? release.npmArtifact.registry !== configuredRegistry
    : !(typeof release.publisher === 'string' && feedScopes.has(release.publisher)))) {
    throw new Error('runtime catalog does not belong to the configured registry')
  }
}

export async function remoteBusiness(input: RemoteBusinessInput): Promise<Record<string, unknown>> {
  const spec = checkedBusinessSpec(input.spec)
  const retirementSource = () => {
    if (spec.testRetirements) return { id: serverReleaseSelectionId(spec.releases!), retirements: spec.testRetirements, components: spec.releases!.map(release => ({ release })) }
    if (!input.candidateContent || !spec.candidate) throw new Error('plugin retirement requires a fixed deployment selection')
    const candidate = checkedMainCandidate(JSON.parse(input.candidateContent))
    if (candidate.id !== spec.candidate.id) throw new Error('plugin retirement candidate differs')
    return candidate
  }
  if (process.getuid?.() !== 0) throw new Error('business deployment requires root on the application host')
  if (!/^\/tmp\/icode-business\.[A-Za-z0-9]+$/.test(input.staging)) throw new Error('invalid business staging directory')
  const values = stackValues(input.stack)
  checkBusinessStorageSecrets(spec, input.objectStorage, input.secrets)
  const profile = serverInstallationProfile(spec.environment, spec.purpose)
  const root = `/opt/icode-teams/${profile}`
  if (values.ICODE_DEPLOYMENT_ENVIRONMENT !== spec.environment || values.ICODE_DEPLOYMENT_ROOT !== root
    || profile === 'main' && (values.COMPOSE_PROJECT_NAME !== 'icode-teams-main' || values.ICODE_STATE_ROOT !== '/var/lib/icode-teams/main')
    || !values.ICODE_STATE_ROOT?.startsWith('/var/lib/icode-teams/') || values.ICODE_STATE_ROOT.split('/').includes('..')) throw new Error('business installation roots do not match the instance')
  if (spec.ingress.external && ['plan', 'verify'].includes(input.action)) {
    const units = await exec('systemctl', ['list-units', '--plain', '--no-legend', '--state=running', 'icode-teams-updater@*.service'])
    const active = units.stdout.trim().split(/\n/).filter(Boolean).map(line => line.trim().split(/\s+/)[0])
    if (active.some(unit => unit !== `icode-teams-updater@${profile}.service`)) throw new Error('another updater is active on this external ingress host')
  }
  const runtimeSeeds = async (apply: boolean, verify = false) => {
    const declared = spec.runtime?.seeds ?? []
    if ((input.runtimeFiles?.length ?? 0) !== declared.length || new Set(input.runtimeFiles?.map(file => `${file.componentId}/${file.path}`)).size !== declared.length) throw new Error('runtime seed transport inventory differs')
    const results = []
    for (const seed of declared) {
      const file = input.runtimeFiles?.find(file => file.componentId === seed.componentId && file.path === seed.path)
      if (!file) throw new Error('runtime seed transport is missing')
      results.push(await reconcileRuntimeSeed({ root, state: values.ICODE_STATE_ROOT, ...seed, content: file.content, apply, verify }))
    }
    return results
  }
  const migrations = async (action: 'plan' | 'apply' | 'verify') => {
    const declared = spec.migrations ?? []
    if ((input.migrationPrograms?.length ?? 0) !== declared.length || new Set(input.migrationPrograms?.map(program => program.componentId)).size !== declared.length) throw new Error('migration transport inventory differs')
    const releases = spec.releases ?? (input.candidateContent ? checkedMainCandidate(JSON.parse(input.candidateContent)).components.map(item => item.release) : [])
    const results = []
    for (const migration of declared) {
      assertMigrationRelease(migration, releases)
      const program = input.migrationPrograms?.find(program => program.componentId === migration.componentId)
      const connection = values[migration.connectionEnvironment]
      if (!program || !connection) throw new Error('migration program or connection is missing')
      results.push(await reconcileDeploymentMigration({ root, staging: input.staging, migration, program: program.content,
        connection: hostDatabaseConnection(connection, input.databaseConnection, spec.database.probePort), action, nodeOptions: values.ICODE_BUSINESS_NODE_OPTIONS }))
    }
    return results
  }
  const markerFile = join(root, 'business-instance.json')
  const marker = await optionalFile(markerFile)
  if (marker && JSON.parse(marker.toString()).instance !== spec.instance) throw new Error('application installation belongs to another instance')
  const existing = await optionalFile(join(root, 'stack.env'))
  for (const otherProfile of ['test', 'main', 'prod'].filter(value => value !== profile)) {
    const other = await optionalFile(`/opt/icode-teams/${otherProfile}/stack.env`)
    if (!other) continue
    const unrelated = stackValues(other.toString())
    if (profile === 'main' && unrelated.ICODE_INSTANCE_PURPOSE === 'main') throw new Error('MAIN installation naming requires explicit state-preserving relocation before deployment')
    for (const key of ['COMPOSE_PROJECT_NAME', 'ICODE_STATE_ROOT', 'ICODE_DEPLOYMENT_ROOT', 'ICODE_ARTIFACT_ARCHIVE_ROOT_HOST', 'ICODE_CONTROL_BIND_PORT', 'ICODE_BUSINESS_BIND_PORT']) {
      if (values[key] && unrelated[key] === values[key]) throw new Error(`business resource conflicts with another environment: ${key}`)
    }
  }
  if (existing) {
    const current = stackValues(existing.toString())
    rejectLegacyAnalyticsDatabase(current)
    for (const key of ['COMPOSE_PROJECT_NAME', 'ICODE_DEPLOYMENT_ENVIRONMENT', 'ICODE_STATE_ROOT', 'ICODE_DEPLOYMENT_ROOT']) {
      if (current[key] !== values[key]) throw new Error('existing application installation has conflicting identity or state paths')
    }
  }
  if (spec.testRetirements && !values.ICODE_PLUGIN_FEED_FILE && await optionalFile(join(root, 'config', 'private-plugins.json'))) {
    throw new Error('TEST without extension sources requires removal of the implicit plugin feed configuration')
  }
  const apply = input.action === 'prepare'
  const prepare = async () => {
    if (spec.candidate) {
      if (!input.candidateContent) throw new Error('main candidate content is missing')
      const candidate = checkedMainCandidate(JSON.parse(input.candidateContent))
      if (candidate.id !== spec.candidate.id) throw new Error('main candidate transport identity differs')
      const candidatePath = join(root, 'config', `${candidate.id}.json`)
      const previous = await optionalFile(candidatePath)
      if (previous && !previous.equals(Buffer.from(input.candidateContent))) throw new Error('main candidate file is immutable')
      if (apply && !previous) {
        await mkdir(join(root, 'config'), { recursive: true, mode: 0o755 })
        const directory = await lstat(join(root, 'config'))
        if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o777) !== 0o755) throw new Error('main candidate directory ownership or permissions differ')
        await privateWrite(candidatePath, input.candidateContent, 0)
        await chmod(candidatePath, 0o644)
      }
      if (previous) {
        const info = await lstat(candidatePath)
        if (info.uid !== 0 || (info.mode & 0o777) !== 0o644) throw new Error('main candidate file ownership or permissions differ')
      }
    }
    if (spec.releases) {
      const installationReleases = serverInstallationReleases(spec.releases, spec.purpose)
      const selectionId = serverReleaseSelectionId(installationReleases)
      if (values.ICODE_SERVER_RELEASES_FILE !== `/run/icode-instance/${selectionId}.releases.json`) throw new Error('stack archive selection differs')
      const file = join(root, 'config', `${selectionId}.releases.json`), content = JSON.stringify(installationReleases)
      const previous = await optionalFile(file)
      if (previous && previous.toString() !== content) throw new Error('archived server selection is immutable')
      if (apply && !previous) {
        await mkdir(join(root, 'config'), { recursive: true, mode: 0o755 })
        await privateWrite(file, content, 0); await chmod(file, 0o644)
      }
    }
    if (input.action === 'plan' || apply) {
      const seeds = await runtimeSeeds(apply)
      const databaseMigrations = await migrations('plan')
      const storage = await reconcileBusinessStorage(spec, values, input.objectStorage, apply)
      await exec('docker', ['compose', 'version']); await exec('nginx', ['-t']); await exec('unzip', ['-v'])
      const url = new URL(values.ICODE_NPM_REGISTRY)
      const contract = await fetch(new URL('-/teams-publication-contract', url), { redirect: 'error', signal: AbortSignal.timeout(20_000) })
      if (!contract.ok) throw new Error('provided npm publication endpoint is unavailable')
      const db = await prepareBusinessDatabase(input.databaseConnection, spec.database.name, spec.database.probePort)
      if ((values.ICODE_DATABASE_URL || values.ICODE_PG_URL) !== db.connection || (values.ICODE_DATABASE_URL && values.ICODE_PG_URL)) throw new Error('runtime connection differs from declared business database')
      const changes: string[] = []
      if (values.ICODE_PLUGIN_FEED_KEYS_DIRECTORY) {
        const feedKeysDir = values.ICODE_PLUGIN_FEED_KEYS_DIRECTORY
        if (!new RegExp(`^/opt/icode-teams/${profile}-feed-keys/[a-f0-9]{64}$`).test(feedKeysDir)) {
          throw new Error('invalid plugin feed key directory')
        }
        const parent = join(feedKeysDir, '..')
        const checkFeedDir = async (dir: string) => {
          const info = await lstat(dir)
          if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o755) {
            throw new Error('plugin feed key directory has incorrect ownership or permissions')
          }
        }
        try { await checkFeedDir(feedKeysDir) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          if (apply) {
            await mkdir(parent, { recursive: true, mode: 0o755 })
            await chmod(parent, 0o755)
            await mkdir(feedKeysDir, { recursive: true, mode: 0o755 })
            await chmod(feedKeysDir, 0o755)
            await checkFeedDir(feedKeysDir)
          }
        }
      }
      for (const secret of input.secrets) {
        if (!spec.secrets.some(item => item.target === secret.target)) throw new Error('undeclared credential destination')
        try { if (!(await lstat(join(secret.target, '..'))).isDirectory()) throw new Error('credential directory must not be a symlink or another resource') }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        const current = await optionalFile(secret.target)
        if (current && !current.equals(Buffer.from(secret.content))) throw new Error('existing credential differs; explicit rotation is required before deployment')
        if (!current) { changes.push(secret.target); if (apply) await privateWrite(secret.target, secret.content, 1000) }
        else {
          const info = await lstat(secret.target)
          if (info.uid !== 1000 || (info.mode & 0o777) !== 0o600) throw new Error('existing credential has incorrect owner or permissions')
        }
      }
      const site = await ingress(input, false)
      if (apply) await privateWrite(markerFile, JSON.stringify({ schema: 1, instance: spec.instance, environment: spec.environment }), 0)
      const installed = existing ? stackValues(existing.toString()) : undefined
      const installedHosts: Partial<Record<'control' | 'business', Record<string, string>>> = {}
      const hosts: Record<string, { version: string; sha256: string; action: 'install' | 'retain' }> = {}
      for (const role of ['control', 'business'] as const) {
        const selected = input.infrastructure?.hosts?.[role]
        if (!selected) continue
        const actual = existing ? stackValues((await readFile(join(root, 'components', `${role}-host`, 'identity.env'))).toString()) : undefined
        installedHosts[role] = actual
        hosts[role] = { ...selected, action: actual?.ICODE_COMPONENT_VERSION === selected.version && actual.ICODE_COMPONENT_SHA256 === selected.sha256 ? 'retain' : 'install' }
      }
      const materialsPresent = input.infrastructure?.materials
        ? await lstat(join(root, 'materials', `${input.infrastructure.materials.sha256}.zip`)).then(info => info.isFile(), error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
          throw error
        })
        : true
      const same = businessServerAction(installed, values, spec.release, input.infrastructure, storage.action, installedHosts, materialsPresent) === 'retain'
      return { initialized: Boolean(existing), platform: `${process.platform}-${process.arch}`, database: { name: db.database, action: db.action }, runtimeSeeds: seeds, databaseMigrations, credentialsToCreate: changes, objectStorage: storage, ingress: site, server: same ? 'retain' : 'install', ...(input.infrastructure ? { infrastructure: {
        runtime: { ...input.infrastructure.runtime, action: installed?.ICODE_SERVER_RUNTIME_SHA256 === input.infrastructure.runtime.sha256 ? 'retain' : 'install' },
        ...(input.infrastructure.installation ? { installation: { ...input.infrastructure.installation, action: same ? 'retain' : 'install' } } : {}),
        ...(input.infrastructure.materials ? { materials: { ...input.infrastructure.materials, action: materialsPresent && installed?.ICODE_SERVER_DEPLOYMENT_SHA256 === input.infrastructure.materials.sha256 ? 'retain' : 'install' } } : {}),
        ...(Object.keys(hosts).length ? { hosts } : {}),
        applications: existing && installed?.ICODE_SERVER_RUNTIME_VERSION ? 'component-deployment' : 'initialize-then-component-deployment',
      } } : {}) }
    }
  }
  const installationId = spec.candidate?.id ?? (spec.releases ? serverReleaseSelectionId(serverInstallationReleases(spec.releases, spec.purpose)) : undefined)
  if (apply && existing && installationId) {
    await authenticate(input, values)
    return prepareBusinessInstallation({ root, state: values.ICODE_STATE_ROOT, selectionId: installationId, command: args => runBusinessControl(input, args) }, async () => {
      const result = await prepare()
      if (!result) throw new Error('server installation preparation did not produce its installation plan')
      return result
    })
  }
  const prepared = await prepare()
  if (prepared) return prepared
  if (input.action === 'migrate') return { migrations: await migrations('apply') }
  if (input.action === 'ingress') return { ingress: await ingress(input, true) }
  if (input.action === 'retirement-plan' && !existing) return { candidateId: spec.candidate?.id, targets: [] }
  if (input.action === 'disable-selection' && !existing) return { plugins: [] }
  await authenticate(input, values)
  if (input.action === 'inspect') {
    if (!existing) throw new Error('MAIN component deployment requires an installed server; use the explicit bootstrap route first')
    const overview = await runBusinessControl(input, ['server', 'overview', '--view', 'current'])
    const hold = await readMainControlHold(overview.deploymentCapabilities, args => runBusinessControl(input, args))
    return { overview, installation: await serverInstallStatus(root, values.ICODE_STATE_ROOT), hold }
  }
  if (input.action === 'retirement-plan') {
    const candidate = retirementSource()
    const actual = await runBusinessControl(input, ['server', 'overview', '--view', 'current'])
    const declared = new Set((candidate.retirements ?? []).filter(item => item.host === 'service').map(item => item.componentId))
    for (const component of actual.components) if (spec.candidate && component.installation?.enabled && !declared.has(component.id)
      && !candidate.components.some(item => item.release.componentId === component.id)) throw new Error(`enabled server component has no target or retirement declaration: ${component.id}`)
    return { candidateId: candidate.id, targets: pluginRetirementTargets(candidate, actual.components, 'service') }
  }
  if ((spec.candidate || spec.releases) && ['disable-selection', 'disable-plugins', 'selection', 'retirements', 'plugins'].includes(input.action)) {
    const unlock = await acquireFileLock(join(root, '.server-install.lock'))
    try {
      const pending = (await readdir(values.ICODE_STATE_ROOT)).filter(name => name.startsWith('.server-install-'))
      if (pending.length) throw new Error(`original server installation requires recovery; installation hold retained: ${pending.join(',')}`)
      await runBusinessControl(input, ['deployments', 'main-hold', '--action', 'release', '--candidate', installationId!])
    } finally { await unlock() }
  }
  const overview = await businessDeploymentOverview(input)
  const settingScope = (componentId: string) => {
    const frozen = spec.testRetirements && spec.releases?.find(item => item.componentId === componentId)
    return frozen?.businessScope?.role ?? (componentId.endsWith('-server') ? 'server' : 'client')
  }
  if (input.action === 'disable-plugins') return businessPluginDisable(input, overview, true)
  if (input.action === 'retirements') {
    const candidate = retirementSource()
    const targets = pluginRetirementTargets(candidate, overview.components, 'service')
    if (!input.retirementBaseline) throw new Error('plugin retirement requires its preflight installation facts')
    for (const before of input.retirementBaseline) {
      const actual = overview.components.find((item: { id: string }) => item.id === before.id)
      if (!actual && spec.testRetirements) continue
      if (!actual || actual.version !== before.version || actual.installation?.digest !== before.installation?.digest || actual.installation?.artifactSha256 !== before.installation?.artifactSha256) throw new Error(`retirement installation changed since preflight: ${before.id}`)
    }
    if (targets.some(target => !input.retirementBaseline!.some(before => before.id === target.id))) throw new Error('retirement installations changed since preflight')
    const retired = await retireBusinessPlugins(input, targets)
    return { candidateId: candidate.id, retired }
  }
  if (input.action === 'selection' || input.action === 'disable-selection') {
    const deployment = spec.deployment!
    if (input.action === 'selection' && deployment.defaultPlugins !== undefined && !overview.deploymentCapabilities?.environmentPlugins) throw new Error('Control must support environment plugins before applying this YAML')
    const disable = await businessPluginDisable(input, overview, false)
    if (disable.disablePreviewId) return { plugins: spec.plugins, ...disable }
    if (input.action === 'disable-selection') return { plugins: spec.plugins }
    if (deployment.strategy === 'latest' && !overview.deploymentCapabilities?.latestTargets) throw new Error('installed Control does not support latest domain roots; upgrade its published Host before using this strategy')
    if (Object.keys(deployment.settings).length && !overview.deploymentCapabilities?.runtimeConfiguration) throw new Error('installed Control does not support managed domain configuration')
    if (deployment.disabled.some(id => overview.components.some((item: { id: string; installation?: { enabled: boolean } }) => item.id === id && item.installation?.enabled)) && !overview.deploymentCapabilities?.domainDisable) throw new Error('installed Control does not support managed domain disabling')
    if (spec.releases) {
      const targets = input.targets!
      if (!targets?.length || !['control-host', 'business-host'].every(id => targets.some(item => item.componentId === id))) throw new Error('frozen server target set is incomplete')
      const releasesId = serverReleaseSelectionId(spec.releases)
      const selectionId = spec.testRetirements?.length ? hash(JSON.stringify({ releasesId, retirements: spec.testRetirements })) : releasesId
      let preview: any, previousPreviewId: string | undefined
      if (input.resumePreviewIds?.server) {
        ({ preview, previousPreviewId } = await recoverArchivedServerPreview(input))
      } else {
        const requestId = spec.requestScope ? hash(`${selectionId}:${spec.requestScope}`) : selectionId
        const journal = await mainTaskJournal(join(root, 'server-tasks', requestId))
        let request = await journal.read<{ expiresAt: string }>('request')
        if (!request) { request = { expiresAt: new Date(Date.now() + 86_400_000).toISOString() }; await journal.save('request', request) }
        const args = ['deployments', 'preview', '--scope', 'server', '--targets', targets.map(item => `${item.componentId}@${item.version}`).join(','), '--enable-components', targets.map(item => item.componentId).join(','),
          '--request-key', hash(`${requestId}:server`), '--request-expires-at', request.expiresAt]
        preview = await runBusinessControl(input, args)
      }
      if (preview.error || preview.blockingReasons?.length || preview.operationConflicts?.length || !preview.plan) throw new Error(`Control rejected frozen server targets; inspect preview ${preview.id}`)
      for (const target of targets) if (!preview.plan.hosts.some((host: { role: string; components: Array<{ enabled: boolean; release: ReleaseManifest }> }) => host.role === 'server' && host.components.some(item => item.enabled && item.release.componentId === target.componentId && item.release.version === target.version
        && item.release.sha256 === spec.releases!.find(release => release.componentId === target.componentId)!.sha256))) throw new Error(`server preview omits required component: ${target.componentId}`)
      return { previewId: preview.id, ...(previousPreviewId ? { previousPreviewId } : {}), targets, plugins: targets.filter(item => item.componentId.endsWith('-server')) }
    }
    if (input.candidateContent) {
      const candidate = checkedMainCandidate(JSON.parse(input.candidateContent))
      const targets = input.targets ?? await mainEnvironmentTargets(candidate, { defaults: deployment.defaultPlugins ?? [], disabled: deployment.disabledPlugins ?? [], config: {} }, 'server', overview.components)
      const preview = await requestMainPreview({ candidateId: candidate.id, key: hash(`${candidate.id}:server`), name: 'server',
        args: ['--scope', 'server', '--targets', targets.map(item => `${item.componentId}@${item.version}`).join(','), '--enable-components', targets.map(item => item.componentId).join(',')],
        selection: { scope: 'server', nodeIds: [], targets, enableTargets: targets.map(item => item.componentId) }, requestIdentity: overview.deploymentCapabilities?.requestIdentity === true,
        journal: await mainTaskJournal(join(root, 'main-tasks', candidate.id)), recoverId: input.resumePreviewIds?.server, command: args => runBusinessControl(input, args) })
      if (preview.error || preview.blockingReasons?.length || preview.compatibilityWarnings?.length || preview.operationConflicts?.length || !preview.plan) throw new Error(`Control rejected the complete MAIN target; inspect preview ${preview.id}`)
      for (const target of targets) if (!preview.plan.hosts.some((host: { role: string; components: Array<{ enabled: boolean; release: { componentId: string; version: string } }> }) => host.role === 'server' && host.components.some(item => item.enabled && item.release.componentId === target.componentId && item.release.version === target.version))) throw new Error(`MAIN preview omits required component: ${target.componentId}`)
      return { previewId: preview.id, targets, plugins: targets.filter(item => item.componentId.endsWith('-server')) }
    }
    if (!deployment.components.length && !deployment.defaultPlugins?.length) return { plugins: [], disabled: deployment.disabled }
    const preview = await runBusinessControl(input, ['deployments', 'preview', '--scope', 'server', ...(deployment.strategy === 'latest'
      ? deployment.defaultPlugins ? ['--plugins', deployment.defaultPlugins.join(','), '--plugin-action', 'install'] : ['--all-latest', '--components', deployment.components.join(',')]
      : ['--targets', spec.plugins.map(target => `${target.componentId}@${target.version}`).join(','), ...(overview.components.some((item: { id: string; installation?: { enabled: boolean } }) => deployment.components.includes(item.id) && item.installation?.enabled === false) ? ['--enable-components', deployment.components.join(',')] : [])])])
    if (preview.error || preview.blockingReasons?.length || !preview.plan) throw new Error(`Control rejected the requested domain deployment; inspect preview ${typeof preview.id === 'string' && /^[a-f0-9]{64}$/.test(preview.id) ? preview.id : 'unavailable'}`)
    const planned = preview.plan.hosts.filter((host: { role: string }) => host.role === 'server').flatMap((host: { components: Array<{ release: { componentId: string; version: string } }> }) => host.components.map(item => item.release))
    const requested = deployment.strategy === 'latest' && deployment.defaultPlugins ? preview.selection.targets.map((item: { componentId: string }) => item.componentId) : deployment.components
    const plugins = requested.map((componentId: string) => {
      const release = planned.find((item: { componentId: string }) => item.componentId === componentId)
      const installed = overview.components.find((item: { id: string }) => item.id === componentId)
      if (!release && !installed) throw new Error(`Control did not resolve enabled domain ${componentId}`)
      return { componentId, version: release?.version ?? installed.version }
    })
    return { previewId: preview.id, plugins }
  }
  if (input.action === 'plugins') {
    if (spec.deployment) {
      if (spec.deployment.disablePlanId) throw new Error('environment plugin disable must complete before deploying plugins')
      if (spec.deployment.planId) {
        await runBusinessControl(input, ['deployments', 'start', '--id', spec.deployment.planId])
        await runBusinessControl(input, ['deployments', 'wait', '--id', spec.deployment.planId, '--timeout', '180'])
      }
      for (const componentId of spec.deployment.disabledPlugins === undefined ? spec.deployment.disabled : []) {
        if (overview.components.some((component: { id: string; installation?: { enabled: boolean } }) => component.id === componentId && component.installation?.enabled)) await runBusinessControl(input, ['components', 'disable', '--component', componentId])
      }
      const desired = Object.entries(spec.deployment.settings)
      if (desired.length) {
        const reports = await runBusinessControl(input, ['config', 'list'])
        for (const [componentId, settings] of desired) {
          const scope = settingScope(componentId)
          const previous = reports.desired.find((item: { componentId: string; values: unknown; scope: string }) => item.scope === scope && item.componentId === componentId)
          const report = reports.serverReports.find((item: { componentId: string; appliedRevision: number; error?: string }) => item.componentId === componentId)
          if (previous && JSON.stringify(previous.values) === JSON.stringify(settings) && (scope === 'client' || report?.appliedRevision === previous.revision && !report.error)) continue
          const file = join(input.staging, `${componentId}-config.json`)
          await writeFile(file, JSON.stringify(settings), { mode: 0o600 })
          await runBusinessControl(input, ['config', 'apply', '--scope', scope, '--component', componentId, '--file', file])
        }
      }
      return { plugins: 'applied', deploymentId: spec.deployment.planId, configured: desired.map(([id]) => id), disabled: spec.deployment.disabled }
    }

    const targets = spec.plugins.filter(target => !overview.components.some((component: { id: string; version: string; health: string }) => component.id === target.componentId && component.version === target.version && component.health === 'healthy'))
    if (!targets.length) return { plugins: 'retained' }
    const preview = await runBusinessControl(input, ['deployments', 'preview', '--scope', 'server', '--targets', targets.map(target => `${target.componentId}@${target.version}`).join(',')])
    if (typeof preview.id !== 'string') throw new Error('Control returned an invalid deployment preview')
    await runBusinessControl(input, ['deployments', 'start', '--id', preview.id])
    await runBusinessControl(input, ['deployments', 'wait', '--id', preview.id, '--timeout', '180'])
    return { plugins: 'deployed', deploymentId: preview.id }
  }
  if (input.action !== 'verify') throw new Error('invalid business deployment action')
  const initializedSeeds = await runtimeSeeds(false, true)
  const verifiedMigrations = await migrations('verify')
  const pendingClientConfiguration: Array<{ componentId: string; nodeIds: string[]; status: 'not-run' }> = []
  if (spec.deployment?.defaultPlugins !== undefined && spec.deployment.disabledPlugins !== undefined) {
    const policy = await runBusinessControl(input, ['plugins', 'policy'])
    const sameIds = (left: string[], right: string[]) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
    if (!sameIds(policy.defaults, spec.deployment.defaultPlugins) || !sameIds(policy.disabled, spec.deployment.disabledPlugins)) throw new Error('environment plugin policy is not effective in Control')
    const disabled = new Set(spec.deployment!.disabledPlugins!.filter(id => !id.endsWith('-server')))
    for (const componentId of disabled) pendingClientConfiguration.push({ componentId, nodeIds: [], status: 'not-run' })
  }
  if (spec.deployment) {
    for (const componentId of spec.deployment.components) if (!overview.components.some((item: { id: string; health: string }) => item.id === componentId && item.health === 'healthy')) throw new Error(`enabled domain is not healthy: ${componentId}`)
    for (const componentId of spec.deployment.disabled) if (overview.components.some((item: { id: string; installation?: { enabled: boolean } }) => item.id === componentId && item.installation?.enabled)) throw new Error(`disabled domain remains enabled: ${componentId}`)
    if (Object.keys(spec.deployment.settings).length) {
      const reports = await runBusinessControl(input, ['config', 'list'])
      for (const [componentId, values] of Object.entries(spec.deployment.settings)) {
        const scope = settingScope(componentId)
        const desired = reports.desired.find((item: { componentId: string; scope: string }) => item.scope === scope && item.componentId === componentId)
        const report = reports.serverReports.find((item: { componentId: string }) => item.componentId === componentId)
        if (!desired || JSON.stringify(desired.values) !== JSON.stringify(values) || scope === 'server' && (report?.appliedRevision !== desired.revision || report.error)) throw new Error(`domain configuration is not applied: ${componentId}`)
        if (scope === 'client') pendingClientConfiguration.push({ componentId, nodeIds: [], status: 'not-run' })
      }
    }
  }
  if (spec.releases) {
    for (const release of spec.releases.filter(item => item.hostApi === 'server-host-v1' || ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(item.hostApi))) {
      const actual = overview.components.find((item: ComponentState) => item.id === release.componentId)
      if (!actual?.installation?.enabled || actual.health !== 'healthy' || actual.version !== release.version || actual.installation.version !== release.version || actual.installation.artifactSha256 !== release.sha256) throw new Error(`frozen server installation differs: ${release.componentId}`)
    }
  }
  if (input.candidateContent && spec.deployment) {
    const candidate = checkedMainCandidate(JSON.parse(input.candidateContent))
    const required = await mainEnvironmentTargets(candidate, { defaults: spec.deployment.defaultPlugins ?? [], disabled: spec.deployment.disabledPlugins ?? [], config: {} }, 'server', overview.components)
    assertMainTargetInstallations(candidate, required, overview.components)
  }
  await prepareBusinessDatabase(input.databaseConnection, spec.database.name, spec.database.probePort)
  for (const target of spec.plugins) {
    if (!overview.components.some((component: { id: string; version: string; health: string }) => component.id === target.componentId && component.version === target.version && component.health === 'healthy')) throw new Error(`selected business plugin is not healthy: ${target.componentId}`)
  }
  const verifiedComponents = spec.testRetirements ? overview.components.filter((component: ComponentState) => component.installation?.enabled === true) : overview.components
  if (!overview.updaterReady || !spec.releases && !overview.releaseDataReady || verifiedComponents.some((component: { health: string }) => component.health !== 'healthy')) throw new Error('business deployment is not ready')
  const releases = await businessDeploymentReleases(input, overview)
  const configuredFeedScopes = new Set<string>()
  if (values.ICODE_PLUGIN_FEED_FILE) {
    const feedSecret = input.secrets.find(secret => secret.target === values.ICODE_PLUGIN_FEED_FILE)
    if (!feedSecret) throw new Error('configured plugin feed file is missing from deployment secrets')
    for (const feed of normalizePluginFeeds(JSON.parse(feedSecret.content))) {
      configuredFeedScopes.add(pluginPackageName(feed))
    }
  }
  verifyBusinessCatalogOrigins(releases, values.ICODE_NPM_REGISTRY, configuredFeedScopes)
  const health = await fetch(`${values.ICODE_BUSINESS_HEALTH_URL}`, { signal: AbortSignal.timeout(20_000) })
  const healthState = await health.json() as { database?: { dialect: string; reachable: boolean }; pg?: { reachable?: boolean }; objectStorage?: { configured?: boolean; configurationSha256?: string } }
  const expectedDialect = input.databaseConnection.startsWith('mysql://') ? 'mysql' : input.databaseConnection.startsWith('sqlite:///') ? 'sqlite' : 'postgres'
  if (!health.ok || (expectedDialect === 'postgres' ? !healthState.pg?.reachable : healthState.database?.dialect !== expectedDialect || !healthState.database.reachable)) throw new Error('Business database health is not ready')
  const storage = await verifyBusinessStorage(spec, values, input.objectStorage, healthState, input.secrets)
  await exec('systemctl', ['is-active', `icode-teams-updater@${profile}.service`])
  if (spec.ingress.external) await probeExternalOrigins(spec.ingress)
  if (spec.ingress.updaterCaFile) {
    const service = `icode-teams-updater@${profile}.service`
    const pid = (await exec('systemctl', ['show', '--value', '-p', 'MainPID', service])).stdout.trim()
    if (!/^[1-9][0-9]*$/.test(pid)) throw new Error('updater has no running process')
    const env = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0')
    if (!env.includes('NODE_EXTRA_CA_CERTS=' + spec.ingress.updaterCaFile) || !env.includes('ICODE_DEPLOYMENT_ROOT=' + root)) throw new Error('updater does not use the configured instance and CA')
    if (!(await stat(spec.ingress.updaterCaFile)).isFile()) throw new Error('updater CA is unavailable')
  }
  const installed = stackValues((await readFile(join(root, 'stack.env'))).toString())
  for (const key of spec.runtime?.environment ?? []) if (installed[key] !== values[key]) throw new Error(`installed runtime environment differs: ${key}`)
  if (input.infrastructure && (installed.ICODE_SERVER_RUNTIME_VERSION !== input.infrastructure.runtime.version || installed.ICODE_SERVER_RUNTIME_SHA256 !== input.infrastructure.runtime.sha256
    || input.infrastructure.installation && installed.ICODE_SERVER_INSTALL_MATERIALS !== input.infrastructure.installation.materialsSha256
    || input.infrastructure.materials && (installed.ICODE_SERVER_DEPLOYMENT_VERSION !== input.infrastructure.materials.version || installed.ICODE_SERVER_DEPLOYMENT_SHA256 !== input.infrastructure.materials.sha256))) throw new Error('installed infrastructure differs from the deployment plan')
  if (installed.ICODE_TEAMS_VERSION !== spec.release) throw new Error('installed server version differs from the specification')
  if ((installed.ICODE_OBJECT_STORAGE_CONFIG_FILE ?? '') !== (values.ICODE_OBJECT_STORAGE_CONFIG_FILE ?? '')) throw new Error('installed object storage configuration differs from the specification')
  for (const role of ['control', 'business']) {
    const component = overview.components.find((item: { id: string }) => item.id === `${role}-host`)
    const published = releases.find((item: { componentId: string; version: string; sha256: string; hostApi: string }) => item.componentId === `${role}-host` && item.version === component?.version && item.sha256 === component?.installation?.artifactSha256 && item.hostApi === 'server-host-v1')
    if (!published) throw new Error(`installed ${role} Host identity is absent from the configured immutable publication catalog`)
  }
  await activateBusinessProduct(spec, args => runBusinessControl(input, args))
  return { ready: true, serverReady: true, ...(spec.products ? { products: spec.products } : {}), runtimeSeeds: initializedSeeds, migrations: verifiedMigrations, pendingClientConfiguration, version: spec.release, registry: values.ICODE_NPM_REGISTRY, catalogRevision: overview.catalogRevision,
    plugins: verifiedComponents.map((item: ComponentState) => ({ id: item.id, version: item.version, health: item.health,
      ...(spec.testRetirements ? { installation: { enabled: item.installation?.enabled } } : {}) })),
    updaterReady: true, databaseReachable: true, objectStorage: storage, clientValidation: 'not-run', businessAcceptance: 'not-run', ...(spec.releases ? { selectionId: serverReleaseSelectionId(spec.releases) } : {}) }
}

export async function activateBusinessProduct(spec: Pick<BusinessDeploymentSpec, 'products' | 'deployment'>, command: (args: string[]) => Promise<{ releaseId: string; deploymentId: string }>) {
  if (!spec.products?.server) return
  if (!spec.deployment?.planId) throw new Error('application activation requires the original server deployment identity')
  const product = await command(['releases', 'product-activate-server', '--version', spec.products.server.version, '--deployment-id', spec.deployment.planId])
  if (product.releaseId !== spec.products.server.id || product.deploymentId !== spec.deployment.planId) throw new Error('activated server application identity differs')
}

export async function readBusinessCommandInput(input: Readable): Promise<RemoteBusinessInput> {
  input.setEncoding('utf8')
  let source = ''
  for await (const chunk of input) source += chunk
  return JSON.parse(source) as RemoteBusinessInput
}

async function main() {
  try { process.stdout.write(JSON.stringify(await remoteBusiness(await readBusinessCommandInput(process.stdin))) + '\n') }
  catch (error) { process.stderr.write(JSON.stringify({ error: error instanceof Error ? error.message : 'business deployment failed' }) + '\n'); process.exitCode = 1 }
}
if (process.argv[1]?.endsWith('/business-remote.cjs')) void main()
