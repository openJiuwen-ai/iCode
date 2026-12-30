// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertProductReleases, type ProductReleases } from '../../../../../engineering/release/contracts/product-release.js'
import { checkedServerReleases } from '../../../../../engineering/release/src/server-release-selection.js'
import { checkedPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'
import type { PluginRetirement } from '../../../../../engineering/release/contracts/plugin-retirement.js'
import { checkedDeploymentPolicy, serverInstallationProfile, type InstancePurpose } from '../../contracts/deployment-policy.js'
import { isAbsolute } from 'node:path'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { createHash } from 'node:crypto'
import { checkedObjectStorageConfig } from '../../../../../framework/shared/plugin-validation/object-storage-config.js'
import { parseObsKeyPair } from '../../../../../framework/shared/plugin-validation/object-storage-key-file.js'
import { businessEnvironmentKeys, checkedBusinessRuntime } from './runtime-inputs.js'
import { checkedDeploymentMigrations, type PreparedDeploymentMigration } from '../../../../../engineering/release/contracts/deployment-migration.js'
export { stackValues } from './env-file.js'

export interface BusinessDeploymentSpec {
  schema: 1
  instance: string
  environment: 'prod' | 'test'
  purpose?: InstancePurpose
  productionArchive?: string
  candidate?: { source: string; id: string }
  target: string
  release: string
  stackEnvFile: string
  registryConfigFile: string
  database: { probePort?: number; connectionFile: string; name: string }
  secrets: Array<{ source: string; target: string }>
  objectStorage?: { source: string; target: string; sha256: string; keysDirectory?: string }
  ingress: { external?: boolean; backendUrl?: string; updaterCaFile?: string; site: string; hostname: string; port: number; certificate: string; certificateKey: string; previousSha256?: string }
  controlCli: { prefix: string; version: string }
  deployment?: { strategy: 'latest' | 'explicit'; planId?: string; disablePlanId?: string; defaultPlugins?: string[]; disabledPlugins?: string[]; components: string[]; disabled: string[]; settings: Record<string, Record<string, string | number | boolean>> }
  releases?: ReleaseManifest[]
  requestScope?: string
  testRetirements?: PluginRetirement[]
  products?: ProductReleases
  plugins: Array<{ componentId: string; version: string }>
  runtime?: { environment: string[]; seeds: Array<{ componentId: string; path: string; source: string; sha256: string }> }
  migrations?: PreparedDeploymentMigration[]
}

const id = /^[a-z][a-z0-9-]{0,62}$/
const version = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/
const path = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value) && /^\/[A-Za-z0-9._/-]+$/.test(value) && !value.split('/').includes('..')
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error('invalid business deployment specification fields')
  return value as Record<string, unknown>
}

