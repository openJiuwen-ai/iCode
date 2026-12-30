// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { resolveRuntimeEnvironmentPlugins } from '../../operations/applications/deployment/src/environment-plugins.js'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { loadControlAssets } from './ui-assets.js'
import { ports } from '../../framework/shared/ports/ports.js'
import { installShutdownHandlers } from '../../framework/shared/shutdown/shutdown-signals.js'
import { createTeamsServer } from './server.js'
import { readPluginFeedConfig } from '../../engineering/release/src/plugin-feed.js'
import { checkedPluginMarketRegistry } from '../../engineering/release/src/npm-artifacts.js'
import { objectStorageConfigFromEnvironment, objectStorageTransferOriginFromEnvironment } from '../../framework/shared/object-storage/config.js'
import { checkedDeploymentEnvironment, checkedDeploymentPolicy, type InstancePurpose } from '../../operations/applications/deployment/contracts/deployment-policy.js'

const deploymentEnvironment = checkedDeploymentEnvironment(process.env.ICODE_DEPLOYMENT_ENVIRONMENT ?? 'test')
if (process.env.ICODE_MAIN_CANDIDATE_FILE && !process.env.ICODE_INSTANCE_PURPOSE) throw new Error('main candidate requires ICODE_INSTANCE_PURPOSE')
const deploymentPolicy = checkedDeploymentPolicy(deploymentEnvironment, process.env.ICODE_INSTANCE_PURPOSE || process.env.ICODE_MAIN_CANDIDATE_FILE || process.env.ICODE_PRODUCTION_ARCHIVE ? { purpose: (process.env.ICODE_INSTANCE_PURPOSE ?? (deploymentEnvironment === 'prod' ? 'prod' : 'dev')) as InstancePurpose, candidateFile: process.env.ICODE_MAIN_CANDIDATE_FILE || undefined, productionArchive: process.env.ICODE_PRODUCTION_ARCHIVE || undefined, ...(process.env.ICODE_MAIN_VALIDATION_NODE_IDS ? { mainValidationNodeIds: process.env.ICODE_MAIN_VALIDATION_NODE_IDS.split(',') } : {}), ...(process.env.ICODE_MAIN_SIDE_VALIDATION_NODE_IDS ? { mainSideValidationNodeIds: process.env.ICODE_MAIN_SIDE_VALIDATION_NODE_IDS.split(',') } : {}) } : undefined)
if (process.env.ICODE_MAIN_SIDE_VALIDATION_NODE_IDS && process.env.ICODE_INSTANCE_PURPOSE !== 'main') throw new Error('side validation exclusions require MAIN purpose')
const args = process.argv.slice(2)
const localReleases = args.length === 2 && args[0] === '--local-releases' && args[1] ? args[1] : undefined
if (args.length && !localReleases) throw new Error('usage: Control [--local-releases DIRECTORY]')
if (localReleases && process.env.ICODE_CLIENT_PRODUCT_RELEASE_ID) throw new Error('a pinned client product requires the npm registry')
if (localReleases && (deploymentPolicy.purpose !== 'dev' || process.env.ICODE_NPM_REGISTRY)) throw new Error('local releases require an explicit test development instance without npm registry')
if (!localReleases && !process.env.ICODE_NPM_REGISTRY) throw new Error('Control requires ICODE_NPM_REGISTRY; source development must explicitly select --local-releases DIRECTORY')
const adminUsername = process.env.ICODE_ADMIN_USERNAME
const adminPassword = process.env.ICODE_ADMIN_PASSWORD
const versionSourceFile = process.env.ICODE_VERSION_SOURCE_FILE || undefined
const collectorUrl = process.env.ICODE_VERSION_COLLECTOR_URL || undefined
const collectorTokenFile = process.env.ICODE_VERSION_COLLECTOR_TOKEN_FILE || undefined
if (Boolean(collectorUrl) !== Boolean(collectorTokenFile)) throw new Error('ICODE_VERSION_COLLECTOR_URL and ICODE_VERSION_COLLECTOR_TOKEN_FILE must be configured together')
const otherControlUrl = process.env.ICODE_VERSION_OTHER_CONTROL_URL || undefined
const otherControlTokenFile = process.env.ICODE_VERSION_OTHER_CONTROL_TOKEN_FILE || undefined
const otherPurpose = process.env.ICODE_VERSION_OTHER_PURPOSE as InstancePurpose | undefined
if (otherControlUrl && !otherPurpose || otherPurpose && !otherControlUrl) throw new Error('remote comparison requires explicit ICODE_VERSION_OTHER_PURPOSE')
if (Boolean(otherControlUrl) !== Boolean(otherControlTokenFile)) throw new Error('ICODE_VERSION_OTHER_CONTROL_URL and ICODE_VERSION_OTHER_CONTROL_TOKEN_FILE must be configured together')

