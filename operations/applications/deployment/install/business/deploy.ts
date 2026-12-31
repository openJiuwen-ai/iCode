// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertProductReleases } from '../../../../../engineering/release/contracts/product-release.js'
import { checkedServerReleases, selectServerReleases, serverInstallationReleases, serverReleaseSelectionId } from '../../../../../engineering/release/src/server-release-selection.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { PluginRetirement } from '../../../../../engineering/release/contracts/plugin-retirement.js'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { pluginInstallSelection } from '../../src/runtime/plugin-selection.js'
import { dynamicPluginCatalogFromReleases, type DynamicPluginEntry } from '../../src/environment-plugins.js'
import type { EnvironmentPlugins } from '../../contracts/environment-plugins.js'
import { pluginCatalog } from '../../../../../engineering/release/contracts/plugin-catalog.generated.js'
import { loadDeploymentCandidate, candidateCatalog } from '../../src/candidate-admission.js'
import { fetchCandidateCatalog } from '../../src/candidate-catalog.js'
import { checkedDeploymentPolicy, serverInstallationProfile } from '../../contracts/deployment-policy.js'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertBusinessStorageCapabilities, parseBusinessYaml, domainComponent, type BusinessYaml } from './yaml-config.js'
import { convertLegacyBusinessYaml } from './legacy-conversion.js'
import { command, deployBusiness, prepareBusinessTool } from './deploy-business.js'
import { stackValues, checkedBusinessSpec, type BusinessDeploymentSpec } from './spec.js'
import { npmRegistryArguments } from '../../../../../engineering/release/npm-registry-config.js'
import { fetchNpmReleaseCatalog, eligibleCatalogReleases } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { createPluginFeeds } from '../../../../../engineering/release/src/plugin-feed.js'
import { latestComponentReleases } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { metricTokenPattern } from '../../../../../observability/telemetry/src/metrics/limits.js'
import { deploymentJournal } from './deployment-journal.js'
import { replaceEnv } from '../server/env-file.js'
import { checkedObjectStorageConfig } from '../../../../../framework/shared/plugin-validation/object-storage-config.js'
import { readObsKeyFile } from '../../../../../framework/shared/plugin-validation/object-storage-key-file.js'
import { readBusinessRuntime, type PreparedRuntime } from './runtime-inputs.js'
import { prepareDeploymentMigration } from '../../../../../engineering/release/src/deployment-migration.js'