export function checkedBusinessSpec(value: unknown): BusinessDeploymentSpec {
  const s = object(value, ['schema', 'instance', 'environment', 'target', 'release', 'stackEnvFile', 'registryConfigFile', 'database', 'secrets', 'ingress', 'controlCli', 'plugins', 'deployment', 'objectStorage', 'purpose', 'productionArchive', 'candidate', 'releases', 'products', 'runtime', 'migrations', 'testRetirements', 'requestScope'])
  if (s.schema !== 1 || typeof s.instance !== 'string' || !id.test(s.instance) || !['prod', 'test'].includes(String(s.environment))
    || typeof s.target !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._@-]+$/.test(s.target) || typeof s.release !== 'string' || !version.test(s.release)
    || !path(s.stackEnvFile) || !path(s.registryConfigFile)) throw new Error('invalid business deployment identity or files')
  const allowFeeds = s.environment === 'test' && s.purpose === 'dev'
    || s.environment === 'prod' && s.purpose === 'prod' && typeof s.productionArchive === 'string'
  if (s.releases !== undefined) {
    const releases = checkedServerReleases(s.releases, allowFeeds)
    if (s.candidate !== undefined || releases.filter(item => ['server-install', 'server-deployment'].includes(item.componentId)).length !== 1) throw new Error('one archive deployment mode required without a complete candidate')
  }
  if (s.products !== undefined) {
    if (!s.releases) throw new Error('application versions require frozen releases')
    assertProductReleases(s.products, s.releases as ReleaseManifest[], { allowExternalFeeds: allowFeeds })
  }
  if (s.testRetirements !== undefined) {
    if (!s.releases || s.purpose !== 'dev' || s.environment !== 'test' || s.productionArchive) throw new Error('service retirements require frozen TEST releases')
    const retirements = checkedPluginRetirements(s.testRetirements, new Set((s.releases as ReleaseManifest[]).map(item => item.componentId)))
    if (retirements.some(item => item.host !== 'service')) throw new Error('invalid TEST service retirement host')
  }
  if (s.candidate !== undefined) {
    const candidate = object(s.candidate, ['source', 'id'])
    if (!path(candidate.source) || typeof candidate.id !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.id)) throw new Error('invalid main candidate file')
  }
  checkedDeploymentPolicy(s.environment as 'test' | 'prod', s.purpose === undefined ? undefined : { purpose: s.purpose as InstancePurpose, productionArchive: s.productionArchive as string | undefined, candidateFile: s.candidate ? (s.candidate as { source: string }).source : undefined })
  if (s.candidate !== undefined && !['main', 'prod'].includes(String(s.purpose))) throw new Error('candidate requires main purpose')
  if (s.purpose === 'main' && s.instance !== 'main') throw new Error('main instance must be named main')
  const profile = serverInstallationProfile(s.environment as 'test' | 'prod', s.purpose as InstancePurpose | undefined)
  const db = object(s.database, ['connectionFile', 'name', 'probePort'])
  if (db.probePort !== undefined && (!Number.isInteger(db.probePort) || Number(db.probePort) < 1 || Number(db.probePort) > 65535)) throw new Error('invalid database probe port')
  if (s.runtime !== undefined) {
    const runtime = object(s.runtime, ['environment', 'seeds'])
    if (!Array.isArray(runtime.environment) || new Set(runtime.environment).size !== runtime.environment.length
      || runtime.environment.some(key => !(businessEnvironmentKeys as readonly unknown[]).includes(key)) || !Array.isArray(runtime.seeds)) throw new Error('invalid prepared runtime inputs')
    checkedBusinessRuntime({ seedFiles: runtime.seeds.map(seed => {
      object(seed, ['componentId', 'path', 'source', 'sha256'])
      if (!/^[a-f0-9]{64}$/.test(seed.sha256)) throw new Error('invalid runtime seed digest')
      return { componentId: seed.componentId, path: seed.path, source: seed.source }
    }) })
  }
  if (s.migrations !== undefined) {
    if (!Array.isArray(s.migrations)) throw new Error('invalid prepared migrations')
    checkedDeploymentMigrations(s.migrations.map(migration => {
      object(migration, ['componentId', 'entrypoint', 'connectionEnvironment', 'source', 'sha256', 'version', 'artifactSha256', 'sourceCommit'])
      if (!path(migration.source) || !version.test(migration.version) || !/^[a-f0-9]{64}$/.test(migration.sha256)
        || !/^[a-f0-9]{64}$/.test(migration.artifactSha256) || !/^[a-f0-9]{40}$/.test(migration.sourceCommit)) throw new Error('invalid prepared migration identity')
      return { componentId: migration.componentId, entrypoint: migration.entrypoint, connectionEnvironment: migration.connectionEnvironment }
    }))
  }
  if (s.objectStorage !== undefined) {
    const storage = object(s.objectStorage, ['source', 'target', 'sha256', 'keysDirectory'])
    if (!path(storage.source) || typeof storage.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(storage.sha256)
      || storage.target !== `/opt/icode-teams/${profile}-config/object-storage-${storage.sha256}.json`) throw new Error('invalid generated object storage file')
    if (storage.keysDirectory !== undefined && (typeof storage.keysDirectory !== 'string' || !new RegExp(`^/opt/icode-teams/${profile}-storage-keys/[a-f0-9]{64}$`).test(storage.keysDirectory))) throw new Error('invalid object storage key directory')
  }
  if (!path(db.connectionFile) || typeof db.name !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(db.name)) throw new Error('invalid business database specification')
  if (!Array.isArray(s.secrets) || !s.secrets.length) throw new Error('business credential files are required')
  const targets = new Set<string>()
  for (const raw of s.secrets) {
    const secret = object(raw, ['source', 'target'])
    if (!path(secret.source) || !path(secret.target) || !(new RegExp(`^/opt/icode-teams/${profile}-secrets/[A-Za-z0-9._-]+$`).test(secret.target)
        || new RegExp(`^/opt/icode-teams/${profile}-storage-keys/[a-f0-9]{64}/[a-z0-9][a-z0-9-]{0,127}\\.json$`).test(secret.target)
        || new RegExp(`^/opt/icode-teams/${profile}-feed-keys/[a-f0-9]{64}/[0-9]+-(?:public-key\\.pem|promotion-public-key\\.pem|token)$`).test(secret.target))
      || targets.has(secret.target)) throw new Error('invalid or duplicate business credential destination')
    targets.add(secret.target)
  }
  const ingress = object(s.ingress, ['external', 'backendUrl', 'updaterCaFile', 'site', 'hostname', 'port', 'certificate', 'certificateKey', 'previousSha256'])
  if (s.requestScope !== undefined && (!s.releases || ingress.external !== true && !(s.environment === 'test' && s.purpose === 'dev') || typeof s.requestScope !== 'string' || !/^[a-f0-9]{64}$/.test(s.requestScope))) throw new Error('invalid deployment request scope')
  if (ingress.external !== undefined && typeof ingress.external !== 'boolean'
    || ingress.backendUrl !== undefined && (!ingress.external || typeof ingress.backendUrl !== 'string' || !ingress.backendUrl.startsWith('https://') || new URL(ingress.backendUrl).origin !== ingress.backendUrl)
    || ingress.updaterCaFile !== undefined && !path(ingress.updaterCaFile)) throw new Error('invalid ingress transport')
  if (typeof ingress.site !== 'string' || !id.test(ingress.site) || typeof ingress.hostname !== 'string'
    || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(ingress.hostname) || ingress.hostname.includes('..')
    || !Number.isInteger(ingress.port) || Number(ingress.port) < 1 || Number(ingress.port) > 65535 || !path(ingress.certificate) || !path(ingress.certificateKey)
    || ingress.previousSha256 !== undefined && (typeof ingress.previousSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ingress.previousSha256))) throw new Error('invalid business ingress specification')
  const cli = object(s.controlCli, ['prefix', 'version'])
  if (!path(cli.prefix) || typeof cli.version !== 'string' || !version.test(cli.version)) throw new Error('an exact published Control CLI is required')
  if (!Array.isArray(s.plugins)) throw new Error('explicit plugin selection is required')
  const plugins = new Set<string>()
  for (const raw of s.plugins) {
    const plugin = object(raw, ['componentId', 'version'])
    if (typeof plugin.componentId !== 'string' || !id.test(plugin.componentId) || !plugin.componentId.endsWith('-server')
      || typeof plugin.version !== 'string' || !version.test(plugin.version) || plugins.has(plugin.componentId)) throw new Error('invalid business plugin selection')
    plugins.add(plugin.componentId)
  }
  if (s.deployment !== undefined) {
    const d = object(s.deployment, ['strategy', 'planId', 'disablePlanId', 'defaultPlugins', 'disabledPlugins', 'components', 'disabled', 'settings'])
    if (!['latest', 'explicit'].includes(String(d.strategy)) || !Array.isArray(d.components) || !Array.isArray(d.disabled) || [...d.components, ...d.disabled].some(value => typeof value !== 'string' || !id.test(value)) || new Set([...d.components, ...d.disabled]).size !== d.components.length + d.disabled.length || !d.settings || typeof d.settings !== 'object') throw new Error('invalid managed deployment selection')
    if (d.defaultPlugins !== undefined && (!Array.isArray(d.defaultPlugins) || new Set(d.defaultPlugins).size !== d.defaultPlugins.length || d.defaultPlugins.some(value => typeof value !== 'string' || !id.test(value)))) throw new Error('invalid default plugin IDs')
    if (d.disabledPlugins !== undefined && (!Array.isArray(d.disabledPlugins) || new Set(d.disabledPlugins).size !== d.disabledPlugins.length || d.disabledPlugins.some(value => typeof value !== 'string' || !id.test(value)))) throw new Error('invalid disabled plugin IDs')
    if (d.disablePlanId !== undefined && (typeof d.disablePlanId !== 'string' || !/^[a-f0-9]{64}$/.test(d.disablePlanId))) throw new Error('invalid disable preview identity')
    if (d.planId !== undefined && (typeof d.planId !== 'string' || !/^[a-f0-9]{64}$/.test(d.planId))) throw new Error('invalid frozen deployment identity')
    if (Array.isArray(d.settings) || Object.entries(d.settings as Record<string, unknown>).some(([key, values]) => !id.test(key) || !values || typeof values !== 'object' || Array.isArray(values) || Object.entries(values).some(([name, value]) => !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(name) || !['string', 'number', 'boolean'].includes(typeof value)))) throw new Error('invalid domain runtime configuration')
  }
  const selectedServices = new Set([...(s.plugins as BusinessDeploymentSpec['plugins']).map(item => item.componentId), ...((s.deployment as BusinessDeploymentSpec['deployment'])?.components ?? [])])
  for (const seed of (s.runtime as BusinessDeploymentSpec['runtime'])?.seeds ?? []) if (!selectedServices.has(seed.componentId)) throw new Error('runtime seed requires an explicitly enabled service')
  for (const migration of (s.migrations as BusinessDeploymentSpec['migrations']) ?? []) if (!selectedServices.has(migration.componentId)) throw new Error('migration requires an explicitly enabled service')
  return value as BusinessDeploymentSpec
}

