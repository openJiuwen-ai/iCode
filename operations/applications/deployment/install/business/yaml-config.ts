// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { resolveEnvironmentPlugins } from '../../src/environment-plugins.js'
import type { EnvironmentPlugins } from '../../contracts/environment-plugins.js'
import { pluginCatalog } from '../../../../../engineering/release/contracts/plugin-catalog.generated.js'
import { checkedDeploymentPolicy, type InstancePurpose } from '../../contracts/deployment-policy.js'
import { load, JSON_SCHEMA } from 'js-yaml'
import { checkedRuntimeConfig } from '../../../src/config-desired.js'
import type { ObjectStorageConfig } from '../../../../../framework/shared/plugin-contracts/object-storage-deployment.js'
import { checkedObjectStorageConfig, configuredStoreCapabilities } from '../../../../../framework/shared/plugin-validation/object-storage-config.js'
import { checkedBusinessRuntime, type BusinessRuntime } from './runtime-inputs.js'
import { checkedDeploymentMigrations, type DeploymentMigration } from '../../../../../engineering/release/contracts/deployment-migration.js'
import { checkedPluginMarketRegistry } from '../../../../../engineering/release/src/npm-artifacts.js'

export interface DeploymentPluginFeed {
  id?: string
  repository: string
  scope: string
  sourceKind: 'teams' | 'third-party'
  prefix?: string
  ownershipHandoff?: string[]
  registry: string
  signedRegistry?: string
  publicKeyFile: string
  promotionPublicKeyFile?: string
  tokenFile: string
  authScheme?: 'Basic' | 'Bearer'
}