const controlAssets = process.env.ICODE_COMPONENT_VERSION
  ? await loadControlAssets(join(dirname(fileURLToPath(import.meta.url)), 'ui'))
  : await (await import('./ui-dev-assets.js')).buildDevelopmentControlAssets()

const environmentPlugins = process.env.ICODE_PLUGIN_POLICY === undefined ? undefined : JSON.parse(process.env.ICODE_PLUGIN_POLICY)
resolveRuntimeEnvironmentPlugins(environmentPlugins)

const app = await createTeamsServer({
  controlAssets,
  host: process.env.ICODE_SERVER_HOST ?? '127.0.0.1',
  port: Number(process.env.ICODE_SERVER_PORT ?? ports.server),
  dataFile: process.env.ICODE_SERVER_DATA ?? join(tmpdir(), 'icode-teams-demo-v2', 'server.json'),
  releaseDir: localReleases,
  installerDir: process.env.ICODE_INSTALLER_DIR,
  npmRegistry: process.env.ICODE_NPM_REGISTRY ? { registry: process.env.ICODE_NPM_REGISTRY, cache: process.env.ICODE_NPM_CACHE ?? join(tmpdir(), 'icode-teams-npm-cache'),
    catalogVersion: process.env.ICODE_NPM_CATALOG_VERSION || undefined, clientProductReleaseId: process.env.ICODE_CLIENT_PRODUCT_RELEASE_ID || undefined,
    tokenFile: process.env.ICODE_NPM_TOKEN_FILE, noProxy: process.env.NO_PROXY } : undefined,
  pluginFeed: await readPluginFeedConfig(process.env.ICODE_PLUGIN_FEED_FILE?.trim() || undefined, '/run/icode-instance/private-plugins.json'),
  pluginMarketRegistry: process.env.ICODE_PLUGIN_MARKET_REGISTRY ? { registry: checkedPluginMarketRegistry(process.env.ICODE_PLUGIN_MARKET_REGISTRY) } : undefined,
  pluginPackageLimits: process.env.ICODE_PLUGIN_ORDINARY_PACKAGE_BYTES || process.env.ICODE_PLUGIN_GROUP_ADMIN_PACKAGE_BYTES
    ? { ordinary: Number(process.env.ICODE_PLUGIN_ORDINARY_PACKAGE_BYTES ?? 52_428_800), groupAdministrator: Number(process.env.ICODE_PLUGIN_GROUP_ADMIN_PACKAGE_BYTES ?? 209_715_200) }
    : undefined,
  artifactArchiveDir: process.env.ICODE_ARTIFACT_ARCHIVE_ROOT,
  artifactArchiveOrigin: process.env.ICODE_ARTIFACT_ARCHIVE_ORIGIN,
  artifactArchiveSigningKey: process.env.ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE
    ? readFileSync(process.env.ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE, 'utf8').trim()
    : undefined,
  enrollmentToken: process.env.ICODE_ENROLLMENT_TOKEN,
  agentToken: process.env.ICODE_AGENT_TOKEN,
  serverDataDir: process.env.ICODE_SERVER_COMPONENTS,
  businessUrl: process.env.ICODE_BUSINESS_URL,
  businessToken: process.env.ICODE_BUSINESS_TOKEN,
  hostToken: process.env.ICODE_HOST_TOKEN,
  environmentPlugins,
  deploymentEnvironment, deploymentPolicy,
  objectStorage: objectStorageConfigFromEnvironment(process.env),
  objectStorageTransferOrigin: objectStorageTransferOriginFromEnvironment(process.env),
  versionComparison: versionSourceFile || otherControlUrl || collectorUrl ? {
    sourceFile: versionSourceFile,
    collector: collectorUrl ? { url: collectorUrl, tokenFile: collectorTokenFile!,
      branch: process.env.ICODE_VERSION_COLLECTOR_BRANCH ?? 'main',
      intervalMs: Number(process.env.ICODE_VERSION_COLLECTOR_INTERVAL_MS ?? 300_000) } : undefined,
    otherEnvironment: otherControlUrl ? { purpose: otherPurpose!, url: otherControlUrl, tokenFile: otherControlTokenFile! } : undefined,
  } : undefined,
  requireInitialAdmin: true,
  initialAdmin: adminUsername !== undefined || adminPassword !== undefined
    ? { username: adminUsername ?? '', password: adminPassword ?? '' } : undefined,
  metricsToken: process.env.ICODE_METRICS_TOKEN,
  metricsSnapshotTtlMs: process.env.ICODE_METRICS_SNAPSHOT_TTL_MS?.trim() ? Number(process.env.ICODE_METRICS_SNAPSHOT_TTL_MS) : undefined,
  alertWebhookUrl: process.env.ICODE_ALERT_WEBHOOK_URL,
  alertWebhookToken: process.env.ICODE_ALERT_WEBHOOK_TOKEN,
})

const shutdown = () => app.close().then(() => process.exit(0), error => {
  console.error('Control shutdown failed', error)
  process.exit(1)
})
installShutdownHandlers(shutdown)