export function checkBusinessStorageContent(file: NonNullable<BusinessDeploymentSpec['objectStorage']>, content: string) {
  if (createHash('sha256').update(content).digest('hex') !== file.sha256) throw new Error('generated object storage content digest differs')
  const config = checkedObjectStorageConfig(JSON.parse(content))
  if (JSON.stringify(config) !== content) throw new Error('generated object storage content is not canonical')
  return config
}

export function checkBusinessStorageSecrets(spec: Pick<BusinessDeploymentSpec, 'environment' | 'purpose' | 'objectStorage' | 'secrets'>, content: string | undefined, secrets: Array<{ target: string; content: string }>) {
  if (!spec.objectStorage) return
  if (content === undefined) throw new Error('object storage content is missing')
  const config = checkBusinessStorageContent(spec.objectStorage, content)
  const pairs: Record<string, unknown> = {}
  for (const [name, store] of Object.entries(config.stores)) {
    if (store.provider !== 'huawei-obs' || store.credentials.type !== 'ak-sk-file') continue
    const file = store.credentials.file, supplied = secrets.find(secret => secret.target === file)
    if (!spec.objectStorage.keysDirectory || !supplied || !spec.secrets.some(secret => secret.target === file)
      || file !== `${spec.objectStorage.keysDirectory}/${name}.json`) throw new Error('object storage credential file is undeclared')
    pairs[name] = parseObsKeyPair(supplied.content)
  }
  if (spec.objectStorage.keysDirectory !== undefined && spec.objectStorage.keysDirectory !== `/opt/icode-teams/${serverInstallationProfile(spec.environment, spec.purpose)}-storage-keys/${createHash('sha256').update(JSON.stringify(pairs)).digest('hex')}`) throw new Error('object storage credential content digest differs')
}