export interface DomainSettings { enabled: boolean; managedConfig: boolean; features: Record<string, boolean>; config: Record<string, string | number | boolean> }
export interface BusinessYaml {
  instance: string; environment: 'test' | 'prod'; purpose?: InstancePurpose; candidateFile?: string; productionArchive?: string; releasesFile?: string; mainValidationNodeIds?: string[]; mainSideValidationNodeIds?: string[]
  server: { ssh: string }
  bootstrap?: { version: string }
  deployment: { strategy: 'latest' | 'explicit'; scope: 'server'; targets?: Record<string, string> }
  artifacts: { registry: string; token: string; marketRegistry?: string; feeds?: DeploymentPluginFeed[] }
  database: { probePort?: number; connection: string; name: string }
  access: { mode?: 'managed' | 'external'; backendUrl?: string; updaterCaFile?: string; url: string; certificate: string; privateKey: string; previousSha256?: string }
  account: { admin: { username: string; password: string } }
  storage?: Omit<ObjectStorageConfig, 'schemaVersion'>
  plugins: EnvironmentPlugins
  runtime?: BusinessRuntime
  migrations?: DeploymentMigration[]
  migrationRepository?: string
  domains: Record<string, DomainSettings>
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key) || ['__proto__', 'constructor', 'prototype'].includes(key))) throw new Error('unknown or invalid YAML configuration field')
  return value as Record<string, unknown>
}
const scalar = (value: unknown): value is string => typeof value === 'string' && !!value && !/[\r\n\0]/.test(value)
const absolutePath = (value: unknown): value is string => scalar(value) && value.startsWith('/') && !value.split('/').includes('..')
export const legacyDomainComponent = (name: string) => `${name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}-server`
export function domainComponent(id: string): string {
  const plugin = pluginCatalog.find(plugin => plugin.id === id)
  if (plugin) {
    if (!plugin.service) throw new Error(`plugin has no declared service component: ${id}`)
    return plugin.service
  }
  return id.endsWith('-server') ? id : `${id}-server`
}
export function checkedArtifactFeeds(value: unknown): DeploymentPluginFeed[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error('invalid artifacts.feeds configuration')
  const ids = new Set<string>()
  const scopes = new Set<string>()
  const handoffs = new Set<string>()
  const thirdPartyPrefixes: string[] = []
  return value.map(raw => {
    const feed = object(raw, ['id', 'repository', 'scope', 'sourceKind', 'prefix', 'ownershipHandoff', 'registry', 'signedRegistry', 'publicKeyFile', 'promotionPublicKeyFile', 'tokenFile', 'authScheme'])
    if (feed.id !== undefined) {
      if (!scalar(feed.id) || !/^[a-z][a-z0-9-]{0,63}$/.test(feed.id) || ids.has(feed.id)) throw new Error('invalid or duplicate artifacts.feeds id')
      ids.add(feed.id)
    }
    if (!scalar(feed.repository) || !/^[a-z0-9-]+\/[a-zA-Z0-9._-]+$/i.test(feed.repository)) throw new Error('invalid artifacts.feeds repository')
    if (!scalar(feed.scope) || !/^teams-private-[a-z0-9][a-z0-9-]{0,63}$/.test(feed.scope) || scopes.has(feed.scope)) throw new Error('invalid or duplicate artifacts.feeds scope')
    scopes.add(feed.scope)
    if (feed.sourceKind !== 'teams' && feed.sourceKind !== 'third-party') throw new Error('artifacts.feeds sourceKind must be teams or third-party')
    if (feed.prefix !== undefined && (!scalar(feed.prefix) || !/^[a-z][a-z0-9-]{0,62}-$/.test(feed.prefix))) throw new Error('invalid artifacts.feeds prefix')
    if (feed.sourceKind === 'third-party') {
      if (!feed.prefix) throw new Error('third-party artifacts.feeds entry requires a valid prefix')
      if (feed.ownershipHandoff !== undefined) throw new Error('third-party artifacts.feeds entry forbids ownershipHandoff')
      const prefix = feed.prefix as string
      for (const existing of thirdPartyPrefixes) {
        if (prefix.startsWith(existing) || existing.startsWith(prefix)) {
          throw new Error(`overlapping third-party artifacts.feeds prefix: ${prefix} and ${existing}`)
        }
      }
      thirdPartyPrefixes.push(prefix)
    } else if (feed.ownershipHandoff !== undefined) {
      if (!Array.isArray(feed.ownershipHandoff) || new Set(feed.ownershipHandoff).size !== feed.ownershipHandoff.length
        || feed.ownershipHandoff.some(entry => typeof entry !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(entry))) {
        throw new Error('invalid artifacts.feeds ownershipHandoff')
      }
      for (const componentId of feed.ownershipHandoff as string[]) {
        if (handoffs.has(componentId)) throw new Error(`duplicate artifacts.feeds ownershipHandoff: ${componentId}`)
        handoffs.add(componentId)
      }
    }
    if (!scalar(feed.registry)) throw new Error('invalid artifacts.feeds registry')
    try { checkedPluginMarketRegistry(feed.registry) } catch { throw new Error('invalid artifacts.feeds registry: feed registry must use HTTPS (plain HTTP is only valid on loopback)') }
    if (feed.signedRegistry !== undefined) {
      if (!scalar(feed.signedRegistry)) throw new Error('invalid artifacts.feeds signedRegistry')
      try { checkedPluginMarketRegistry(feed.signedRegistry) } catch { throw new Error('invalid artifacts.feeds signedRegistry: signedRegistry must use HTTPS (plain HTTP is only valid on loopback)') }
    }
    if (!absolutePath(feed.publicKeyFile) || !absolutePath(feed.tokenFile)) throw new Error('artifacts.feeds requires absolute publicKeyFile and tokenFile')
    if (feed.promotionPublicKeyFile !== undefined && !absolutePath(feed.promotionPublicKeyFile)) throw new Error('invalid artifacts.feeds promotionPublicKeyFile')
    if (feed.authScheme !== undefined && feed.authScheme !== 'Basic' && feed.authScheme !== 'Bearer') throw new Error('invalid artifacts.feeds authScheme')
    return feed as unknown as DeploymentPluginFeed
  })
}
export function assertBusinessStorageCapabilities(
  storage: Omit<ObjectStorageConfig, 'schemaVersion'>,
  enabledServiceComponents: readonly string[],
  catalog: typeof pluginCatalog = pluginCatalog,
): void {
  const enabled = new Set(enabledServiceComponents)
  const targets = new Set<string>([...enabled, ...Object.keys(storage.bindings)])
  for (const componentId of targets) {
    const plugin = catalog.find(item => item.service === componentId)
    if (!plugin) continue
    const requiredPermissions = plugin.requiredStoragePermissions ?? []
    const requiredCapabilities = plugin.requiredStorageCapabilities ?? []
    if (!requiredPermissions.length && !requiredCapabilities.length) continue
    const binding = Object.hasOwn(storage.bindings, componentId) ? storage.bindings[componentId] : undefined
    if (!binding) {
      if (enabled.has(componentId)) {
        const detail = requiredCapabilities.length
          ? `object storage capabilities [${requiredCapabilities.join(', ')}]`
          : `object storage permissions [${requiredPermissions.join(', ')}]`
        throw new Error(
          `enabled plugin ${plugin.id} (${componentId}) requires ${detail}, `
          + `but storage.bindings.${componentId} is missing`,
        )
      }
      continue
    }
    const missingPermissions = requiredPermissions.filter(permission => !binding.permissions.includes(permission))
    if (missingPermissions.length) {
      throw new Error(
        `plugin ${plugin.id} (${componentId}) requires object storage permissions [${missingPermissions.join(', ')}], `
        + `but storage.bindings.${componentId}.permissions only grants [${binding.permissions.join(', ')}]`,
      )
    }
    if (!requiredCapabilities.length) continue
    const store = storage.stores[binding.store]
    const capabilities = configuredStoreCapabilities(store)
    const missing = requiredCapabilities.filter(capability => !capabilities[capability])
    if (!missing.length) continue
    const remediation = store.provider === 'huawei-obs'
      ? !store.conditionalAccess
        ? missing.includes('createOnlyUpload')
          ? `configure storage.stores.${binding.store}.conditionalAccess with probePrefix (downloadProbe alone cannot prove createOnlyUpload)`
          : `configure storage.stores.${binding.store}.conditionalAccess with probePrefix or downloadProbe`
        : `storage.stores.${binding.store}.conditionalAccess.downloadProbe only verifies matchChangeTagDownload; replace downloadProbe with probePrefix to support createOnlyUpload`
      : `bind ${componentId} to a store that supports ${missing.join(', ')}`
    throw new Error(
      `plugin ${plugin.id} (${componentId}) requires object storage capabilities [${missing.join(', ')}], `
      + `but bound store "${binding.store}" cannot satisfy them: ${remediation}`,
    )
  }
}
export function expandBusinessYaml(source: string, environment: NodeJS.ProcessEnv): unknown {
  let parsed: unknown
  try { parsed = load(source, { schema: JSON_SCHEMA }) } catch { throw new Error('invalid YAML syntax or duplicate configuration keys') }
  const expand = (value: unknown): unknown => {
    if (typeof value === 'string') return value.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_match, name: string) => {
      const found = environment[name]; if (!scalar(found)) throw new Error(`missing or invalid environment variable: ${name}`); return found
    })
    if (Array.isArray(value)) return value.map(expand)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, expand(child)]))
    return value
  }
  return expand(parsed)
}

