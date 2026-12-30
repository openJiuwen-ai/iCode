// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedStackDatabaseUrl, rejectLegacyAnalyticsDatabase } from './database-url.js'
import { checkedServerInstallationProfile, serverInstallationProfile, type ServerInstallationProfile, type InstancePurpose } from '../../contracts/deployment-policy.js'
import { resolveRuntimeEnvironmentPlugins } from '../../src/environment-plugins.js'
import { mainTaskJournal } from '../../src/main-task-journal.js'
import { assertHostInstallationHold, recoverServerInstall, serverInstallStatus } from './install-recovery.js'
import { assertServerStateCapacity, captureServerState, restoreServerState, verifyServerStateSnapshot, serverStateScope, type ServerRole, type ServerStateSnapshot } from './server-state.js'
import { affectedServerRoles } from './server-roles.js'
import { pruneHostProgramVersions, checkedHostProgramSelection } from '../../src/program-retention.js'
import { isDeepStrictEqual } from 'node:util'
import { X509Certificate } from 'node:crypto'
import { unpackServerRuntime, runtimeFileSha256, readServerRuntime, assertServerRuntimeRelease } from '../../../../../engineering/release/src/server-runtime.js'
import { checkedPluginMarketRegistry } from '../../../../../engineering/release/src/npm-artifacts.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { readServerDeployment } from '../../../../../engineering/release/src/server-deployment.js'
import { assertProductionServerInstall, assertCatalogServerUpdate, assertArchivedServerInstall, productionBootstrapPolicy } from './production-admission.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootstrapComponentIds, prepareBootstrapCandidates, readBootstrapCandidates } from './bootstrap-candidates.js'
import { composeEnvironment, replaceEnv } from './env-file.js'
import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { checkedPgUrl } from '../../../../../framework/shared/database-contracts/pg-url.js'
import { checkedDockerImageArchivePlatform, serverImagePlatform, serverImagePlatformForArchitecture } from '../../../../../engineering/release/src/docker-image-archive.js'
import { checkedObjectStorageConfig, checkedObsCredentialFile } from '../../../../../framework/shared/plugin-validation/object-storage-config.js'
import { readObsKeyFile } from '../../../../../framework/shared/plugin-validation/object-storage-key-file.js'
import { readPluginFeedConfig } from '../../../../../engineering/release/src/plugin-feed.js'
import { normalizePluginFeeds } from '../../../../../engineering/release/src/private-plugins.js'

const imagePattern = /^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[a-f0-9]{64}$/
const componentIdPattern = /^[a-z0-9][a-z0-9-]{0,127}$/

type Execute = (command: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv) => Promise<string | void>
const run: Execute = (command, args, cwd, env = process.env) => new Promise<string>((resolveRun, reject) => {
  const child = spawn(command, args, { cwd, env, stdio: ['inherit', 'pipe', 'inherit'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk) })
  child.once('error', reject)
  child.once('exit', code => code === 0 ? resolveRun(output) : reject(new Error(`${command} exited ${code}`)))
})

export interface FeishuComposeMounts {
  appId: string
  caBundleFile: string
}

function checkedBusinessExtraCaPath(file: string): string {
  if (!/^\/[A-Za-z0-9_./-]+$/.test(file) || file.split('/').slice(1).some(part => !part || part === '.' || part === '..')) {
    throw new Error('ICODE_BUSINESS_EXTRA_CA_CERTS_FILE must be an absolute file with an unambiguous mount path')
  }
  return file
}

export async function checkedBusinessExtraCaFile(file: string | undefined): Promise<string | undefined> {
  if (file === undefined || file === '') return undefined
  checkedBusinessExtraCaPath(file)
  const info = await lstat(file)
  if (!info.isFile() || !info.size || info.size > 1024 * 1024) throw new Error('ICODE_BUSINESS_EXTRA_CA_CERTS_FILE must be a nonempty regular file of at most 1 MiB')
  const readBit = info.uid === 1000 ? 0o400 : info.gid === 1000 ? 0o040 : 0o004
  if (!(info.mode & readBit)) {
    throw new Error('ICODE_BUSINESS_EXTRA_CA_CERTS_FILE must be readable by the Business container user (UID/GID 1000)')
  }
  const content = await readFile(file, 'utf8')
  const certificates = content.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g)
  if (!certificates?.length || certificates.reduce((remaining, certificate) => remaining.replace(certificate, ''), content).trim()) {
    throw new Error('ICODE_BUSINESS_EXTRA_CA_CERTS_FILE must contain PEM CA certificates only, without private keys or other content')
  }
  for (const certificate of certificates) {
    if (!new X509Certificate(certificate).ca) throw new Error('ICODE_BUSINESS_EXTRA_CA_CERTS_FILE must contain CA certificates only')
  }
  return file
}