export function checkBusinessPluginPlatforms(spec: BusinessDeploymentSpec, releases: Record<string, Record<string, ReleaseManifest>>, platform: string) {
  for (const target of spec.plugins) {
    const release = releases[target.componentId]?.[target.version]
    if (!release || !['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(release.hostApi) || release.type !== 'feature') throw new Error(`selected business plugin release is unavailable: ${target.componentId}`)
    if (release.runtimePlatform && release.runtimePlatform !== platform) throw new Error(`selected business plugin does not support ${platform}: ${target.componentId}`)
    for (const tool of release.tools ?? []) if (!tool.platforms[platform]) throw new Error(`selected business plugin ${target.componentId} requires ${tool.name}@${tool.version}, but its publication has no ${platform} payload`)
  }
}

function checkedArtifactArchiveRoot(raw: string): { parent: string; dirName: string } {
  const normalized = raw.replace(/\/+$/, '')
  if (!/^\/[A-Za-z0-9._/-]+$/.test(normalized) || normalized.includes('..') || normalized.includes('//')) {
    throw new Error('invalid artifact archive root path')
  }
  const slash = normalized.lastIndexOf('/')
  const dirName = normalized.slice(slash + 1)
  const parent = slash === 0 ? '/' : normalized.slice(0, slash)
  if (!dirName || dirName === '.' || dirName === '..') {
    throw new Error('invalid artifact archive root path')
  }
  return { parent, dirName }
}

export function renderBusinessIngress(spec: BusinessDeploymentSpec, values: Record<string, string>, signingKey: string): string {
  if (!/^[A-Za-z0-9_-]{43,}$/.test(signingKey)) throw new Error('invalid artifact signing key')
  for (const port of [values.ICODE_CONTROL_BIND_PORT, values.ICODE_BUSINESS_BIND_PORT]) {
    if (!/^\d+$/.test(port ?? '') || Number(port) < 1 || Number(port) > 65535) throw new Error('invalid business backend port')
  }
  if (values.ICODE_CONTROL_BIND_PORT === values.ICODE_BUSINESS_BIND_PORT) throw new Error('business backend ports must be distinct')
  const staticArchive = values.ICODE_ARTIFACT_ARCHIVE_ROOT_HOST !== undefined
    ? checkedArtifactArchiveRoot(values.ICODE_ARTIFACT_ARCHIVE_ROOT_HOST)
    : undefined
  const artifactLocations = staticArchive
    ? `    location ~ "^/artifacts/sha256/([a-f0-9]{64})$" {
        secure_link $arg_md5,$arg_expires;
        secure_link_md5 "$secure_link_expires\${uri}${signingKey}";
        if ($secure_link = "") { return 403; }
        if ($secure_link = "0") { return 410; }
        root ${staticArchive.parent};
        default_type application/octet-stream;
        add_header Cache-Control "private, no-store" always;
        add_header X-Content-Type-Options nosniff always;
        try_files /${staticArchive.dirName}/$1 @control_artifact_export;
    }
    location @control_artifact_export {
        proxy_pass http://127.0.0.1:${values.ICODE_CONTROL_BIND_PORT};
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
    }`
    : `    location ~ "^/artifacts/sha256/([a-f0-9]{64})$" {
        secure_link $arg_md5,$arg_expires;
        secure_link_md5 "$secure_link_expires\${uri}${signingKey}";
        if ($secure_link = "") { return 403; }
        if ($secure_link = "0") { return 410; }
        proxy_pass http://127.0.0.1:${values.ICODE_CONTROL_BIND_PORT};
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
    }`
  return `# Managed Teams business instance: ${spec.instance}
server {
    listen ${spec.ingress.port} ssl;
    server_name ${spec.ingress.hostname};
    ssl_certificate ${spec.ingress.certificate};
    ssl_certificate_key ${spec.ingress.certificateKey};
${artifactLocations}
    location = /metrics { return 404; }
    location ^~ /metrics/ { return 404; }
    location /business/ {
        proxy_pass http://127.0.0.1:${values.ICODE_BUSINESS_BIND_PORT};
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    location / {
        proxy_pass http://127.0.0.1:${values.ICODE_CONTROL_BIND_PORT};
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
    }
}
`
}