async function optional(file: string) { try { return await readFile(file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error } }
async function privateFile(file: string, content: string) {
  const pending = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try { await writeFile(pending, content, { flag: 'wx', mode: 0o600, flush: true }); await rename(pending, file) }
  finally { await rm(pending, { force: true }) }
}

async function readFeedCredentialFile(file: string, label: string, requirePrivate: boolean): Promise<string> {
  const info = await lstat(file)
  if (!info.isFile() || info.size === 0 || info.size > 1024 * 1024) {
    throw new Error(`artifacts.feeds ${label} must be a nonempty regular file of at most 1 MiB: ${file}`)
  }
  if (requirePrivate && (info.mode & 0o077) !== 0) {
    throw new Error(`artifacts.feeds ${label} must be a private regular file (0600): ${file}`)
  }
  const bytes = await readFile(file)
  const content = bytes.toString('utf8')
  if (!Buffer.from(content).equals(bytes) || content.includes('\0') || !content.trim()) {
    throw new Error(`artifacts.feeds ${label} must be nonempty UTF-8 text without NUL: ${file}`)
  }
  return content
}

function resolveDeploymentPlugin(id: string, dynamicCatalog: readonly DynamicPluginEntry[]): { id: string; client?: string; service?: string } | undefined {
  const dynamicEntry = dynamicCatalog.find(item => item.id === id || item.service === id)
  const staticEntry = pluginCatalog.find(item => item.id === id || item.service === id)
  if (dynamicEntry) {
    if (!dynamicEntry.service && staticEntry?.service && !dynamicCatalog.some(other => other.id !== dynamicEntry.id && other.service === staticEntry.service)) {
      return { ...dynamicEntry, service: staticEntry.service }
    }
    return dynamicEntry
  }
  return staticEntry
}

export function assertArchivedPluginSelection(
  policy: EnvironmentPlugins,
  releases: ReleaseManifest[],
  catalogReleases?: ReleaseManifest[],
) {
  const dynamic = dynamicPluginCatalogFromReleases(catalogReleases ?? releases)
  const disabledSet = new Set(policy.disabled)
  for (const plugin of dynamic) {
    if (disabledSet.has(plugin.id) || (plugin.service !== undefined && disabledSet.has(plugin.service))) continue
    if (plugin.service && !releases.some(release => release.componentId === plugin.service)) {
      throw new Error(`enabled server component has no archived version: ${plugin.service}`)
    }
  }
  const configuredIds = [...new Set([...Object.keys(policy.config), ...Object.keys(policy.secrets ?? {})])]
  for (const id of configuredIds) {
    if (disabledSet.has(id)) continue
    const plugin = resolveDeploymentPlugin(id, dynamic)
    if (!plugin) throw new Error(`unknown environment plugin: ${id}`)
    if (plugin.service && !releases.some(release => release.componentId === plugin.service)) {
      throw new Error(`enabled server component has no archived version: ${plugin.service}`)
    }
  }
}

export async function compileBusinessYaml(config: BusinessYaml, root: string, existing: { stack: string | null; secrets: Record<string, string>; site?: string; siteSha256?: string }, cliVersion: string, archived?: ReleaseManifest[], runtimeInput?: PreparedRuntime, testRetirements?: PluginRetirement[], catalogReleases?: ReleaseManifest[]): Promise<BusinessDeploymentSpec> {
  const runtime = runtimeInput ?? await readBusinessRuntime(config.runtime)
  const policy = checkedDeploymentPolicy(config.environment, config.purpose ? { purpose: config.purpose, candidateFile: config.candidateFile, productionArchive: config.productionArchive, ...(config.mainValidationNodeIds ? { mainValidationNodeIds: config.mainValidationNodeIds } : {}), ...(config.mainSideValidationNodeIds ? { mainSideValidationNodeIds: config.mainSideValidationNodeIds } : {}) } : undefined)
  await mkdir(root, { recursive: true, mode: 0o700 }); await chmod(root, 0o700)
  if (archived && policy.purpose === 'main' && archived.some(item => item.version.includes('-'))) throw new Error('MAIN archived releases require stable versions')
  if (archived) assertArchivedPluginSelection(config.plugins, archived, catalogReleases)
  const candidate = await loadDeploymentCandidate(policy)
  const retirements = candidate?.retirements ?? testRetirements ?? []
  const catalogUpdate = candidate?.combination.scope === 'catalog' || Boolean(archived && !config.bootstrap)
  if (catalogUpdate && (config.environment === 'prod' && !config.productionArchive || config.bootstrap !== undefined)) throw new Error('catalog update requires MAIN component input without bootstrap')
  if (!catalogUpdate && !config.bootstrap) throw new Error('initial installation requires an explicit bootstrap package')
  if (candidate && (!catalogUpdate && !candidate.components.some(item => item.release.componentId === 'server-install' && item.release.version === config.bootstrap!.version) || !candidate.components.some(item => item.release.componentId === 'control-cli' && item.release.version === cliVersion))) throw new Error('main installation or Control CLI version is outside candidate')
  const dynamicReleases = catalogReleases ?? archived ?? candidate?.components.map(item => item.release) ?? []
  const dynamicCatalog = dynamicPluginCatalogFromReleases(dynamicReleases)
  const serviceComponentFor = (id: string): string | undefined => {
    const resolved = resolveDeploymentPlugin(id, dynamicCatalog)
    if (resolved) return resolved.service
    return id.endsWith('-server') ? id : `${id}-server`
  }
  const environment = config.environment, profile = serverInstallationProfile(environment, policy.purpose), prefix = `/opt/icode-teams/${profile}-secrets`
  const identityFile = join(root, 'identity.json'), identity = JSON.stringify({ instance: config.instance, target: config.server.ssh, environment })
  const previousIdentity = await optional(identityFile)
  if (previousIdentity && previousIdentity !== identity) throw new Error('deployment state belongs to another instance or host')
  await privateFile(identityFile, identity)
  const template = await readFile(new URL(`../server/server-stack.${environment}.env.example`, import.meta.url), 'utf8')
  const defaults = stackValues(template)
  let stack = existing.stack ?? template
  const naming = { COMPOSE_PROJECT_NAME: `icode-teams-${profile}`, ICODE_DEPLOYMENT_ROOT: `/opt/icode-teams/${profile}`, ICODE_STATE_ROOT: `/var/lib/icode-teams/${profile}`, ICODE_RELEASE_ROOT: `/var/lib/icode-artifacts-${profile}/releases`, ICODE_ARTIFACT_ARCHIVE_ROOT_HOST: `/var/lib/icode-artifacts-${profile}/sha256` }
  const previous = existing.stack ? stackValues(existing.stack) : undefined
  if (profile === 'main' && previous && Object.entries(naming).some(([key, value]) => previous[key] !== value)) throw new Error('MAIN installation naming requires explicit state-preserving relocation before deployment')
  if (previous?.ICODE_INSTANCE_PURPOSE && previous.ICODE_INSTANCE_PURPOSE !== policy.purpose) throw new Error('existing instance purpose conflicts; explicit migration is required')
  const secret = async (name: string, supplied?: string) => {
    const file = join(root, name)
    const currentName = { 'artifact-archive-signing-key': 'ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE', 'npm-publish-token': 'ICODE_NPM_TOKEN_FILE' }[name]
    const remote = currentName && previous?.[currentName] ? previous[currentName]! : `${prefix}/${name}`
    const prior = existing.secrets[remote] ?? await optional(file)
    const content = supplied !== undefined ? (prior?.trim() === supplied ? prior : supplied) : prior ?? randomBytes(32).toString('base64url')
    await privateFile(file, content)
    return { source: file, target: remote }
  }
  const hashedSecret = async (baseName: string, content: string) => {
    const digest = createHash('sha256').update(content).digest('hex')
    const filename = `${baseName}-${digest}.json`
    const file = join(root, filename)
    await privateFile(file, content)
    return { source: file, target: `${prefix}/${filename}` }
  }
  const secrets = await Promise.all([secret('npm-publish-token', config.artifacts.token), secret('artifact-archive-signing-key')])
  let pluginSecretsTarget = ''
  if (config.plugins.secrets && Object.keys(config.plugins.secrets).length) {
    const compiledSecretsMap: Record<string, Record<string, string>> = {}
    for (const [id, entries] of Object.entries(config.plugins.secrets)) {
      const pairedService = serviceComponentFor(id)
      if (pairedService && pairedService !== id) {
        compiledSecretsMap[pairedService] = { ...(compiledSecretsMap[pairedService] ?? {}), ...entries }
      }
    }
    for (const [id, entries] of Object.entries(config.plugins.secrets)) {
      compiledSecretsMap[id] = { ...(compiledSecretsMap[id] ?? {}), ...entries }
    }
    const compiledSecrets = await hashedSecret('plugin-secrets', JSON.stringify(compiledSecretsMap))
    secrets.push(compiledSecrets)
    pluginSecretsTarget = compiledSecrets.target
  }
  let pluginFeedTarget = ''
  let pluginFeedKeysDirectory = ''
  if (config.artifacts.feeds?.length) {
    const feedFiles: Array<{ index: number; field: 'publicKeyFile' | 'promotionPublicKeyFile' | 'tokenFile'; filename: string; content: string }> = []
    for (let index = 0; index < config.artifacts.feeds.length; index++) {
      const feed = config.artifacts.feeds[index]!
      feedFiles.push({
        index,
        field: 'publicKeyFile',
        filename: `${index}-public-key.pem`,
        content: await readFeedCredentialFile(feed.publicKeyFile, 'publicKeyFile', false),
      })
      if (feed.promotionPublicKeyFile !== undefined) {
        feedFiles.push({
          index,
          field: 'promotionPublicKeyFile',
          filename: `${index}-promotion-public-key.pem`,
          content: await readFeedCredentialFile(feed.promotionPublicKeyFile, 'promotionPublicKeyFile', false),
        })
      }
      feedFiles.push({
        index,
        field: 'tokenFile',
        filename: `${index}-token`,
        content: await readFeedCredentialFile(feed.tokenFile, 'tokenFile', true),
      })
    }
    const feedKeysDigest = createHash('sha256')
      .update(JSON.stringify(feedFiles.map(({ filename, content }) => [filename, content])))
      .digest('hex')
    pluginFeedKeysDirectory = `/opt/icode-teams/${profile}-feed-keys/${feedKeysDigest}`
    const compiledFeeds = config.artifacts.feeds.map(feed => ({ ...feed }))
    for (const entry of feedFiles) {
      const source = join(root, `feed-${feedKeysDigest}-${entry.filename}`)
      const target = `${pluginFeedKeysDirectory}/${entry.filename}`
      await privateFile(source, entry.content)
      secrets.push({ source, target })
      compiledFeeds[entry.index]![entry.field] = target
    }
    const compiledFeed = await hashedSecret('private-plugins', JSON.stringify(compiledFeeds))
    secrets.push(compiledFeed)
    pluginFeedTarget = compiledFeed.target
  }
  const internals: Record<string, string> = {}
  for (const key of ['ICODE_BUSINESS_TOKEN', 'ICODE_BUSINESS_CALL_TOKEN', 'ICODE_HOST_TOKEN', 'ICODE_ENROLLMENT_TOKEN']) {
    const file = join(root, key)
    internals[key] = previous?.[key] ?? await optional(file) ?? randomBytes(32).toString('base64url')
    await privateFile(file, internals[key])
  }
  const metricsTokenFile = join(root, 'ICODE_METRICS_TOKEN')
  const metricsToken = runtime.environment.ICODE_METRICS_TOKEN ?? previous?.ICODE_METRICS_TOKEN ?? await optional(metricsTokenFile) ?? randomBytes(32).toString('base64url')
  if (!metricTokenPattern.test(metricsToken)) throw new Error('ICODE_METRICS_TOKEN must be 32-256 characters of A-Z a-z 0-9 _ -')
  await privateFile(metricsTokenFile, metricsToken)
  const controlPort = previous?.ICODE_CONTROL_BIND_PORT ?? (environment === 'test' ? '46830' : '46800')
  const businessPort = previous?.ICODE_BUSINESS_BIND_PORT ?? (environment === 'test' ? '46840' : '46810')
  const retired = new Set(retirements.filter(item => item.host === 'service').map(item => item.componentId))
  const url = new URL(config.access.url)
  const disabledSet = new Set(config.plugins.disabled)
  const disabledServices = [...new Set([
    ...config.plugins.disabled.flatMap(id => {
      const component = serviceComponentFor(id)
      return component ? [component] : []
    }),
    ...Object.entries(config.domains).flatMap(([name, value]) => {
      if (value.enabled) return []
      const component = serviceComponentFor(name)
      return component ? [component] : []
    }),
    ...retired,
  ])]
  const disabledServiceSet = new Set(disabledServices)
  const catalogServices = dynamicCatalog.length
    ? dynamicCatalog.flatMap(plugin => plugin.service && !disabledSet.has(plugin.id) && !disabledServiceSet.has(plugin.service) ? [plugin.service] : [])
    : pluginCatalog.flatMap(plugin => plugin.service && !disabledSet.has(plugin.id) && !disabledServiceSet.has(plugin.service) ? [plugin.service] : [])
  const explicitTargetServices = config.deployment.strategy === 'explicit'
    ? Object.keys(config.deployment.targets ?? {}).filter(componentId => componentId.endsWith('-server') && !disabledServiceSet.has(componentId))
    : []
  const enabledServices = [...new Set([
    ...catalogServices,
    ...explicitTargetServices,
    ...Object.entries(config.domains).flatMap(([name, value]) => {
      if (!value.enabled) return []
      const component = serviceComponentFor(name)
      return component && !disabledServiceSet.has(component) ? [component] : []
    }),
  ])]
  let objectStorage: BusinessDeploymentSpec['objectStorage']
  if (config.storage !== undefined || previous?.ICODE_OBJECT_STORAGE_CONFIG_FILE) {
    const storage = checkedObjectStorageConfig({ schemaVersion: 1, ...(config.storage ?? { stores: {}, bindings: {} }) })
    assertBusinessStorageCapabilities(storage, enabledServices)
    const keys: Record<string, { accessKey: string; secretKey: string }> = {}
    for (const [name, store] of Object.entries(storage.stores)) {
      if (store.provider === 'huawei-obs' && store.credentials.type === 'ak-sk-file') keys[name] = await readObsKeyFile(store.credentials.file)
    }
    const keysDigest = createHash('sha256').update(JSON.stringify(keys)).digest('hex')
    const keysDirectory = `/opt/icode-teams/${profile}-storage-keys/${keysDigest}`
    for (const [name, pair] of Object.entries(keys)) {
      const source = join(root, `obs-${name}-${keysDigest}.json`), target = `${keysDirectory}/${name}.json`
      await privateFile(source, JSON.stringify(pair))
      secrets.push({ source, target })
      ;(storage.stores[name] as import('../../../../../framework/shared/plugin-contracts/object-storage-deployment.js').ObsStoreConfig).credentials = { type: 'ak-sk-file', file: target }
    }
    const content = JSON.stringify(storage)
    const sha256 = createHash('sha256').update(content).digest('hex')
    const source = join(root, `object-storage-${sha256}.json`)
    await privateFile(source, content)
    objectStorage = { source, target: `/opt/icode-teams/${profile}-config/object-storage-${sha256}.json`, sha256, keysDirectory }
  }
  stack = replaceEnv(stack, {
    ...internals, ICODE_METRICS_TOKEN: metricsToken, COMPOSE_PROJECT_NAME: previous?.COMPOSE_PROJECT_NAME ?? naming.COMPOSE_PROJECT_NAME,
    ICODE_MAIN_VALIDATION_NODE_IDS: policy.mainValidationNodeIds?.join(',') ?? '',
    ICODE_MAIN_SIDE_VALIDATION_NODE_IDS: policy.mainSideValidationNodeIds?.join(',') ?? '',
    ICODE_SERVER_RELEASES_FILE: archived ? `/run/icode-instance/${serverReleaseSelectionId(serverInstallationReleases(archived, policy.purpose))}.releases.json` : '',
    ICODE_INSTANCE_PURPOSE: policy.purpose, ICODE_PRODUCTION_ARCHIVE: config.productionArchive ?? '', ICODE_MAIN_CANDIDATE_FILE: candidate ? `/run/icode-instance/${candidate.id}.json` : '',
    ICODE_DEPLOYMENT_ENVIRONMENT: environment, ICODE_DEPLOYMENT_ROOT: naming.ICODE_DEPLOYMENT_ROOT,
    ICODE_STATE_ROOT: previous?.ICODE_STATE_ROOT ?? naming.ICODE_STATE_ROOT,
    ICODE_RELEASE_ROOT: previous?.ICODE_RELEASE_ROOT ?? (profile === 'main' ? naming.ICODE_RELEASE_ROOT : defaults.ICODE_RELEASE_ROOT),
    ICODE_ARTIFACT_ARCHIVE_ROOT_HOST: previous?.ICODE_ARTIFACT_ARCHIVE_ROOT_HOST ?? (profile === 'main' ? naming.ICODE_ARTIFACT_ARCHIVE_ROOT_HOST : defaults.ICODE_ARTIFACT_ARCHIVE_ROOT_HOST),
    ICODE_STACK_ENV: `/opt/icode-teams/${profile}/stack.env`, ICODE_COMPOSE_FILE: `/opt/icode-teams/${profile}/current/compose.yaml`,
    ICODE_CONTROL_BIND_PORT: controlPort, ICODE_BUSINESS_BIND_PORT: businessPort,
    ICODE_CONTROL_URL: `http://127.0.0.1:${controlPort}`, ICODE_BUSINESS_MANAGEMENT_URL: `http://127.0.0.1:${businessPort}`,
    ICODE_BUSINESS_HEALTH_URL: `http://127.0.0.1:${businessPort}/health`,
    ICODE_PLUGIN_POLICY: JSON.stringify({ disabled: config.plugins.disabled, config: {} }),
    ICODE_PLUGIN_SECRETS_FILE: pluginSecretsTarget,
    ICODE_PLUGIN_FEED_FILE: pluginFeedTarget,
    ICODE_PLUGIN_FEED_KEYS_DIRECTORY: pluginFeedKeysDirectory,
    ICODE_ARTIFACT_ARCHIVE_ORIGIN: new URL(config.access.url).origin,
    ICODE_CHRYS_ARCHIVE_ORIGIN: previous?.ICODE_CHRYS_ARCHIVE_ORIGIN ?? '',
    ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: previous?.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED ?? '',
    ICODE_CHRYS_SYNC_INTERVAL_MS: previous?.ICODE_CHRYS_SYNC_INTERVAL_MS ?? '',
    ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: previous?.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE ?? '',
    ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: previous?.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE ?? '',
    ICODE_NPM_REGISTRY: config.artifacts.registry, ICODE_NPM_TOKEN_FILE: secrets[0]!.target,
    ICODE_PLUGIN_MARKET_REGISTRY: config.artifacts.marketRegistry ?? '',
    ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE: secrets[1]!.target,
    ICODE_ADMIN_USERNAME: config.account.admin.username, ICODE_ADMIN_PASSWORD: config.account.admin.password,
    ICODE_OBJECT_STORAGE_CONFIG_FILE: objectStorage?.target ?? '',
    ICODE_OBJECT_STORAGE_KEYS_DIRECTORY: objectStorage?.keysDirectory ?? '',
    ...runtime.environment,
  })
  const stackFile = join(root, 'stack.env'), registryFile = join(root, 'registry.json'), databaseFile = join(root, 'pg-url')
  await privateFile(stackFile, stack); await privateFile(databaseFile, config.database.connection)
  await privateFile(registryFile, JSON.stringify({ registry: config.artifacts.registry, cache: join(root, 'npm-cache'), tokenFile: secrets[0]!.source, ...(config.productionArchive ? { productionArchive: config.productionArchive } : {}) }))
  const settings = Object.fromEntries(Object.entries(config.plugins.config).flatMap(([id, values]) => {
    const plugin = resolveDeploymentPlugin(id, dynamicCatalog)
    const owner = plugin ? (plugin.service ?? plugin.client!) : (id.endsWith('-server') ? id : `${id}-server`)
    return retired.has(owner) ? [] : [[owner, values]]
  }))
  const runtimeSeeds: NonNullable<BusinessDeploymentSpec['runtime']>['seeds'] = []
  for (const seed of runtime.seeds) {
    if (!enabledServices.includes(seed.componentId)) throw new Error('runtime seed requires an enabled service component')
    const source = join(root, `seed-${seed.componentId}-${seed.sha256}`)
    await privateFile(source, seed.content)
    runtimeSeeds.push({ componentId: seed.componentId, path: seed.path, source, sha256: seed.sha256 })
  }
  const migrations: NonNullable<BusinessDeploymentSpec['migrations']> = []
  for (const migration of config.migrations ?? []) {
    if (!enabledServices.includes(migration.componentId) || !stackValues(stack)[migration.connectionEnvironment]) throw new Error('migration requires an enabled service and an explicit connection environment')
    const release = (archived ?? candidate?.components.map(item => item.release))?.find(item => item.componentId === migration.componentId)
    if (!release) throw new Error('migration requires a frozen published service release')
    migrations.push(await prepareDeploymentMigration({
      migration, release, output: root,
      repository: config.migrationRepository ?? fileURLToPath(new URL('../../../../../', import.meta.url)),
      installPublishedDependencies: config.migrationRepository === undefined,
    }))
  }
  return checkedBusinessSpec({ schema: 1, instance: config.instance, environment, target: config.server.ssh,
    purpose: policy.purpose, ...(config.productionArchive ? { productionArchive: config.productionArchive } : {}), ...(candidate ? { candidate: { source: config.candidateFile!, id: candidate.id } } : {}),
    ...(archived ? { releases: archived } : {}),
    ...(archived && (config.access.mode === 'external' || policy.purpose === 'dev' && testRetirements !== undefined) ? { requestScope: randomBytes(32).toString('hex') } : {}),
    ...(testRetirements ? { testRetirements } : {}),
    release: catalogUpdate ? archived?.find(item => item.componentId === 'server-deployment')?.version ?? candidate!.combination.version! : config.bootstrap!.version, stackEnvFile: stackFile, registryConfigFile: registryFile,
    database: { ...(config.database.probePort ? { probePort: config.database.probePort } : {}), connectionFile: databaseFile, name: config.database.name }, secrets,
    ...(config.runtime ? { runtime: { environment: Object.keys(runtime.environment), seeds: runtimeSeeds } } : {}),
    ...(migrations.length ? { migrations } : {}),
    ...(objectStorage ? { objectStorage } : {}),
    ingress: { ...(config.access.mode === 'external' ? { external: true, backendUrl: config.access.backendUrl } : {}),
      ...(config.access.updaterCaFile ? { updaterCaFile: config.access.updaterCaFile } : {}), site: existing.site ?? `teams-${config.instance}`, hostname: url.hostname, port: Number(url.port || 443), certificate: config.access.certificate, certificateKey: config.access.privateKey, ...((config.access.previousSha256 ?? existing.siteSha256) ? { previousSha256: config.access.previousSha256 ?? existing.siteSha256 } : {}) },
    controlCli: { prefix: join(root, 'control-cli'), version: cliVersion },
    plugins: config.deployment.strategy === 'explicit' ? Object.entries(config.deployment.targets!).filter(([componentId]) => componentId.endsWith('-server')).filter(([componentId]) => !retired.has(componentId)).map(([componentId, version]) => ({ componentId, version })) : [],
    deployment: { strategy: config.deployment.strategy, disabledPlugins: config.plugins.disabled, components: enabledServices,
      disabled: disabledServices, settings },
  })
}

export function installedBusinessControlCli(source: string, cache: string, version: string): BusinessDeploymentSpec['controlCli'] {
  const result = JSON.parse(source)
  if (!result || result.package !== '@icode-teams/component-control-cli' || result.version !== version
    || typeof result.executable !== 'string' || !isAbsolute(result.executable)) throw new Error('published Control CLI installer returned an invalid identity')
  const prefix = dirname(dirname(dirname(result.executable)))
  if (!prefix.startsWith(resolve(cache) + sep) || result.executable !== join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'icode-teams-control.cmd' : 'icode-teams-control')) throw new Error('published Control CLI executable is outside its installation cache')
  return { prefix, version }
}