export function renderStackCompose(source: string, feishu: FeishuComposeMounts | undefined, objectStorageConfigFile?: string, objectStorageKeysDirectory?: string, controlCa?: { caBundleFile: string }, businessExtraCaFile?: string, controlObjectStorage?: boolean, databaseUrlFile?: 'ICODE_DATABASE_URL_FILE' | 'ICODE_PG_URL_FILE', extra?: { chrysSigningKeyFile?: string; chrysServiceTokenFile?: string; pluginSecretsFile?: string; pluginFeedFile?: string; pluginFeedKeysDirectory?: string; pluginFeedMountFiles?: readonly string[] }): string {
  if (objectStorageKeysDirectory && !objectStorageConfigFile) throw new Error('object storage key mounts require storage configuration')
  if (controlObjectStorage && !objectStorageConfigFile) throw new Error('Control object storage mounts require storage configuration')
  if (objectStorageKeysDirectory) checkedObsCredentialFile(objectStorageKeysDirectory)
  const chrysSigningKeyFile = extra?.chrysSigningKeyFile || undefined
  const chrysServiceTokenFile = extra?.chrysServiceTokenFile || undefined
  const pluginSecretsFile = extra?.pluginSecretsFile || undefined
  const pluginFeedFile = extra?.pluginFeedFile || undefined
  const pluginFeedKeysDirectory = extra?.pluginFeedKeysDirectory || undefined
  if (pluginFeedKeysDirectory && !pluginFeedFile) throw new Error('plugin feed key mounts require plugin feed configuration')
  const pluginFeedMountFiles = [...new Set((extra?.pluginFeedMountFiles ?? []).filter(Boolean))].filter(file => file !== pluginFeedFile)
  if (!databaseUrlFile && !feishu && !objectStorageConfigFile && !businessExtraCaFile && !controlCa && !controlObjectStorage && !chrysSigningKeyFile && !chrysServiceTokenFile && !pluginSecretsFile && !pluginFeedFile && !pluginFeedKeysDirectory && !pluginFeedMountFiles.length) return source
  if (businessExtraCaFile) {
    checkedBusinessExtraCaPath(businessExtraCaFile)
    const environment = '      NODE_OPTIONS: ${ICODE_BUSINESS_NODE_OPTIONS:-}\n'
    if (source.split(environment).length - 1 !== 1 || source.includes('      NODE_EXTRA_CA_CERTS:')) throw new Error('packaged Compose template must declare the Business Node environment exactly once to mount extra CA certificates')
    source = source.replace(environment, `${environment}      NODE_EXTRA_CA_CERTS: /run/icode-teams/business-extra-ca.pem\n`)
  }
  const anchor = '      - ${ICODE_STATE_ROOT:?required}/business:/var/lib/icode-teams/business\n'
  if (source.split(anchor).length - 1 !== 1) throw new Error('packaged Compose template must declare the Business state volume exactly once to mount configured Business files')
  if (objectStorageConfigFile && !/^\/[A-Za-z0-9_./-]+$/.test(objectStorageConfigFile)) throw new Error('invalid object storage mount path')
  if (pluginSecretsFile && !/^\/[A-Za-z0-9_./-]+$/.test(pluginSecretsFile)) throw new Error('invalid plugin secrets mount path')
  if (pluginFeedFile && !/^\/[A-Za-z0-9_./-]+$/.test(pluginFeedFile)) throw new Error('invalid plugin feed mount path')
  if (pluginFeedKeysDirectory && (!/^\/[A-Za-z0-9_./-]+$/.test(pluginFeedKeysDirectory) || pluginFeedKeysDirectory.split('/').slice(1).some(part => !part || part === '.' || part === '..'))) {
    throw new Error(`invalid plugin feed key directory path: ${pluginFeedKeysDirectory}`)
  }
  for (const mountFile of pluginFeedMountFiles) {
    if (!/^\/[A-Za-z0-9_./-]+$/.test(mountFile) || mountFile.split('/').slice(1).some(part => !part || part === '.' || part === '..')) {
      throw new Error(`invalid plugin feed mount path: ${mountFile}`)
    }
  }
  const databaseMount = databaseUrlFile ? '${' + databaseUrlFile + ':?required}' : undefined
  const mounts = [...(databaseMount ? [`      - ${databaseMount}:${databaseMount}:ro`] : []), ...(feishu ? [
    '      - ${ICODE_STATE_ROOT:?required}/business/lark-cli:/home/node/.lark-cli',
    '      - ${ICODE_STATE_ROOT:?required}/business/lark-cli-data:/home/node/.local/share/lark-cli',
    `      - ${feishu.caBundleFile}:/etc/ssl/certs/ca-certificates.crt:ro`,
  ] : []), ...(objectStorageConfigFile ? ['      - ${ICODE_OBJECT_STORAGE_CONFIG_FILE:?required}:${ICODE_OBJECT_STORAGE_CONFIG_FILE:?required}:ro'] : []),
  ...(objectStorageKeysDirectory ? ['      - ${ICODE_OBJECT_STORAGE_KEYS_DIRECTORY:?required}:${ICODE_OBJECT_STORAGE_KEYS_DIRECTORY:?required}:ro'] : []),
  ...(businessExtraCaFile ? ['      - ${ICODE_BUSINESS_EXTRA_CA_CERTS_FILE:?required}:/run/icode-teams/business-extra-ca.pem:ro'] : []),
  ...(chrysSigningKeyFile ? ['      - ${ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE:?required}:${ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE:?required}:ro'] : []),
  ...(chrysServiceTokenFile ? ['      - ${ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE:?required}:${ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE:?required}:ro'] : []),
  ...(pluginSecretsFile ? ['      - ${ICODE_PLUGIN_SECRETS_FILE:?required}:${ICODE_PLUGIN_SECRETS_FILE:?required}:ro'] : [])]
  let output = mounts.length ? source.replace(anchor, `${anchor}${mounts.join('\n')}\n`) : source
  const controlEnvironmentAnchor = '      ICODE_ADMIN_PASSWORD: ${ICODE_ADMIN_PASSWORD:-}\n'
  const controlVolumeAnchor = '      - ${ICODE_RELEASE_ROOT:?required}:/var/lib/icode-teams/releases:ro\n'
  if (controlCa) {
    if (output.split(controlEnvironmentAnchor).length - 1 !== 1 || output.split(controlVolumeAnchor).length - 1 !== 1) throw new Error('packaged Compose template must declare the Control service anchors exactly once to mount the Control CA bundle')
    output = output.replace(controlEnvironmentAnchor, `${controlEnvironmentAnchor}      NODE_EXTRA_CA_CERTS: /run/secrets/control-ca-bundle\n`)
      .replace(controlVolumeAnchor, `${controlVolumeAnchor}      - ${controlCa.caBundleFile}:/run/secrets/control-ca-bundle:ro\n`)
  }
  if (controlObjectStorage) {
    if (output.split(controlEnvironmentAnchor).length - 1 !== 1 || output.split(controlVolumeAnchor).length - 1 !== 1) throw new Error('packaged Compose template must declare the Control service anchors exactly once to mount Control object storage')
    const controlStorageEnvironment = [
      '      ICODE_OBJECT_STORAGE_CONFIG_FILE: ${ICODE_OBJECT_STORAGE_CONFIG_FILE:?required}',
      '      ICODE_OBJECT_STORAGE_TRANSFER_ORIGIN: ${ICODE_OBJECT_STORAGE_TRANSFER_ORIGIN:-}',
    ]
    const controlStorageMounts = [
      '      - ${ICODE_OBJECT_STORAGE_CONFIG_FILE:?required}:${ICODE_OBJECT_STORAGE_CONFIG_FILE:?required}:ro',
      ...(objectStorageKeysDirectory ? ['      - ${ICODE_OBJECT_STORAGE_KEYS_DIRECTORY:?required}:${ICODE_OBJECT_STORAGE_KEYS_DIRECTORY:?required}:ro'] : []),
    ]
    output = output.replace(controlEnvironmentAnchor, `${controlEnvironmentAnchor}${controlStorageEnvironment.join('\n')}\n`)
      .replace(controlVolumeAnchor, `${controlVolumeAnchor}${controlStorageMounts.join('\n')}\n`)
  }
  if (pluginFeedFile || pluginFeedKeysDirectory || pluginFeedMountFiles.length) {
    if (output.split(controlVolumeAnchor).length - 1 !== 1) throw new Error('packaged Compose template must declare the Control volume anchor exactly once to mount the plugin feed file')
    const feedMounts = [
      ...(pluginFeedFile ? ['      - ${ICODE_PLUGIN_FEED_FILE:?required}:${ICODE_PLUGIN_FEED_FILE:?required}:ro'] : []),
      ...(pluginFeedKeysDirectory ? ['      - ${ICODE_PLUGIN_FEED_KEYS_DIRECTORY:?required}:${ICODE_PLUGIN_FEED_KEYS_DIRECTORY:?required}:ro'] : []),
      ...pluginFeedMountFiles.map(file => `      - ${file}:${file}:ro`),
    ]
    output = output.replace(controlVolumeAnchor, `${controlVolumeAnchor}${feedMounts.join('\n')}\n`)
  }
  return output
}

function checkedEnvironment(source: string, environment: ServerInstallationProfile): string {
  const seen = new Set<string>()
  for (const line of source.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/)
    if (!match || seen.has(match[1]) || /[\r\n\0]/.test(match[2])) throw new Error('invalid or duplicate stack environment entry')
    seen.add(match[1])
  }
  const values = Object.fromEntries(source.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(/=(.*)/s).slice(0, 2)))
  const channel = values.ICODE_DEPLOYMENT_ENVIRONMENT
  if (serverInstallationProfile(channel as 'prod' | 'test', values.ICODE_INSTANCE_PURPOSE as InstancePurpose | undefined) !== checkedServerInstallationProfile(environment)) throw new Error('stack environment or purpose does not match requested installation profile')
  return source
}

async function unpackHostArtifact(file: string, expectedId: string, version: string, target: string, verify = false): Promise<void> {
  const artifact = JSON.parse(await readFile(file, 'utf8')) as { componentId?: unknown; version?: unknown; files?: unknown }
  if (artifact.componentId !== expectedId || artifact.version !== version || !componentIdPattern.test(expectedId) || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error(`invalid ${expectedId} artifact`)
  for (const [name, encoded] of Object.entries(artifact.files)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(name) || name.includes('..') || name.includes('//') || typeof encoded !== 'string') throw new Error(`invalid ${expectedId} artifact file`)
    const decoded = Buffer.from(encoded, 'base64')
    if (decoded.toString('base64') !== encoded) throw new Error(`invalid ${expectedId} artifact file encoding`)
    const output = join(target, name)
    const bytes = decoded
    if (verify) {
      if (!(await readFile(output)).equals(bytes)) throw new Error(`server deployment is immutable: ${version}`)
    } else {
      await mkdir(resolve(output, '..'), { recursive: true })
      await writeFile(output, bytes, { mode: 0o644 })
    }
  }
}

export interface InstallServerOptions {
  catalogUpdate?: { materialsRelease: ReleaseManifest; runtimeRelease: ReleaseManifest; runtimeArchive?: string; retainRuntime?: true; hosts?: Array<{ release: ReleaseManifest; artifact: string }> };
  archive?: string; environment: ServerInstallationProfile; release: string; payload: string; config: string; root?: string; state?: string; systemdDir?: string; dryRun?: boolean; skipPull?: boolean; journalDirectory?: string;
}


export function checkedServerInstallationImage(metadata: { image?: unknown; imageArchive?: unknown; imagePlatform?: unknown; arm64Image?: { image?: unknown; imageArchive?: unknown; imagePlatform?: unknown } }, architecture: string): { image: string; imageArchive?: string; platform: 'linux-x64' | 'linux-arm64' } {
  if (typeof metadata.image !== 'string' || !imagePattern.test(metadata.image)
    || metadata.imageArchive !== undefined && (metadata.imageArchive !== 'image.tar' || metadata.imagePlatform !== serverImagePlatform)) throw new Error('invalid server installation metadata')
  if (metadata.arm64Image !== undefined && (!metadata.arm64Image || typeof metadata.arm64Image.image !== 'string' || !imagePattern.test(metadata.arm64Image.image)
    || metadata.arm64Image.imageArchive !== 'image-arm64.tar' || metadata.arm64Image.imagePlatform !== 'linux-arm64')) throw new Error('invalid ARM64 server installation metadata')
  const platform = serverImagePlatformForArchitecture(architecture)
  if (platform === 'linux-arm64') {
    if (!metadata.arm64Image) throw new Error('server installation package has no ARM64 image')
    return { image: metadata.arm64Image.image as string, imageArchive: 'image-arm64.tar', platform }
  }
  return { image: metadata.image, ...(metadata.imageArchive ? { imageArchive: 'image.tar' } : {}), platform }
}