export function parseConfigurationForMigration(source: string, environment: NodeJS.ProcessEnv, legacy: boolean): BusinessYaml {
  const s = object(expandBusinessYaml(source, environment), ['plugins', 'instance', 'environment', 'server', 'bootstrap', 'deployment', 'artifacts', 'chrysArchive', 'database', 'access', 'account', 'domains', 'storage', 'purpose', 'candidateFile', 'productionArchive', 'releasesFile', 'mainValidationNodeIds', 'mainSideValidationNodeIds', 'runtime', 'migrations', 'migrationRepository'])
  if (s.runtime !== undefined) s.runtime = checkedBusinessRuntime(s.runtime)
  if (s.migrations !== undefined) s.migrations = checkedDeploymentMigrations(s.migrations)
  if (s.migrationRepository !== undefined && (!scalar(s.migrationRepository) || !s.migrationRepository.startsWith('/')
    || s.migrationRepository.split('/').includes('..') || !Array.isArray(s.migrations) || !s.migrations.length)) throw new Error('explicit migration repository requires an absolute path and migrations')
  if (s.storage !== undefined) {
    const storage = object(s.storage, ['stores', 'bindings'])
    const { schemaVersion: _version, ...checked } = checkedObjectStorageConfig({ ...storage, schemaVersion: 1 })
    s.storage = checked
  }
  if (!scalar(s.instance) || !/^[a-z][a-z0-9-]{0,62}$/.test(s.instance) || !['test', 'prod'].includes(String(s.environment))) throw new Error('invalid YAML instance or environment')
  checkedDeploymentPolicy(s.environment as 'test' | 'prod', s.purpose === undefined ? undefined : { purpose: s.purpose as InstancePurpose, candidateFile: s.candidateFile as string | undefined, productionArchive: s.productionArchive as string | undefined, ...(s.mainValidationNodeIds === undefined ? {} : { mainValidationNodeIds: s.mainValidationNodeIds as string[] }), ...(s.mainSideValidationNodeIds === undefined ? {} : { mainSideValidationNodeIds: s.mainSideValidationNodeIds as string[] }) })
  if (s.mainSideValidationNodeIds !== undefined && s.purpose !== 'main') throw new Error('side validation exclusions require MAIN purpose')
  if (s.candidateFile !== undefined && !['main', 'prod'].includes(String(s.purpose))) throw new Error('candidate file requires main purpose')
  if (s.purpose === 'main' && s.instance !== 'main') throw new Error('main instance must be named main')
  if (s.releasesFile !== undefined && (!scalar(s.releasesFile) || !s.releasesFile.startsWith('/') || s.releasesFile.split('/').includes('..') || s.candidateFile !== undefined || s.environment === 'prod' && !s.productionArchive)) throw new Error('invalid archived releases file')
  const server = object(s.server, ['ssh']), bootstrap = s.bootstrap === undefined ? undefined : object(s.bootstrap, ['version'])
  if (!scalar(server.ssh) || !/^[A-Za-z0-9][A-Za-z0-9._@-]+$/.test(server.ssh) || bootstrap !== undefined && (!scalar(bootstrap.version) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(bootstrap.version))) throw new Error('invalid SSH target or exact bootstrap version')
  const deployment = object(s.deployment, ['strategy', 'scope', 'targets'])
  if (!['latest', 'explicit'].includes(String(deployment.strategy)) || deployment.scope !== 'server') throw new Error('invalid deployment strategy or scope')
  const artifacts = object(s.artifacts, ['registry', 'token', 'marketRegistry', 'feeds']), database = object(s.database, ['connection', 'name', 'probePort'])
  if (database.probePort !== undefined && (!Number.isInteger(database.probePort) || Number(database.probePort) < 1 || Number(database.probePort) > 65535)) throw new Error('invalid PostgreSQL loopback probe port')
  if (!scalar(artifacts.registry) || !scalar(artifacts.token) || !scalar(database.connection) || !scalar(database.name) || !/^[a-z][a-z0-9_]{0,62}$/.test(database.name)) throw new Error('invalid artifacts or database configuration')
  if (artifacts.marketRegistry !== undefined) {
    if (!scalar(artifacts.marketRegistry)) throw new Error('invalid artifacts market registry')
    try { checkedPluginMarketRegistry(artifacts.marketRegistry) } catch { throw new Error('invalid artifacts market registry: client-facing market sources must use HTTPS (plain HTTP is only valid on loopback)') }
  } else {
    try { checkedPluginMarketRegistry(artifacts.registry) } catch { throw new Error('invalid artifacts registry: it must use HTTPS (plain HTTP is only valid on loopback) when it also serves the plugin market; configure artifacts.marketRegistry instead') }
  }
  if (artifacts.feeds !== undefined) artifacts.feeds = checkedArtifactFeeds(artifacts.feeds)
  if (s.chrysArchive !== undefined) {
    if (!legacy) throw new Error('legacy chrysArchive requires explicit conversion to plugins.secrets via deploy.ts convert-legacy')
    const chrysArchive = object(s.chrysArchive, ['signingKey', 'serviceToken'])
    if (!scalar(chrysArchive.signingKey) || !/^[A-Za-z0-9_-]{43,}$/.test(chrysArchive.signingKey)
      || !scalar(chrysArchive.serviceToken) || !/^\S{16,}$/.test(chrysArchive.serviceToken)) throw new Error('iCode archive credentials require the archive host signing key and service token')
  }
  const access = object(s.access, ['url', 'certificate', 'privateKey', 'previousSha256', 'mode', 'backendUrl', 'updaterCaFile'])
  if (access.mode !== undefined && access.mode !== 'managed' && access.mode !== 'external') throw new Error('unsupported ingress mode')
  if (access.backendUrl !== undefined) {
    if (access.mode !== 'external' || !scalar(access.backendUrl)) throw new Error('backend URL requires external ingress')
    const backend = new URL(access.backendUrl)
    if (backend.protocol !== 'https:' || backend.origin !== access.backendUrl) throw new Error('external backend must be a canonical HTTPS origin')
  }
  if (access.updaterCaFile !== undefined && (!scalar(access.updaterCaFile) || !access.updaterCaFile.startsWith('/') || access.updaterCaFile.split('/').includes('..'))) throw new Error('invalid updater CA path')
  if (!scalar(access.url) || !scalar(access.certificate) || !scalar(access.privateKey)) throw new Error('invalid HTTPS access configuration')
  const url = new URL(access.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('HTTPS access must be an origin')
  const account = object(s.account, ['admin']), admin = object(account.admin, ['username', 'password'])
  if (!scalar(admin.username) || !scalar(admin.password)) throw new Error('administrator authentication is required')
  if (!legacy) {
    if (s.domains !== undefined) throw new Error('legacy domains require explicit conversion to plugins via deploy.ts convert-legacy')
    const resolved = resolveEnvironmentPlugins(s.plugins)
    s.plugins = resolved.policy
    const serviceEntries: Array<[string, Record<string, unknown>]> = []
    const disabledSet = new Set(resolved.policy.disabled)
    const pluginIds = [...new Set([...Object.keys(resolved.policy.config), ...resolved.policy.disabled])]
    for (const id of pluginIds) {
      const known = pluginCatalog.find(plugin => plugin.id === id)
      if (known && !known.service) continue
      serviceEntries.push([id, {
        enabled: !disabledSet.has(id),
        ...(Object.hasOwn(resolved.policy.config, id) ? { config: resolved.policy.config[id] } : {}),
      }])
    }
    s.domains = Object.fromEntries(serviceEntries)
  } else if (s.domains !== undefined && s.plugins !== undefined) {
    throw new Error('legacy conversion cannot combine domains and plugins')
  } else if (s.plugins !== undefined) {
    const resolved = resolveEnvironmentPlugins(s.plugins)
    s.plugins = resolved.policy
    const disabledSet = new Set(resolved.policy.disabled)
    s.domains = Object.fromEntries(
      [...new Set([...Object.keys(resolved.policy.config), ...resolved.policy.disabled])]
        .filter(id => { const known = pluginCatalog.find(plugin => plugin.id === id); return !known || Boolean(known.service) })
        .map(id => [id, {
          enabled: !disabledSet.has(id),
          ...(Object.hasOwn(resolved.policy.config, id) ? { config: resolved.policy.config[id] } : {}),
        }]),
    )
  }
  const hasLegacyDomains = legacy && s.plugins === undefined
  if (!s.domains || typeof s.domains !== 'object' || Array.isArray(s.domains)) throw new Error('explicit domains are required')
  const domains: Record<string, DomainSettings> = {}
  for (const [name, raw] of Object.entries(s.domains)) {
    if (!(hasLegacyDomains ? /^[a-z][a-zA-Z0-9]{0,62}$/ : /^[a-z][a-z0-9-]{0,127}$/).test(name)) throw new Error('invalid domain name')
    const item = object(raw, ['enabled', 'features', 'config'])
    if (typeof item.enabled !== 'boolean') throw new Error(`domain ${name} requires enabled`)
    const features = item.features === undefined ? {} : item.features
    const flatten = (value: unknown, prefix = ''): Record<string, string | number | boolean> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid domain ${name} configuration`)
      const output: Record<string, string | number | boolean> = {}
      for (const [key, child] of Object.entries(value)) {
        if (!(hasLegacyDomains ? /^[a-zA-Z][a-zA-Z0-9_-]*$/ : /^[a-zA-Z][a-zA-Z0-9_.-]*$/).test(key) || ['constructor', 'prototype', '__proto__'].includes(key)) throw new Error(`invalid domain ${name} configuration key`)
        const path = prefix ? `${prefix}.${key}` : key
        if (child && typeof child === 'object') Object.assign(output, flatten(child, path))
        else if (['string', 'number', 'boolean'].includes(typeof child)) output[path] = child as string | number | boolean
        else throw new Error(`invalid domain ${name} configuration value`)
      }
      return output
    }
    const config = item.config === undefined ? {} : flatten(item.config)
    if (hasLegacyDomains && Object.keys(config).some(key => key.startsWith('features.'))) throw new Error('feature switches belong under features')
    checkedRuntimeConfig(config)
    for (const value of [features, config]) if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid domain ${name} settings`)
    if (Object.entries(features as Record<string, unknown>).some(([key, value]) => !/^[a-zA-Z][a-zA-Z0-9]*$/.test(key) || typeof value !== 'boolean')) throw new Error(`invalid domain ${name} feature switch`)
    if (Object.entries(config as Record<string, unknown>).some(([key, value]) => !/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(key) || !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value))) throw new Error(`domain ${name} configuration must use the plugin's scalar runtime fields`)
    if (!item.enabled && (Object.hasOwn(item, 'features') || Object.hasOwn(item, 'config'))) throw new Error(`disabled domain ${name} cannot declare active settings`)
    domains[name] = { enabled: item.enabled, managedConfig: Object.hasOwn(item, 'features') || Object.hasOwn(item, 'config'), features: features as DomainSettings['features'], config: config as DomainSettings['config'] }
  }
  if (deployment.strategy === 'latest' && deployment.targets !== undefined) throw new Error('latest strategy cannot contain explicit targets')
  if (deployment.strategy === 'explicit') {
    const enabled = Object.entries(domains).filter(([, d]) => d.enabled).map(([name]) => hasLegacyDomains ? legacyDomainComponent(name) : domainComponent(name))
    const rawTargets = deployment.targets
    if (!rawTargets || typeof rawTargets !== 'object' || Array.isArray(rawTargets)) throw new Error('unknown or invalid YAML configuration field')
    const disabledServices = new Set(hasLegacyDomains
      ? Object.entries(domains).filter(([, d]) => !d.enabled).map(([name]) => legacyDomainComponent(name))
      : resolveEnvironmentPlugins(s.plugins as EnvironmentPlugins).disabledComponents)
    const allowedInfra = new Set(['control-host', 'business-host', 'control-cli', 'server-runtime', 'server-deployment', 'server-install'])
    for (const key of Object.keys(rawTargets)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key) || !/^[a-z][a-z0-9-]{0,127}$/.test(key)) throw new Error('unknown or invalid YAML configuration field')
      if (hasLegacyDomains && !enabled.includes(key) && !allowedInfra.has(key)) throw new Error('unknown or invalid YAML configuration field')
      if (!hasLegacyDomains && disabledServices.has(key)) throw new Error('explicit versions cannot target disabled plugins')
    }
    const targets = rawTargets as Record<string, unknown>
    if (enabled.some(id => !Object.hasOwn(targets, id)) || Object.values(targets).some(value => !scalar(value) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(value))) throw new Error('explicit versions must match every enabled domain')
  }
  if (!legacy && s.storage !== undefined) {
    const disabledSet = new Set((s.plugins as EnvironmentPlugins).disabled)
    const enabledServices = [...new Set([
      ...pluginCatalog
        .filter(plugin => plugin.service && !disabledSet.has(plugin.id) && !disabledSet.has(plugin.service))
        .map(plugin => plugin.service!),
      ...Object.entries(domains).filter(([, d]) => d.enabled).map(([name]) => domainComponent(name)),
    ])]
    assertBusinessStorageCapabilities(s.storage as Omit<ObjectStorageConfig, 'schemaVersion'>, enabledServices)
  }
  return { ...s, artifacts, domains } as unknown as BusinessYaml
}

export function parseBusinessYaml(source: string, environment: NodeJS.ProcessEnv = process.env): BusinessYaml {
  return parseConfigurationForMigration(source, environment, false)
}