export async function readFeedCredentialInputs(config: BusinessYaml) {
  return config.artifacts.feeds?.length
    ? await Promise.all(config.artifacts.feeds.flatMap(feed => [
      readFeedCredentialFile(feed.publicKeyFile, 'publicKeyFile', false),
      ...(feed.promotionPublicKeyFile !== undefined ? [readFeedCredentialFile(feed.promotionPublicKeyFile, 'promotionPublicKeyFile', false)] : []),
      readFeedCredentialFile(feed.tokenFile, 'tokenFile', true),
    ]))
    : []
}

export async function deployYaml(action: 'prepare' | 'plan' | 'apply' | 'verify', file: string, output?: string, resumePreviewIds?: { server?: string; disable?: string }, testRetirements?: PluginRetirement[], testFeedCache?: string) {
  const info = await lstat(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('deployment YAML must be a private regular file (0600)')
  const config = parseBusinessYaml(await readFile(file, 'utf8'))
  if (testFeedCache && (config.purpose !== 'dev' || !config.artifacts.feeds?.length)) throw new Error('shared plugin cache requires a TEST feed')
  const runtime = await readBusinessRuntime(config.runtime)
  if (!output) throw new Error('explicit deployment output required; prepare, plan, apply and verify must share one task directory')
  const result = output
  const state = join(dirname(result), 'prepared')
  const feedCredentialInputs = await readFeedCredentialInputs(config)
  const identity = createHash('sha256').update(await readFile(file)).update(config.releasesFile ? await readFile(config.releasesFile) : '').update(config.releasesFile ? await readFile(`${config.releasesFile}.products.json`) : '')
    .update(config.candidateFile ? await readFile(config.candidateFile) : '').update(JSON.stringify(runtime)).update(feedCredentialInputs.length ? JSON.stringify(feedCredentialInputs) : '').update(testRetirements ? JSON.stringify(testRetirements) : '').digest('hex')
  await mkdir(state, { recursive: true, mode: 0o700 }); await chmod(state, 0o700)
  await mkdir(result, { recursive: true, mode: 0o700 }); await chmod(result, 0o700)
  const unlock = await acquireFileLock(join(state, '.deployment.lock'))
  const journal = deploymentJournal(join(result, 'yaml-operations'))
  const observe = setupTelemetry({ serviceName: 'business-yaml', record: record => journal.record(record) })
  try {
    return await observe.observe.run('business.yaml.deploy', { instance: config.instance, action }, async operation => {
  const specFile = join(state, 'compiled.json')
  const retained = await optional(specFile)
  if (retained) {
    if (await optional(join(state, 'input.sha256')) !== identity) throw new Error('prepared deployment belongs to different environment configuration')
    if (action === 'prepare') return { prepared: true, specFile }
    return deployBusiness(action, specFile, result, resumePreviewIds, testFeedCache)
  }
  await command('ssh', ['-o', 'BatchMode=yes', config.server.ssh, 'sh -s'], await readFile(new URL('./verify-host.sh', import.meta.url), 'utf8'))
  const profile = serverInstallationProfile(config.environment, config.purpose)
  const remoteSource = `const fs=require('fs');const root='/opt/icode-teams/${profile}';if(${JSON.stringify(profile)}==='main'){try{const old=fs.readFileSync('/opt/icode-teams/test/stack.env','utf8');if(old.split(/\\r?\\n/).includes('ICODE_INSTANCE_PURPOSE=main'))throw Error('MAIN installation naming requires explicit state-preserving relocation before deployment')}catch(e){if(e.code!=='ENOENT')throw e}}let stack=null;try{stack=fs.readFileSync(root+'/stack.env','utf8')}catch(e){if(e.code!=='ENOENT')throw e}const secrets={};if(stack)for(const l of stack.split('\\n')){const m=/^ICODE_(?:NPM_TOKEN|ARTIFACT_ARCHIVE_SIGNING_KEY|PLUGIN_SECRETS|PLUGIN_FEED)_FILE=(.+)$/.exec(l);if(m&&m[1])try{secrets[m[1]]=fs.readFileSync(m[1],'utf8')}catch(e){if(e.code!=='ENOENT')throw e}}let site,siteSha256;for(const name of ${config.access.mode === 'external' ? '[]' : "fs.readdirSync('/etc/nginx/sites-enabled')"}){const text=fs.readFileSync('/etc/nginx/sites-enabled/'+name,'utf8');if(text.includes('server_name '+${JSON.stringify(new URL(config.access.url).hostname)}+';')&&text.includes('listen '+${JSON.stringify(new URL(config.access.url).port || '443')}+' ssl')){if(site)throw Error('multiple HTTPS sites own configured domain');site=name;siteSha256=require('crypto').createHash('sha256').update(text).digest('hex')}}console.log(JSON.stringify({stack,secrets,site,siteSha256}))`
  const existing = JSON.parse(await command('ssh', ['-o', 'BatchMode=yes', config.server.ssh, 'node'], remoteSource)) as { stack: string | null; secrets: Record<string, string>; site?: string; siteSha256?: string }
    const registryFile = join(state, 'registry-discovery.json'), tokenFile = join(state, 'discovery-token')
    await privateFile(tokenFile, config.artifacts.token)
    await privateFile(registryFile, JSON.stringify({ registry: config.artifacts.registry, cache: join(state, 'npm-cache'), tokenFile, ...(config.productionArchive ? { productionArchive: config.productionArchive } : {}) }))
    const registry = (await npmRegistryArguments(['--registry-config', registryFile], observe.observe)).registry!
    const candidate = await loadDeploymentCandidate(checkedDeploymentPolicy(config.environment, config.purpose ? { purpose: config.purpose, candidateFile: config.candidateFile, productionArchive: config.productionArchive, ...(config.mainValidationNodeIds ? { mainValidationNodeIds: config.mainValidationNodeIds } : {}), ...(config.mainSideValidationNodeIds ? { mainSideValidationNodeIds: config.mainSideValidationNodeIds } : {}) } : undefined))
    const allowFeeds = (config.purpose === 'dev' || config.purpose === 'prod') && !!config.artifacts.feeds?.length
    let frozen = config.releasesFile ? checkedServerReleases(JSON.parse(await readFile(config.releasesFile, 'utf8')), allowFeeds) : undefined
    if (config.productionArchive && frozen) {
      if (existing.stack) {
        const values = stackValues(existing.stack)
        if (!values.ICODE_SERVER_RUNTIME_VERSION || !values.ICODE_SERVER_INSTALL_MATERIALS) throw new Error('production update requires an initialized v2 installation')
        frozen = frozen.filter(release => release.componentId !== 'server-install')
        delete config.bootstrap
      } else {
        const installation = frozen.find(release => release.componentId === 'server-install')
        if (!installation) throw new Error('confirmed production first installation has no bootstrap materials')
        config.bootstrap = { version: installation.version }
        frozen = frozen.filter(release => release.componentId !== 'server-deployment')
      }
    }
    const catalog = frozen ? await fetchNpmReleaseCatalog(registry, undefined, { includeCurrent: false, releases: serverInstallationReleases(frozen, config.purpose).map(({ componentId, version }) => ({ componentId, version })) })
      : candidate ? await fetchCandidateCatalog(registry, candidate)
      : await fetchNpmReleaseCatalog(registry, undefined, { releases: [...(config.bootstrap ? [{ componentId: 'server-install', version: config.bootstrap.version }] : []), ...Object.entries(config.deployment.targets ?? {}).map(([componentId, version]) => ({ componentId, version }))] })
    if (!catalog) throw new Error('provided publication catalog is unavailable')
    if (candidate) candidateCatalog(candidate, catalog.catalog, config.environment === 'prod' ? 'prod' : 'main')
    const feedAdmission = {
      purpose: config.purpose ?? (config.environment === 'test' ? 'dev' as const : 'prod' as const),
      registry: registry.registry,
      ...(config.productionArchive ? { productionArchive: config.productionArchive } : {}),
    }
    const mergedCatalog = config.artifacts.feeds?.length
      ? await (await createPluginFeeds(config.artifacts.feeds, testFeedCache ?? join(state, 'feed-cache'), feedAdmission)).merge(catalog.catalog)
      : catalog.catalog
    const allCatalogReleases = eligibleCatalogReleases(mergedCatalog, config.environment)
    const dynamicCatalog = dynamicPluginCatalogFromReleases(allCatalogReleases)
    const disabledSet = new Set(config.plugins.disabled)
    const enabledPluginIds = dynamicCatalog
      .filter(plugin => !disabledSet.has(plugin.id) && !(plugin.service !== undefined && disabledSet.has(plugin.service)))
      .map(plugin => plugin.id)
    const archived = frozen ?? (!candidate && config.environment === 'test' ? selectServerReleases(mergedCatalog, { purpose: config.purpose === 'main' ? 'main' : 'dev',
      componentIds: [config.bootstrap ? 'server-install' : 'server-deployment', ...enabledPluginIds.flatMap(id => {
        const plugin = resolveDeploymentPlugin(id, dynamicCatalog)
        return plugin ? (plugin.service ? [plugin.service] : []) : [id.endsWith('-server') ? id : `${id}-server`]
      }), ...Object.keys(config.deployment.targets ?? {})],
      ...(config.deployment.strategy === 'explicit' ? { versions: { ...config.deployment.targets, ...(config.bootstrap ? { 'server-install': config.bootstrap.version } : {}) } } : {}) }) : undefined)
    const releases = archived ?? (candidate ? candidate.components.map(item => item.release) : allCatalogReleases)
    const publishedCheckReleases = candidate ? releases : allCatalogReleases
    if (!archived && enabledPluginIds.length) await pluginInstallSelection(enabledPluginIds, releases, config.plugins, { clientOnly: false, serverOnly: true, services: [] })
    if (candidate && candidate.combination.scope !== 'catalog' && !releases.some(item => item.componentId === 'server-install' && item.version === config.bootstrap?.version)) throw new Error('bootstrap is outside main candidate')
    for (const domain of Object.keys(config.domains)) {
      const plugin = resolveDeploymentPlugin(domain, dynamicCatalog)
      const expectedService = plugin ? plugin.service : domainComponent(domain)
      if (expectedService && (candidate?.retirements ?? testRetirements)?.some(item => item.host === 'service' && item.componentId === expectedService)) continue
      if (!publishedCheckReleases.some(release => (expectedService && release.componentId === expectedService || release.componentId === domain || release.businessScope?.id === domain) && release.type === 'feature')) {
        throw new Error(`domain is not published in this environment: ${domain}`)
      }
    }
    const cli = latestComponentReleases(releases, compareReleaseVersions).find(release => release.componentId === 'control-cli')
    if (!cli) throw new Error('published Control CLI is missing from the configured registry')
    const spec = await compileBusinessYaml(config, state, existing, cli.version, archived, runtime, testRetirements, publishedCheckReleases)
    if (config.releasesFile) spec.products = assertProductReleases(JSON.parse(await readFile(`${config.releasesFile}.products.json`, 'utf8')), archived!, { allowExternalFeeds: allowFeeds })
    const npmrc = join(state, 'install.npmrc'), registryUrl = new URL(config.artifacts.registry)
    await privateFile(npmrc, `registry=${registryUrl.href}\n//${registryUrl.host}${registryUrl.pathname}:_authToken=${config.artifacts.token}\n`)
    const installer = fileURLToPath(new URL('../../../../../engineering/release/install-control-cli.mjs', import.meta.url))
    const { execFile } = await import('node:child_process'), { promisify } = await import('node:util')
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [installer, '--version', cli.version, '--registry', config.artifacts.registry, '--prefix', spec.controlCli.prefix], { env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrc }, maxBuffer: 1024 * 1024 })
      spec.controlCli = installedBusinessControlCli(stdout, spec.controlCli.prefix, cli.version)
    }
    catch { throw new Error('exact published Control CLI installation failed') }
    finally { await rm(npmrc) }
    await prepareBusinessTool(state)
    await privateFile(join(state, 'input.sha256'), identity)
    await privateFile(specFile, JSON.stringify(spec))
    if (action === 'prepare') return { prepared: true, specFile }
    const deployed = await deployBusiness(action, specFile, result, resumePreviewIds, testFeedCache)
    operation.result({ ready: deployed.ready === true })
    return deployed
    })
  } finally { try { await observe.shutdown(); await journal.close() } finally { await unlock() } }
}
async function main() {
  const [action, file, ...remaining] = process.argv.slice(2)
  const output = remaining[0]?.startsWith('--') ? undefined : remaining.shift()
  const extra = remaining
  if (action === 'convert-legacy' && file && output) {
    let legacyEnvFile: string | undefined
    let legacyPluginFeedFile: string | undefined
    while (extra.length) {
      const flag = extra.shift(), value = extra.shift()
      if (!value || !['--env-file', '--plugin-feed'].includes(flag!)) throw new Error('usage: deploy.ts convert-legacy INPUT.yaml OUTPUT.yaml [--env-file FILE] [--plugin-feed FILE]')
      if (flag === '--env-file') {
        if (legacyEnvFile) throw new Error('duplicate --env-file')
        legacyEnvFile = resolve(value)
      } else {
        if (legacyPluginFeedFile) throw new Error('duplicate --plugin-feed')
        legacyPluginFeedFile = resolve(value)
      }
    }
    const converted = convertLegacyBusinessYaml(await readFile(resolve(file), 'utf8'), process.env, {
      ...(legacyEnvFile ? { legacyEnvFile } : {}),
      ...(legacyPluginFeedFile ? { legacyPluginFeedFile } : {}),
      cleanedRuntimeEnvFile: `${resolve(output)}.runtime.env`,
    })
    await writeFile(resolve(output), converted, { mode: 0o600, flag: 'wx', flush: true })
    return
  }
  const resumePreviewIds: { server?: string; disable?: string } = {}
  while (extra.length) {
    const flag = extra.shift(), id = extra.shift()
    if (!id || !/^[a-f0-9]{64}$/.test(id) || !['--resume-server-preview', '--resume-disable-preview'].includes(flag!)) throw new Error('recovery requires --resume-server-preview or --resume-disable-preview and the original ID')
    const kind = flag === '--resume-server-preview' ? 'server' : 'disable'
    if (resumePreviewIds[kind]) throw new Error('duplicate recovery preview')
    resumePreviewIds[kind] = id
  }
  if (!['prepare', 'plan', 'apply', 'verify'].includes(action) || !file) throw new Error('usage: deploy.ts prepare|plan|apply|verify /private/environment.yaml TASK/action [--resume-server-preview ID] [--resume-disable-preview ID]')
  try { console.log(JSON.stringify(await deployYaml(action as 'prepare' | 'plan' | 'apply' | 'verify', resolve(file), output ? resolve(output) : undefined, resumePreviewIds))) }
  catch (error) { console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'YAML business deployment failed' })); process.exitCode = 1 }
}
if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