async function installServerWork(options: InstallServerOptions, execute: Execute, observe: ObserveService, runtimePayload?: string): Promise<void> {
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(options.release)) throw new Error('release is not allowed in this environment')
  const root = resolve(options.root ?? `/opt/icode-teams/${options.environment}`)
  const systemdDir = resolve(options.systemdDir ?? '/etc/systemd/system')
  const payload = resolve(options.payload)
  const materials = options.catalogUpdate ? await readServerDeployment(payload, options.catalogUpdate.materialsRelease.version) : undefined
  const selectedRuntime = options.catalogUpdate && runtimePayload ? await readServerRuntime(runtimePayload, options.catalogUpdate.runtimeRelease.version) : undefined
  const retained = options.catalogUpdate?.retainRuntime ? Object.fromEntries((await readFile(join(root, 'stack.env'), 'utf8')).split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(/=(.*)/s).slice(0, 2))) : undefined
  const retainedImage = retained?.ICODE_TEAMS_IMAGE?.replace(/:archive-sha256-([a-f0-9]{64})$/, '@sha256:$1')
  if (retained && (retained.ICODE_SERVER_RUNTIME_VERSION !== options.catalogUpdate!.runtimeRelease.version || retained.ICODE_SERVER_RUNTIME_SHA256 !== options.catalogUpdate!.runtimeRelease.sha256 || !imagePattern.test(retainedImage ?? ''))) throw new Error('retained runtime differs from the installed version, digest or image')
  const metadata = (selectedRuntime ? { schemaVersion: 2, version: options.release, image: selectedRuntime.images.x64.image, imageArchive: 'image.tar', imagePlatform: 'linux-x64',
    arm64Image: { image: selectedRuntime.images.arm64.image, imageArchive: 'image-arm64.tar', imagePlatform: 'linux-arm64' },
    materialsSha256: options.catalogUpdate!.materialsRelease.sha256, runtime: { version: selectedRuntime.version, sha256: options.catalogUpdate!.runtimeRelease.sha256 }, initialization: [] }
    : retained ? { schemaVersion: 2, version: options.release, image: retainedImage, imageArchive: 'image.tar', imagePlatform: 'linux-x64',
      ...(process.arch === 'arm64' ? { arm64Image: { image: retainedImage, imageArchive: 'image-arm64.tar', imagePlatform: 'linux-arm64' } } : {}),
      materialsSha256: options.catalogUpdate!.materialsRelease.sha256, runtime: { version: options.catalogUpdate!.runtimeRelease.version, sha256: options.catalogUpdate!.runtimeRelease.sha256 }, initialization: [] }
    : JSON.parse(await readFile(join(payload, 'server-install.json'), 'utf8'))) as { schemaVersion?: unknown; version?: unknown; image?: unknown; imageArchive?: unknown; imagePlatform?: unknown; arm64Image?: { image?: unknown; imageArchive?: unknown; imagePlatform?: unknown }; materialsSha256?: string; runtime?: { version: string; sha256: string }; initialization?: string[]; hosts?: Record<string, { version: string; sha256: string }> }
  if (metadata.schemaVersion !== 2 || metadata.version !== options.release || metadata.imageArchive !== 'image.tar' || metadata.imagePlatform !== 'linux-x64' || !/^[a-f0-9]{64}$/.test(metadata.materialsSha256 ?? '') || !metadata.runtime || !Array.isArray(metadata.initialization)) throw new Error('invalid server installation metadata')
  const runtimeRelease = options.catalogUpdate?.runtimeRelease ?? JSON.parse(await readFile(join(payload, 'runtime.release.json'), 'utf8'))
  assertServerRuntimeRelease(runtimeRelease)
  if (runtimeRelease.version !== metadata.runtime.version || runtimeRelease.sha256 !== metadata.runtime.sha256) throw new Error('installation runtime identity mismatch')
  const runtime = runtimePayload ? await readServerRuntime(runtimePayload, runtimeRelease.version) : undefined
  if (runtime && (runtime.images.x64.image !== metadata.image || runtime.images.arm64.image !== metadata.arm64Image?.image)) throw new Error('installation runtime image differs from selected runtime')
  const { image, imageArchive, platform: targetPlatform } = checkedServerInstallationImage(metadata, process.arch)
  if (runtimePayload && imageArchive) await checkedDockerImageArchivePlatform(join(runtimePayload, imageArchive), targetPlatform)
  for (const role of options.catalogUpdate ? [] : ['control', 'business']) {
    const host = metadata.hosts?.[role]
    if (!host || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(host.version) || !/^[a-f0-9]{64}$/.test(host.sha256)
      || host.sha256 !== sha256(await readFile(join(payload, 'bootstrap', `${role}-host.json`)))) throw new Error(`invalid ${role} Host installation identity`)
    const description = JSON.parse(await readFile(join(payload, 'bootstrap', `${role}-host.release.json`), 'utf8'))
    if (description.componentId !== `${role}-host` || description.hostApi !== 'server-host-v1' || description.version !== host.version
      || description.sha256 !== host.sha256 || description.serverRuntime !== 'server-runtime-v1') throw new Error(`incompatible ${role} Host runtime or installation identity`)
  }
  const sourceConfig = checkedEnvironment(await readFile(resolve(options.config), 'utf8'), options.environment)
  const configuredState = sourceConfig.split(/\r?\n/).find(line => line.startsWith('ICODE_STATE_ROOT='))?.slice('ICODE_STATE_ROOT='.length)
  const state = resolve(options.state ?? configuredState ?? `/var/lib/icode-teams/${options.environment}`)
  const runtimeImage = imageArchive ? image.replace('@sha256:', ':archive-sha256-') : image
  const stackEnv = join(root, 'stack.env')
  const composeFile = join(root, 'current', 'compose.yaml')
  const stackSource = sourceConfig.split(/\r?\n/).filter(line => !/^(?:ICODE_CONTROL_VERSION|ICODE_CONTROL_SHA256|ICODE_BUSINESS_VERSION|ICODE_BUSINESS_SHA256)=/.test(line)).join('\n')
  const nextConfig = replaceEnv(stackSource, { ICODE_TEAMS_IMAGE: runtimeImage, ICODE_TEAMS_VERSION: options.release, ICODE_SERVER_RUNTIME_VERSION: runtimeRelease.version, ICODE_SERVER_RUNTIME_SHA256: runtimeRelease.sha256, ICODE_SERVER_INSTALL_MATERIALS: metadata.materialsSha256!,
    ...(options.catalogUpdate ? { ICODE_SERVER_DEPLOYMENT_VERSION: options.catalogUpdate.materialsRelease.version, ICODE_SERVER_DEPLOYMENT_SHA256: options.catalogUpdate.materialsRelease.sha256 } : {}),
    ICODE_DEPLOYMENT_ROOT: root, ICODE_STATE_ROOT: state, ICODE_STACK_ENV: stackEnv, ICODE_COMPOSE_FILE: composeFile })
  const nextComposeEnvironment = composeEnvironment(nextConfig, process.env)
  const values = Object.fromEntries(nextConfig.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(/=(.*)/s).slice(0, 2)))
  if (options.environment === 'prod' && values.ICODE_INSTANCE_PURPOSE !== 'prod') throw new Error('prod installation requires its promoted prod purpose binding')
  if (nextConfig.split(/\r?\n/).some(line => !line.startsWith('#') && line.includes('replace-with-'))) throw new Error('stack environment contains placeholder values')
  const requiredDirectories = ['ICODE_RELEASE_ROOT', 'ICODE_ARTIFACT_ARCHIVE_ROOT_HOST'] as const
  for (const name of requiredDirectories) if (!values[name] || !values[name].startsWith('/')) throw new Error(`${name} must be an absolute directory`)
  const signingKey = values.ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE
  if (!signingKey?.startsWith('/')) throw new Error('ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE must be an absolute file')
  const chrysSigningKeyFile = values.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE?.trim() || undefined
  const chrysServiceTokenFile = values.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE?.trim() || undefined
  if (chrysSigningKeyFile && !chrysSigningKeyFile.startsWith('/')) throw new Error('ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE must be an absolute file')
  if (chrysServiceTokenFile && !chrysServiceTokenFile.startsWith('/')) throw new Error('ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE must be an absolute file')
  const pluginSecretsFile = values.ICODE_PLUGIN_SECRETS_FILE?.trim() || undefined
  let pluginSecretsFeishuAppId: string | undefined
  let hasRequirementIntakeSecrets = false
  if (pluginSecretsFile) {
    if (!pluginSecretsFile.startsWith('/')) throw new Error('ICODE_PLUGIN_SECRETS_FILE must be an absolute private file')
    const secretsInfo = await lstat(pluginSecretsFile)
    if (!secretsInfo.isFile() || (secretsInfo.mode & 0o077) !== 0) throw new Error('ICODE_PLUGIN_SECRETS_FILE must be a private regular file')
    const parsedSecrets = JSON.parse(await readFile(pluginSecretsFile, 'utf8')) as unknown
    if (!parsedSecrets || typeof parsedSecrets !== 'object' || Array.isArray(parsedSecrets)) {
      throw new Error('ICODE_PLUGIN_SECRETS_FILE must contain a JSON object')
    }
    const secretsRecord = parsedSecrets as Record<string, unknown>
    for (const intakeKey of ['requirement-intake', 'requirement-intake-server']) {
      const intakeSecrets = secretsRecord[intakeKey]
      if (intakeSecrets && typeof intakeSecrets === 'object' && !Array.isArray(intakeSecrets)) {
        hasRequirementIntakeSecrets = true
        const rawAppId = (intakeSecrets as Record<string, unknown>).feishuAppId
        if (typeof rawAppId === 'string' && rawAppId.trim()) pluginSecretsFeishuAppId ??= rawAppId.trim()
      }
    }
  }
  const pluginFeedFile: string | undefined = values.ICODE_PLUGIN_FEED_FILE?.trim() || undefined
  const pluginFeedKeysDirectory: string | undefined = values.ICODE_PLUGIN_FEED_KEYS_DIRECTORY?.trim() || undefined
  if (pluginFeedKeysDirectory) {
    if (!pluginFeedFile) throw new Error('ICODE_PLUGIN_FEED_KEYS_DIRECTORY requires ICODE_PLUGIN_FEED_FILE')
    if (!/^\/[A-Za-z0-9_./-]+$/.test(pluginFeedKeysDirectory) || pluginFeedKeysDirectory.split('/').slice(1).some(part => !part || part === '.' || part === '..')) {
      throw new Error('ICODE_PLUGIN_FEED_KEYS_DIRECTORY must be an absolute directory with an unambiguous mount path')
    }
    if (!(await lstat(pluginFeedKeysDirectory)).isDirectory()) throw new Error('plugin feed key directory must be a regular directory')
  }
  let pluginFeedMountFiles: string[] | undefined
  if (pluginFeedFile) {
    if (!pluginFeedFile.startsWith('/')) throw new Error('ICODE_PLUGIN_FEED_FILE must be an absolute private file')
    const feedInfo = await lstat(pluginFeedFile)
    if (!feedInfo.isFile() || (feedInfo.mode & 0o077) !== 0) throw new Error('ICODE_PLUGIN_FEED_FILE must be a private regular file')
    const loadedFeeds = normalizePluginFeeds(await readPluginFeedConfig(pluginFeedFile, pluginFeedFile))
    const mountSet = new Set<string>()
    for (const feed of loadedFeeds) {
      const candidates: Array<[string, string]> = [
        ['publicKeyFile', feed.publicKeyFile],
        ...(feed.promotionPublicKeyFile !== undefined ? [['promotionPublicKeyFile', feed.promotionPublicKeyFile] as [string, string]] : []),
        ['tokenFile', feed.tokenFile],
      ]
      for (const [label, filePath] of candidates) {
        if (!/^\/[A-Za-z0-9_./-]+$/.test(filePath) || filePath.split('/').slice(1).some(part => !part || part === '.' || part === '..')) {
          throw new Error(`plugin feed ${label} must be an absolute file with an unambiguous mount path: ${filePath}`)
        }
        const fileInfo = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null
          throw error
        })
        if (!fileInfo?.isFile()) throw new Error(`plugin feed ${label} must be an existing regular file: ${filePath}`)
        const insideFeedKeysDir = Boolean(
          pluginFeedKeysDirectory
          && filePath.startsWith(`${pluginFeedKeysDirectory}/`)
          && !filePath.slice(pluginFeedKeysDirectory.length + 1).includes('/'),
        )
        if (filePath !== pluginFeedFile && !insideFeedKeysDir) mountSet.add(filePath)
      }
    }
    if (mountSet.size) pluginFeedMountFiles = [...mountSet].sort()
  }
  rejectLegacyAnalyticsDatabase(values)
  const explicitDatabase = values.ICODE_DATABASE_URL || values.ICODE_DATABASE_URL_FILE
  if (!explicitDatabase && !values.ICODE_PG_URL && !values.ICODE_PG_URL_FILE) throw new Error('ICODE_PG_URL or ICODE_PG_URL_FILE is required unless ICODE_DATABASE_URL or ICODE_DATABASE_URL_FILE is configured')
  if (explicitDatabase && (values.ICODE_PG_URL || values.ICODE_PG_URL_FILE || values.ICODE_DATABASE_URL && values.ICODE_DATABASE_URL_FILE)) throw new Error('configure only one database URL')
  if (values.ICODE_DATABASE_URL) checkedStackDatabaseUrl(values.ICODE_DATABASE_URL)
  if (values.ICODE_PG_URL && values.ICODE_PG_URL_FILE) throw new Error('ICODE_PG_URL and ICODE_PG_URL_FILE are mutually exclusive')
  if (values.ICODE_PG_URL) checkedPgUrl(values.ICODE_PG_URL)
  const databaseUrlFile = values.ICODE_DATABASE_URL_FILE ? 'ICODE_DATABASE_URL_FILE' : values.ICODE_PG_URL_FILE ? 'ICODE_PG_URL_FILE' : undefined
  if (databaseUrlFile) {
    const file = values[databaseUrlFile]
    if (!/^\/[A-Za-z0-9_./-]+$/.test(file) || resolve(file) !== file) throw new Error(`${databaseUrlFile} must be an absolute file`)
    const info = await lstat(file)
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('database URL file must be a private regular file')
    if (info.uid !== 1000 || !(info.mode & 0o400)) throw new Error('private database URL file must be owned and readable by Business UID 1000')
    const connection = (await readFile(file, 'utf8')).trim()
    if (databaseUrlFile === 'ICODE_PG_URL_FILE') checkedPgUrl(connection)
    else checkedStackDatabaseUrl(connection)
  }
  if (!values.ICODE_NPM_REGISTRY || !/^https?:\/\//.test(values.ICODE_NPM_REGISTRY)) throw new Error('ICODE_NPM_REGISTRY must be an explicit registry URL')
  if (values.ICODE_PLUGIN_MARKET_REGISTRY) {
    try { checkedPluginMarketRegistry(values.ICODE_PLUGIN_MARKET_REGISTRY) } catch { throw new Error('ICODE_PLUGIN_MARKET_REGISTRY must be an HTTPS registry URL (plain HTTP is only valid on loopback)') }
  } else {
    try { checkedPluginMarketRegistry(values.ICODE_NPM_REGISTRY) } catch { throw new Error('ICODE_NPM_REGISTRY must use HTTPS (plain HTTP is only valid on loopback) when it also serves the plugin market; configure ICODE_PLUGIN_MARKET_REGISTRY instead') }
  }
  const environmentPlugins = resolveRuntimeEnvironmentPlugins(values.ICODE_PLUGIN_POLICY === undefined ? undefined : JSON.parse(values.ICODE_PLUGIN_POLICY)).policy
  const npmTokenFile = values.ICODE_NPM_TOKEN_FILE
  if (!npmTokenFile?.startsWith('/')) throw new Error('ICODE_NPM_TOKEN_FILE must be an absolute private file')
  const npmTokenInfo = await lstat(npmTokenFile)
  if (!npmTokenInfo.isFile() || (npmTokenInfo.mode & 0o077) !== 0 || !(await readFile(npmTokenFile, 'utf8')).trim()) throw new Error('npm publication token must be a nonempty private regular file')
  const keyInfo = await lstat(signingKey)
  if (!keyInfo.isFile() || (keyInfo.mode & 0o077) !== 0) throw new Error('Artifact Archive signing key must be a private regular file')
  const feishuAppId = values.ICODE_FEISHU_APP_ID?.trim() || pluginSecretsFeishuAppId || (hasRequirementIntakeSecrets ? 'requirement-intake' : undefined)
  const caBundleFile = values.ICODE_FEISHU_CA_BUNDLE_FILE?.trim() || '/etc/ssl/certs/ca-certificates.crt'
  if (feishuAppId && !caBundleFile.startsWith('/')) throw new Error('ICODE_FEISHU_CA_BUNDLE_FILE must be an absolute file when ICODE_FEISHU_APP_ID is set')
  const feishu = feishuAppId ? { appId: feishuAppId, caBundleFile } : undefined
  if (feishu) {
    const caBundleInfo = await lstat(feishu.caBundleFile).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
    if (!caBundleInfo?.isFile()) throw new Error(`ICODE_FEISHU_CA_BUNDLE_FILE must be an existing regular file when ICODE_FEISHU_APP_ID is set: ${feishu.caBundleFile}`)
  }
  const businessExtraCaFile = await checkedBusinessExtraCaFile(values.ICODE_BUSINESS_EXTRA_CA_CERTS_FILE)
  const controlCaBundleFile = values.ICODE_CONTROL_CA_BUNDLE_FILE?.trim()
  if (controlCaBundleFile) {
    if (!controlCaBundleFile.startsWith('/')) throw new Error('ICODE_CONTROL_CA_BUNDLE_FILE must be an absolute file')
    const controlCaInfo = await lstat(controlCaBundleFile).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
    if (!controlCaInfo?.isFile()) throw new Error(`ICODE_CONTROL_CA_BUNDLE_FILE must be an existing regular file: ${controlCaBundleFile}`)
  }
  const controlCa = controlCaBundleFile ? { caBundleFile: controlCaBundleFile } : undefined
  for (const file of options.catalogUpdate ? Object.keys(materials!.files) : ['runtime.json', 'runtime.release.json', 'compose.yaml', 'icode-teams-updater@.service', 'server-updater.js', 'bootstrap-business-plugins.js', 'bootstrap/control-host.json', 'bootstrap/business-host.json', ...bootstrapComponentIds.map(id => `bootstrap/${id}.json`), ...bootstrapComponentIds.map(id => `bootstrap/${id}.release.json`)]) {
    if (!(await lstat(join(payload, file))).isFile()) throw new Error(`server installation payload is missing ${file}`)
  }
  const composeTemplate = await readFile(join(payload, 'compose.yaml'))
  const storageConfigFile = values.ICODE_OBJECT_STORAGE_CONFIG_FILE || undefined
  const storageKeysDirectory = values.ICODE_OBJECT_STORAGE_KEYS_DIRECTORY || undefined
  if (storageKeysDirectory) {
    checkedObsCredentialFile(storageKeysDirectory)
    if (!(await lstat(storageKeysDirectory)).isDirectory()) throw new Error('Object storage key directory must be a regular directory')
  }
  let controlObjectStorage = false
  if (storageConfigFile) {
    if (!storageConfigFile.startsWith('/')) throw new Error('ICODE_OBJECT_STORAGE_CONFIG_FILE must be absolute')
    if (!(await lstat(storageConfigFile)).isFile()) throw new Error('Object storage configuration must be a regular file')
    const storage = checkedObjectStorageConfig(JSON.parse(await readFile(storageConfigFile, 'utf8')))
    controlObjectStorage = Object.hasOwn(storage.bindings, 'teams-control-client-logs')
      || Object.hasOwn(storage.bindings, 'teams-control-artifacts')
    for (const store of Object.values(storage.stores)) {
      if (store.provider !== 'huawei-obs' || store.credentials.type !== 'ak-sk-file') continue
      if (!storageKeysDirectory || !store.credentials.file.startsWith(storageKeysDirectory + '/') || store.credentials.file.slice(storageKeysDirectory.length + 1).includes('/')) throw new Error('Object storage key file must be inside its declared mount directory')
      await readObsKeyFile(store.credentials.file)
    }
  }
  const composeDeployed = Buffer.from(renderStackCompose(composeTemplate.toString('utf8'), feishu, storageConfigFile, storageKeysDirectory, controlCa, businessExtraCaFile, controlObjectStorage, databaseUrlFile, { chrysSigningKeyFile, chrysServiceTokenFile, pluginSecretsFile, pluginFeedFile, pluginFeedKeysDirectory, pluginFeedMountFiles }))
  if (!options.catalogUpdate) await readBootstrapCandidates(payload, observe)
  const archivedInitialization = !options.catalogUpdate && values.ICODE_SERVER_RELEASES_FILE ? await assertArchivedServerInstall({ root, values, version: options.release, payload, archive: options.archive, observe }) : undefined
  const admitted = options.catalogUpdate ? await assertCatalogServerUpdate({ root, values, payload, archive: options.archive!, ...options.catalogUpdate, observe }) : !values.ICODE_SERVER_RELEASES_FILE && (options.environment === 'prod' || ['main', 'prod'].includes(values.ICODE_INSTANCE_PURPOSE)) ? await assertProductionServerInstall({ root, values, version: options.release, payload, archive: options.archive, observe }) : undefined
  const installationId = admitted?.id ?? /^\/run\/icode-instance\/([a-f0-9]{64})\.releases\.json$/.exec(values.ICODE_SERVER_RELEASES_FILE ?? '')?.[1]
  const hostInputs = options.catalogUpdate?.hosts
  if (hostInputs?.length) await assertHostInstallationHold(state, installationId)
  if (options.catalogUpdate) {
    const previous = await readFile(stackEnv, 'utf8')
    if (!previous.includes('ICODE_SERVER_RUNTIME_VERSION=') || !previous.includes('ICODE_SERVER_INSTALL_MATERIALS=')) throw new Error('catalog update requires an initialized v2 installation; use explicit bootstrap')
    if (admitted && admitted.combination.version !== options.release) throw new Error('catalog delivery version differs')
  }
  if (options.dryRun) return

  let pending: string[]
  try { pending = (await readdir(state)).filter(name => name.startsWith('.server-install-')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; pending = [] }
  if (pending.length) throw new Error(`incomplete server installation requires recovery before retry: ${pending.map(name => join(state, name)).join(', ')}`)
  const updaterOperations = join(root, 'host-update-operations')
  let updaterRecords: string[]
  try { updaterRecords = (await readdir(updaterOperations)).filter(name => /^[A-Za-z0-9.-]{1,128}\.json$/.test(name)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; updaterRecords = [] }
  for (const name of updaterRecords) {
    const record = JSON.parse(await readFile(join(updaterOperations, name), 'utf8')) as { phase?: unknown }
    if (typeof record.phase !== 'string') throw new Error(`invalid Host updater operation requires explicit resolution before layout switch: ${name}`)
    if (!['completed', 'failed', 'rolled-back', 'cancelled'].includes(record.phase)) {
      throw new Error(`unfinished Host updater operation requires explicit recovery or cancellation before layout switch: ${name}`)
    }
  }
  await mkdir(join(root, 'deployments'), { recursive: true })
  await Promise.all([
    mkdir(join(state, 'control'), { recursive: true }), mkdir(join(state, 'business'), { recursive: true }), mkdir(systemdDir, { recursive: true }),
    ...requiredDirectories.map(name => mkdir(values[name], { recursive: true })),
    ...(feishu ? [mkdir(join(state, 'business', 'lark-cli'), { recursive: true }), mkdir(join(state, 'business', 'lark-cli-data'), { recursive: true })] : []),
  ])
  const baseDeploymentName = options.catalogUpdate ? admitted?.id ?? options.catalogUpdate.materialsRelease.sha256 : options.release
  if (options.catalogUpdate && values.ICODE_SERVER_RELEASES_FILE) {
    const archives = join(root, 'materials'), archive = join(archives, `${options.catalogUpdate.materialsRelease.sha256}.zip`)
    await mkdir(archives, { recursive: true })
    try {
      if (!(await lstat(archive)).isFile() || sha256(await readFile(archive)) !== options.catalogUpdate.materialsRelease.sha256) throw new Error('retained deployment materials archive differs')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const pending = `${archive}.pending`
      try { await writeFile(pending, await readFile(options.archive!), { flag: 'wx', mode: 0o644, flush: true }); await rename(pending, archive) }
      finally { await rm(pending, { force: true }) }
    }
  }
  const installedFiles = options.catalogUpdate ? [...Object.keys(materials!.files), 'server-deployment.json'] : ['runtime.json', 'runtime.release.json', 'compose.yaml', 'server-updater.js', 'bootstrap-business-plugins.js', 'server-install.json', 'bootstrap/control-host.json', 'bootstrap/business-host.json', ...bootstrapComponentIds.map(id => `bootstrap/${id}.json`), ...bootstrapComponentIds.map(id => `bootstrap/${id}.release.json`)]
  for (const file of options.catalogUpdate ? [] : await readdir(join(payload, 'bootstrap'), { recursive: true })) {
    const name = `bootstrap/${file}`
    if ((await lstat(join(payload, name))).isFile() && !installedFiles.includes(name)) installedFiles.push(name)
  }
  let deploymentName = baseDeploymentName
  const baseDeployment = join(root, 'deployments', baseDeploymentName)
  let baseExists = false
  try { baseExists = (await lstat(baseDeployment)).isDirectory() } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (baseExists) {
    for (const file of installedFiles) {
      if (file === 'compose.yaml') continue
      if (!(await readFile(join(baseDeployment, file))).equals(await readFile(join(payload, file)))) {
        throw new Error(`server deployment is immutable: ${options.release}`)
      }
    }
    if (!(await readFile(join(baseDeployment, 'compose.yaml'))).equals(composeDeployed)) {
      deploymentName = `${baseDeploymentName}-cfg-${sha256(composeDeployed).slice(0, 12)}`
    }
  }
  const deployment = join(root, 'deployments', deploymentName)
  let exists = false
  try { exists = (await lstat(deployment)).isDirectory() } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (exists) {
    for (const file of installedFiles) {
      const expected = file === 'compose.yaml' ? composeDeployed : await readFile(join(payload, file))
      if (!(await readFile(join(deployment, file))).equals(expected)) throw new Error(file === 'compose.yaml'
        ? `server deployment is immutable (Business mounts changed): ${options.release}`
        : `server deployment is immutable: ${options.release}`)
    }
  } else {
    const staging = `${deployment}.upload`
    await rm(staging, { recursive: true, force: true })
    await mkdir(join(staging, 'bootstrap'), { recursive: true })
    try {
      await Promise.all(installedFiles.map(async file => file === 'compose.yaml'
        ? writeFile(join(staging, file), composeDeployed, { mode: 0o644 })
        : (await mkdir(resolve(join(staging, file), '..'), { recursive: true }), copyFile(join(payload, file), join(staging, file)))))
      await rename(staging, deployment)
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
  const preparedHosts = options.catalogUpdate ? (hostInputs ?? []).map(({ release, artifact }) => ({ role: release.componentId === 'control-host' ? 'control' as const : 'business' as const, version: release.version, sha256: release.sha256, artifact }))
    : (['control', 'business'] as const).map(role => ({ role, version: metadata.hosts![role].version, sha256: metadata.hosts![role].sha256, artifact: join(payload, 'bootstrap', `${role}-host.json`) }))
  for (const component of preparedHosts) {
    const role = component.role
    const componentId = `${role}-host`
    const releases = join(root, 'components', componentId, 'releases')
    const target = join(releases, component.sha256)
    await mkdir(releases, { recursive: true })
    const present = await lstat(target).then(info => info.isDirectory(), error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error })
    if (present) await unpackHostArtifact(component.artifact, componentId, component.version, target, true)
    else {
      const staging = `${target}.upload`
      await rm(staging, { recursive: true, force: true })
      try { await unpackHostArtifact(component.artifact, componentId, component.version, staging); await rename(staging, target) }
      finally { await rm(staging, { recursive: true, force: true }) }
    }
    const programIdentity = { componentId, version: component.version, sha256: component.sha256 }
    const identityFile = join(target, '.program-release.json')
    try {
      if (!(await lstat(identityFile)).isFile() || !isDeepStrictEqual(JSON.parse(await readFile(identityFile, 'utf8')), programIdentity)) throw new Error('retained Host program identity differs')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const pending = `${identityFile}.pending`
      try { await writeFile(pending, JSON.stringify(programIdentity), { flag: 'wx', mode: 0o644, flush: true }); await rename(pending, identityFile) }
      finally { await rm(pending, { force: true }) }
    }
  }

  if (runtimePayload) await execute('docker', ['load', '--input', join(runtimePayload, imageArchive!)])
  else {
    const architecture = await execute('docker', ['image', 'inspect', '--format', '{{.Architecture}}', runtimeImage])
    if (String(architecture).trim() !== (process.arch === 'arm64' ? 'arm64' : 'amd64')) throw new Error('retained runtime image platform differs from this host')
  }
  await execute('docker', ['image', 'inspect', runtimeImage])

  let previousCurrent: string | undefined
  let previousConfig: Buffer | undefined
  try { previousCurrent = await readlink(join(root, 'current')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  try { previousConfig = await readFile(stackEnv) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const previousValues = previousConfig ? Object.fromEntries(checkedEnvironment(previousConfig.toString('utf8'), options.environment).split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(/=(.*)/s).slice(0, 2))) : undefined
  const previousComposeEnvironment = previousConfig ? composeEnvironment(previousConfig.toString('utf8'), process.env) : process.env
  const hasInfrastructure = previousValues && ['ICODE_SERVER_RUNTIME_VERSION', 'ICODE_SERVER_RUNTIME_SHA256', 'ICODE_SERVER_INSTALL_MATERIALS'].some(key => Object.hasOwn(previousValues, key))
  if (hasInfrastructure && (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(previousValues.ICODE_SERVER_RUNTIME_VERSION ?? '')
    || !/^[a-f0-9]{64}$/.test(previousValues.ICODE_SERVER_RUNTIME_SHA256 ?? '') || !/^[a-f0-9]{64}$/.test(previousValues.ICODE_SERVER_INSTALL_MATERIALS ?? ''))) throw new Error('incomplete installed infrastructure identity requires explicit recovery')
  const preserveApplications = Boolean(hasInfrastructure)
  if (options.catalogUpdate && !preserveApplications) throw new Error('catalog update requires initialized application layout')
  const previousCompose = previousCurrent ? join(root, 'current', 'compose.yaml') : previousValues?.ICODE_COMPOSE_FILE
  if (previousConfig && (!previousCompose?.startsWith('/') || !(await lstat(previousCompose)).isFile())) throw new Error('previous Compose file is unavailable')
  const updaterUnit = join(systemdDir, 'icode-teams-updater@.service')
  const updaterDropin = join(systemdDir, `icode-teams-updater@${options.environment}.service.d/10-icode-updater-release.conf`)
  let previousUnit: Buffer | undefined
  try { previousUnit = await readFile(updaterUnit) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  let previousDropin: Buffer | undefined
  try { previousDropin = await readFile(updaterDropin) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const previousComponents: Record<string, { current?: string; identity?: Buffer; selection?: Buffer }> = {}
  for (const role of ['control', 'business'] as const) {
    const directory = join(root, 'components', `${role}-host`)
    let current: string | undefined, identity: Buffer | undefined, selection: Buffer | undefined
    try { current = await readlink(join(directory, 'current')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    try { identity = await readFile(join(directory, 'identity.env')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    try {
      const file = join(directory, 'program-selection.json')
      if (!(await lstat(file)).isFile()) throw new Error('installed Host program selection must be a regular file')
      selection = await readFile(file)
      checkedHostProgramSelection(JSON.parse(selection.toString('utf8')), `${role}-host`)
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (Boolean(current) !== Boolean(identity)) throw new Error(`incomplete ${role} Host component layout requires explicit recovery`)
    previousComponents[role] = { current, identity, selection }
  }
  const selectedHosts = preserveApplications && !hostInputs?.length ? [] : preparedHosts
  const changedHosts = selectedHosts.filter(component => previousComponents[component.role].identity?.toString('utf8') !== `ICODE_COMPONENT_VERSION=${component.version}\nICODE_COMPONENT_SHA256=${component.sha256}\n`).map(component => component.role)
  const affectedRoles = affectedServerRoles({ previousCompose: previousCompose ? await readFile(previousCompose, 'utf8') : undefined, nextCompose: composeDeployed.toString('utf8'), previousValues,
    nextValues: values, changedHosts, initialize: !options.catalogUpdate })
  const stateScopes = affectedRoles.map(serverStateScope)
  if (hostInputs?.length) await assertHostInstallationHold(state, installationId)
  const retention = await pruneHostProgramVersions({ root, state, protectedHosts: preparedHosts.map(component => ({ componentId: `${component.role}-host`, version: component.version, sha256: component.sha256 })) })
  const stateCapacity = await assertServerStateCapacity(state, stateScopes)
  const transaction = await mkdtemp(join(state, '.server-install-'))
  const transactionJournal = await mainTaskJournal(transaction)
  const candidateLink = join(root, '.current'), configCandidate = join(root, '.stack.env')
  const snapshots = new Map<ServerRole, ServerStateSnapshot>()
  let stopped = false, started = false, snapshotsReady = false, stateMayHaveChanged = false, updaterChanged = false, recovered = false, updaterWasActive = false
  let previousServices: string[] = []
  try {
    await transactionJournal.save('recovery', { schemaVersion: 3, affectedRoles, stateScopes, environment: options.environment, release: options.release, candidateId: installationId, root, state, systemdDir, previousCurrent, previousCompose,
      previousConfig: previousConfig?.toString('base64'), previousComponents: Object.fromEntries(Object.entries(previousComponents).map(([key, value]) => [key, { current: value.current, identity: value.identity?.toString('base64'), selection: value.selection?.toString('base64') }])), previousUnit: previousUnit?.toString('base64'),
      previousUpdaterDropin: previousDropin?.toString('base64') })
    await transactionJournal.save('state-capacity', stateCapacity)
    await transactionJournal.save('program-retention', retention)
    await transactionJournal.save('phase', { phase: 'prepared' })
    if (previousConfig) {
      if (hostInputs?.length) await assertHostInstallationHold(state, installationId)
      const running = await execute('docker', ['compose', '--env-file', stackEnv, '-f', previousCompose!, 'ps', '--status', 'running', '--services'], root, previousComposeEnvironment)
      if (typeof running !== 'string') throw new Error('previous Compose service state is unavailable')
      const runningServices = [...new Set(running.trim().split(/\s+/).filter(Boolean))]
      if (runningServices.some(role => !['business', 'control'].includes(role))) throw new Error('unexpected service in previous Teams Compose stack')
      previousServices = runningServices.filter(role => affectedRoles.includes(role as ServerRole))
      if (previousUnit) {
        const status = await execute('systemctl', ['show', `icode-teams-updater@${options.environment}.service`, '--property=ActiveState', '--value'])
        if (typeof status !== 'string' || !['active', 'inactive', 'failed'].includes(status.trim())) throw new Error('previous updater state is unavailable or transitioning')
        updaterWasActive = status.trim() === 'active'
      }
      await transactionJournal.save('previous-services', { previousServices, updaterWasActive })
      await transactionJournal.save('phase', { phase: 'stopping' })
      stopped = true
      if (previousUnit) await execute('systemctl', ['stop', `icode-teams-updater@${options.environment}.service`])
      if (affectedRoles.length) await execute('docker', ['compose', '--env-file', stackEnv, '-f', previousCompose!, 'stop', ...affectedRoles], root, previousComposeEnvironment)
    }
    await transactionJournal.save('phase', { phase: 'copying' })
    await transactionJournal.save('stopped-state-capacity', await assertServerStateCapacity(state, stateScopes))
    for (const scope of stateScopes) {
      const snapshot = await captureServerState(join(state, scope.role), join(transaction, `previous-${scope.role}`), scope)
      await transactionJournal.save(`state-snapshot-${scope.role}`, snapshot)
      snapshots.set(scope.role, snapshot)
    }
    await transactionJournal.save('snapshot-set', { roles: affectedRoles })
    snapshotsReady = true
    await transactionJournal.save('phase', { phase: 'switching' })
    if (!preserveApplications) {
      stateMayHaveChanged = true
      const publication = admitted ?? (archivedInitialization ? { components: archivedInitialization.map(release => ({ release })) } : undefined)
      await prepareBootstrapCandidates(deployment, join(state, 'business'), environmentPlugins, publication ? await productionBootstrapPolicy(publication, { root, values, observe }) : undefined, observe)
    }
    if (!previousConfig) await execute('chown', ['-R', '1000:1000', join(state, 'control'), join(state, 'business'), values.ICODE_ARTIFACT_ARCHIVE_ROOT_HOST])
    else if (!preserveApplications) await execute('chown', ['-R', '1000:1000', join(state, 'business', 'server-components')])
    await rm(candidateLink, { force: true })
    await symlink(join('deployments', deploymentName), candidateLink)
    await writeFile(configCandidate, nextConfig, { mode: 0o600, flush: true })
    for (const component of selectedHosts.filter(component => changedHosts.includes(component.role))) {
      const role = component.role
      const directory = join(root, 'components', `${role}-host`)
      const link = join(directory, '.current')
      const identity = join(directory, '.identity.env')
      const selection = join(directory, '.program-selection.json')
      const original = previousComponents[role], prior = original.identity && /^ICODE_COMPONENT_VERSION=([^\n]+)\nICODE_COMPONENT_SHA256=([a-f0-9]{64})\n$/.exec(original.identity.toString('utf8'))
      if (original.current && (!prior || original.current !== `releases/${prior[2]}`)) throw new Error('original Host program identity differs')
      const selected = checkedHostProgramSelection({ schemaVersion: 1, componentId: `${role}-host`, current: { componentId: `${role}-host`, version: component.version, sha256: component.sha256 },
        previous: prior ? { componentId: `${role}-host`, version: prior[1], sha256: prior[2] } : null }, `${role}-host`)
      await writeFile(identity, `ICODE_COMPONENT_VERSION=${component.version}\nICODE_COMPONENT_SHA256=${component.sha256}\n`, { mode: 0o600, flush: true })
      await writeFile(selection, JSON.stringify(selected), { mode: 0o600, flush: true })
      await rm(link, { force: true }); await symlink(join('releases', component.sha256), link)
      await rename(link, join(directory, 'current')); await rename(identity, join(directory, 'identity.env'))
      await rename(selection, join(directory, 'program-selection.json'))
    }
    await rename(candidateLink, join(root, 'current'))
    await rename(configCandidate, stackEnv)
    await execute('docker', ['compose', '--env-file', stackEnv, '-f', composeFile, 'config', '-q'], root, nextComposeEnvironment)
    started = affectedRoles.length > 0
    stateMayHaveChanged ||= started
    if (affectedRoles.length) await execute('docker', ['compose', '--env-file', stackEnv, '-f', composeFile, 'up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '120', ...affectedRoles], root, nextComposeEnvironment)
    if (affectedRoles.includes('business')) await execute('curl', ['-fsS', `${values.ICODE_BUSINESS_HEALTH_URL}`])
    if (affectedRoles.includes('control')) await execute('curl', ['-fsS', `${values.ICODE_CONTROL_URL}/health`])
    if (!options.catalogUpdate) {
      const bootstrap = join(root, 'current', 'bootstrap-business-plugins.js')
      await execute(process.execPath, preserveApplications ? [bootstrap, '--verify-only'] : [bootstrap], join(root, 'current'), { ...process.env, ...values, ICODE_INSTALL_TRACEPARENT: observe.headers().traceparent })
    }
    updaterChanged = true
    await copyFile(join(payload, 'icode-teams-updater@.service'), updaterUnit)
    if (previousDropin) await rm(updaterDropin)
    await execute('systemctl', ['daemon-reload'])
    await execute('systemctl', ['enable', `icode-teams-updater@${options.environment}.service`])
    await execute('systemctl', ['restart', `icode-teams-updater@${options.environment}.service`])
    await transactionJournal.save('phase', { phase: 'committed' })
    recovered = true
  } catch (error) {
    try {
      if (!snapshotsReady) for (const role of affectedRoles) {
        await rm(join(transaction, `previous-${role}`), { recursive: true, force: true })
        await rm(join(transaction, `state-snapshot-${role}.json`), { force: true })
      }
      else for (const [role, snapshot] of snapshots) await verifyServerStateSnapshot(join(transaction, `previous-${role}`), snapshot)
      await transactionJournal.save('phase', { phase: 'restoring', snapshotsReady })
      if (updaterChanged) await execute('systemctl', ['stop', `icode-teams-updater@${options.environment}.service`])
      if (started) await execute('docker', ['compose', '--env-file', stackEnv, '-f', composeFile, 'stop', ...affectedRoles], root, nextComposeEnvironment)
      if (stateMayHaveChanged) for (const [role, snapshot] of snapshots) await restoreServerState(join(transaction, `previous-${role}`), join(state, role), snapshot, join(transaction, `restored-${role}`))
      if (previousCurrent) {
        await rm(candidateLink, { force: true }); await symlink(previousCurrent, candidateLink); await rename(candidateLink, join(root, 'current'))
      } else await rm(join(root, 'current'), { force: true })
      for (const role of affectedRoles) {
        const directory = join(root, 'components', `${role}-host`)
        const previous = previousComponents[role]!
        const link = join(directory, '.current'), identity = join(directory, '.identity.env')
        await rm(link, { force: true })
        if (previous.current) { await symlink(previous.current, link); await rename(link, join(directory, 'current')) }
        else await rm(join(directory, 'current'), { force: true })
        if (previous.identity) { await writeFile(identity, previous.identity, { mode: 0o600, flush: true }); await rename(identity, join(directory, 'identity.env')) }
        else await rm(join(directory, 'identity.env'), { force: true })
        const selection = join(directory, '.program-selection.json')
        if (previous.selection) { await writeFile(selection, previous.selection, { mode: 0o600, flush: true }); await rename(selection, join(directory, 'program-selection.json')) }
        else await rm(join(directory, 'program-selection.json'), { force: true })
      }
      if (previousConfig) { await writeFile(configCandidate, previousConfig, { mode: 0o600, flush: true }); await rename(configCandidate, stackEnv) }
      else await rm(stackEnv, { force: true })
      if (updaterChanged) {
        if (previousUnit) { await writeFile(updaterUnit + '.recovery', previousUnit, { mode: 0o644, flush: true }); await rename(updaterUnit + '.recovery', updaterUnit) }
        else await rm(updaterUnit, { force: true })
        if (previousDropin) { await writeFile(updaterDropin + '.recovery', previousDropin, { mode: 0o644, flush: true }); await rename(updaterDropin + '.recovery', updaterDropin) }
        await execute('systemctl', ['daemon-reload'])
      }
      if (previousConfig && stopped) {
        if (previousServices.length) await execute('docker', ['compose', '--env-file', stackEnv, '-f', previousCompose!, 'up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '120', ...previousServices], root, previousComposeEnvironment)
        if (updaterWasActive) await execute('systemctl', ['restart', `icode-teams-updater@${options.environment}.service`])
      }
      await transactionJournal.save('phase', { phase: 'restored' })
      recovered = true
    } catch (rollbackError) { throw new AggregateError([error, rollbackError], `server installation failed and rollback did not recover; retained state: ${transaction}`) }
    throw error
  } finally {
    await rm(candidateLink, { force: true }); await rm(configCandidate, { force: true })
    if (recovered) await rm(transaction, { recursive: true, force: true })
  }

}

export async function installServer(options: InstallServerOptions, execute: Execute = run): Promise<void> {
  const config = checkedEnvironment(await readFile(resolve(options.config), 'utf8'), checkedServerInstallationProfile(options.environment))
  if (options.environment === 'main' && !options.root && (!config.split(/\r?\n/).includes('ICODE_DEPLOYMENT_ROOT=/opt/icode-teams/main')
    || !config.split(/\r?\n/).includes('COMPOSE_PROJECT_NAME=icode-teams-main')
    || !options.state && !config.split(/\r?\n/).includes('ICODE_STATE_ROOT=/var/lib/icode-teams/main'))) throw new Error('MAIN installation naming requires explicit state-preserving relocation before deployment')
  const root = resolve(options.root ?? `/opt/icode-teams/${options.environment}`)
  const journal = operationJournal(options.journalDirectory ?? join(root, 'logs/server-install-operations'))
  const telemetry = setupTelemetry({ serviceName: 'server-installer', record: record => journal.record(record) })
  try {
    await telemetry.observe.run('server.install', { componentId: 'server-installer', version: options.release, dryRun: options.dryRun === true }, async operation => {
      await mkdir(root, { recursive: true })
      const unlock = await acquireFileLock(join(root, '.server-install.lock'))
      let runtimePayload: string | undefined
      try {
        const release = options.catalogUpdate?.runtimeRelease ?? JSON.parse(await readFile(join(options.payload, 'runtime.release.json'), 'utf8'))
        assertServerRuntimeRelease(release)
        if (options.catalogUpdate?.retainRuntime) {
          if (options.catalogUpdate.runtimeArchive || !config.split(/\r?\n/).some(line => /^ICODE_SERVER_RELEASES_FILE=\/run\/icode-instance\/[a-f0-9]{64}\.releases\.json$/.test(line))) throw new Error('retained runtime requires an archived server selection without a replacement archive')
        } else {
          const archive = options.catalogUpdate?.runtimeArchive ?? join(options.payload, 'server-runtime.zip')
          if (await runtimeFileSha256(archive) !== release.sha256) throw new Error('infrastructure runtime archive checksum mismatch')
          runtimePayload = await mkdtemp(join(root, '.runtime-'))
          unpackServerRuntime(archive, runtimePayload)
        }
        await installServerWork(options, execute, telemetry.observe, runtimePayload)
      } finally {
        if (runtimePayload) await rm(runtimePayload, { recursive: true, force: true })
        await unlock()
      }
      operation.event(options.dryRun ? 'server.install.validated' : 'server.install.committed', { version: options.release, dryRun: options.dryRun === true })
      operation.result({ version: options.release, dryRun: options.dryRun === true })
    })
  } finally {
    await telemetry.shutdown()
    await journal.close()
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--capabilities') { console.log(JSON.stringify({ serverHostInstallation: 1 })); return }
  const value = (name: string) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1] }
  const environment = checkedServerInstallationProfile(value('--environment') ?? '')
  const release = value('--release')
  const payload = value('--payload')
  const config = value('--config')
  const cancelHold = value('--cancel-hold'), holdOwner = value('--hold-owner')
  if (['--cancel-hold', '--hold-owner'].some(name => args.includes(name) && (args.filter(arg => arg === name).length !== 1 || !value(name) || value(name)!.startsWith('--'))) || Boolean(cancelHold) !== Boolean(holdOwner) || (cancelHold && (!value('--recover') || args.includes('--status')))) throw new Error('explicit hold cancellation requires --recover TRANSACTION --cancel-hold SELECTION --hold-owner OWNER')
  if (args.includes('--status') || value('--recover')) {
    if (!['prod', 'test', 'main'].includes(environment)) throw new Error('server recovery requires the original environment')
    const root = resolve(value('--root') ?? `/opt/icode-teams/${environment}`)
    const state = resolve(value('--state') ?? `/var/lib/icode-teams/${environment}`)
    console.log(JSON.stringify(args.includes('--status') ? await serverInstallStatus(root, state)
      : await recoverServerInstall({ root, state, environment, systemdDir: value('--systemd-dir') ?? '/etc/systemd/system', transaction: value('--recover')!, ...(cancelHold ? { cancelHold: { candidateId: cancelHold, createdBy: holdOwner! } } : {}) }, run)))
    return
  }
  if (!['prod', 'test', 'main'].includes(environment) || !release || !payload || !config) throw new Error('usage: install-server.js --environment prod|test|main --release VERSION --payload DIRECTORY --config FILE [--dry-run] [--skip-pull]')
  const materialsManifest = value('--materials-manifest'), runtimeManifest = value('--runtime-manifest'), runtimeArchive = value('--runtime-archive')
  if ([materialsManifest, runtimeManifest, runtimeArchive].some(Boolean) && (!materialsManifest || !runtimeManifest || Boolean(runtimeArchive) === args.includes('--retain-runtime'))) throw new Error('catalog update requires exact materials and runtime inputs')
  const catalogUpdate = materialsManifest ? { materialsRelease: JSON.parse(await readFile(materialsManifest, 'utf8')), runtimeRelease: JSON.parse(await readFile(runtimeManifest!, 'utf8')), ...(runtimeArchive ? { runtimeArchive } : { retainRuntime: true as const }) } : undefined
  const hosts: Array<{ artifact: string; release: ReleaseManifest }> = []
  for (const role of ['control', 'business']) {
    const artifact = value(`--${role}-host-artifact`), manifest = value(`--${role}-host-manifest`)
    if (Boolean(artifact) !== Boolean(manifest) || artifact && !catalogUpdate) throw new Error('Host staging requires a catalog update and exact artifact/manifest pair')
    if (artifact) {
      const release = JSON.parse(await readFile(manifest!, 'utf8')) as ReleaseManifest
      if (release.componentId !== `${role}-host`) throw new Error('Host manifest role differs from requested input')
      hosts.push({ artifact, release })
    }
  }
  const selectedUpdate = catalogUpdate && { ...catalogUpdate, ...(hosts.length ? { hosts } : {}) }
  await installServer({ environment, release, payload, config, ...(selectedUpdate ? { catalogUpdate: selectedUpdate } : {}), archive: value('--archive'), dryRun: args.includes('--dry-run'), skipPull: args.includes('--skip-pull') })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) await main()
