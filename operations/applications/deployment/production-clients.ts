// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import { declaredPluginRetirements } from '../../../engineering/release/src/plugin-retirement.js'
import { assertProductReleases, type ProductReleases } from '../../../engineering/release/contracts/product-release.js'
import { latestComponentReleases, releaseHost } from '../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../engineering/release/contracts/release-versions.js'
import { eligibleCatalogReleases } from '../../../engineering/release/src/npm-release-catalog.js'
import { createPluginFeeds } from '../../../engineering/release/src/plugin-feed.js'
import { isSignedFeedPluginRelease } from '../../../engineering/release/src/server-release-selection.js'
import { atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { randomBytes } from 'node:crypto'
import { appendFile, lstat, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { ControlCommandReader } from './src/control-reader.js'
import { readProductionConfirmation } from '../../../engineering/release/src/production-archive.js'
import type { ClientRolloutResult } from './src/client-rollout-batch.js'
import { isControlPushEligibleNode } from '../../devices/contracts/device.js'
import { ordinaryMainClients, summarizeMainClients } from './main-clients.js'
import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'
import { parseBusinessYaml } from './install/business/yaml-config.js'
import { bindProductionYaml } from './install/business/production.js'
import { readPrivateRuntimeFile } from './install/business/runtime-inputs.js'
import { resolveEnvironmentPlugins } from './src/environment-plugins.js'

export const EXTERNAL_EXTENSION_MIN_DAEMON_VERSION = '1.0.69'

export type ProductionClientNode = Omit<Parameters<typeof ordinaryMainClients>[0][number], 'components'> & {
  health?: string
  clientUpdateProtocol?: number
  clientUpdateCapabilities?: readonly string[]
  components?: Array<{ id: string; version?: string; installation?: { enabled: boolean; version?: string } }>
}

export type ProductionRolloutBatchKind = 'legacy' | 'full'

export type ProductionClientPlanMode = 'no-targets' | 'native-two-hop' | 'split' | 'legacy-main-only' | 'full'

export interface ProductionClientPlanBatch {
  kind: ProductionRolloutBatchKind
  result: ClientRolloutResult
}

export interface ProductionClientPlan {
  counts: {
    singleHop: number
    autoTwoHop: number
    alreadyTarget: number
    offline: number
    expectedExcluded: number
    unexpectedBlocked: number
  }
  singleHop: string[]
  autoTwoHop: Array<{ nodeId: string; deferredExternalFeeds: string[] }>
  alreadyTarget: string[]
  offline: Array<{ nodeId: string; twoHop: boolean; deferredExternalFeeds?: string[] }>
  expectedExcluded: Array<{ nodeId: string; reason: string }>
  unexpectedBlocked: Array<{ nodeId: string; error: string }>
}

interface StoredRolloutBatch {
  kind: ProductionRolloutBatchKind
  nodeIds: string[]
  releases: ReleaseManifest[]
}

interface ExecutedRolloutBatch {
  kind: ProductionRolloutBatchKind
  ready: boolean
  result: ClientRolloutResult
  summary: ReturnType<typeof summarizeMainClients>
}

function isComparableReleaseVersion(version: unknown): version is string {
  if (typeof version !== 'string') return false
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/.exec(version)
  return Boolean(match && !match[4]?.split('.').some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0')))
}

export function clientDaemonSupportsExternalFeeds(node: ProductionClientNode | undefined): boolean {
  const version = Array.isArray(node?.components)
    ? node.components.find(component => component.id === 'client-daemon')?.version
    : undefined
  return isComparableReleaseVersion(version) && compareReleaseVersions(version, EXTERNAL_EXTENSION_MIN_DAEMON_VERSION) >= 0
}

export function partitionProductionClientNodes(nodeIds: string[], nodes: ProductionClientNode[]) {
  if (!Array.isArray(nodes) || new Set(nodes.map(node => node.id)).size !== nodes.length
    || nodes.some(node => typeof node.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(node.id))) {
    throw new Error('invalid production device inventory')
  }
  const byId = new Map(nodes.map(node => [node.id, node]))
  const legacyNodeIds: string[] = []
  const fullNodeIds: string[] = []
  for (const nodeId of nodeIds) {
    if (clientDaemonSupportsExternalFeeds(byId.get(nodeId))) fullNodeIds.push(nodeId)
    else legacyNodeIds.push(nodeId)
  }
  return { legacyNodeIds, fullNodeIds }
}

function emptyRolloutCounts(): ReturnType<typeof summarizeMainClients>['counts'] {
  return { offline: 0, preparing: 0, preparedAwaitingRestart: 0, applying: 0, applied: 0, alreadyTarget: 0, superseded: 0, failed: 0 }
}

function formatProductionClientsSummary(
  confirmationId: string,
  deploymentId: string | undefined,
  ready: boolean,
  counts: ReturnType<typeof summarizeMainClients>['counts'],
  options?: {
    hasPromotedFeeds?: boolean
    singleBatchKind?: ProductionRolloutBatchKind
    batches?: ExecutedRolloutBatch[]
  },
) {
  const lines = [
    '### Production Client Rollout',
    '',
    `- Confirmation: \`${confirmationId}\``,
  ]
  if (options?.batches && options.batches.length > 1) {
    lines.push(
      `- Mode: \`split\` (\`client-daemon < ${EXTERNAL_EXTENSION_MIN_DAEMON_VERSION}\` main-only / \`>= ${EXTERNAL_EXTENSION_MIN_DAEMON_VERSION}\` full)`,
      `- Status: \`${ready ? 'authorized' : 'failed'}\``,
      '',
      '| Rollout Batch | Scope | Devices | Batch ID | Status |',
      '| --- | --- | ---: | --- | --- |',
      ...options.batches.map(batch => {
        const scope = batch.kind === 'legacy'
          ? `main-only (\`client-daemon < ${EXTERNAL_EXTENSION_MIN_DAEMON_VERSION}\`)`
          : `main+extensions (\`client-daemon >= ${EXTERNAL_EXTENSION_MIN_DAEMON_VERSION}\`)`
        return `| \`${batch.kind}\` | ${scope} | ${batch.result.nodeIds.length} | \`${batch.result.deploymentId}\` | \`${batch.ready ? 'authorized' : 'failed'}\` |`
      }),
      '',
    )
  } else {
    lines.push(deploymentId ? `- Batch: \`${deploymentId}\`` : '- Batch: `no-targets`')
    if (options?.hasPromotedFeeds && options.singleBatchKind) {
      const mode = options.singleBatchKind === 'legacy'
        ? `\`legacy-main-only\` (\`client-daemon < ${EXTERNAL_EXTENSION_MIN_DAEMON_VERSION}\`, external extensions deferred)`
        : `\`full\` (\`client-daemon >= ${EXTERNAL_EXTENSION_MIN_DAEMON_VERSION}\`)`
      lines.push(`- Mode: ${mode}`)
    }
    lines.push(`- Status: \`${ready ? 'authorized' : 'failed'}\``, '')
  }
  lines.push(
    '| Bucket | Devices |',
    '| --- | ---: |',
    ...Object.entries(counts).map(([bucket, count]) => `| \`${bucket}\` | ${count} |`),
    '',
  )
  return lines.join('\n')
}

async function executeRolloutBatch(
  control: ControlCommandReader,
  products: ProductReleases,
  batchDir: string,
  batch: StoredRolloutBatch,
): Promise<ExecutedRolloutBatch> {
  await mkdir(batchDir, { recursive: true, mode: 0o700 })
  const batchDirInfo = await lstat(batchDir)
  if (!batchDirInfo.isDirectory() || batchDirInfo.mode & 0o077 || batchDirInfo.uid !== process.getuid!()) {
    throw new Error('production client task must be private and operator-owned')
  }
  const releaseFile = join(batchDir, 'releases.json')
  await atomicWrite(releaseFile, JSON.stringify(batch.releases), 0o600)
  const requestFile = join(batchDir, 'request.json')
  let request: { key: string; expiresAt: string }
  try {
    request = JSON.parse(await readFile(requestFile, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    request = { key: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }
    await atomicWrite(requestFile, JSON.stringify(request), 0o600)
  }
  const preview = (await control.command<ClientRolloutResult>([
    'deployments', 'client-rollout-preview',
    '--releases', releaseFile,
    ...(products.client ? ['--product-release-id', products.client.id] : []),
    '--clients', batch.nodeIds.join(','),
    '--request-key', request.key,
    '--request-expires-at', request.expiresAt,
  ])).value
  const assertMembership = (result: ClientRolloutResult) => {
    const same = (ids: string[]) => ids.length === batch.nodeIds.length && new Set(ids).size === ids.length && ids.every(id => batch.nodeIds.includes(id))
    if (result?.productRelease?.id !== products.client?.id || !result || !Array.isArray(result.nodeIds) || !Array.isArray(result.devices) || !same(result.nodeIds) || !same(result.devices.map(device => device.nodeId))
      || !/^[a-f0-9]{64}$/.test(result.deploymentId)) throw new Error('production client result does not cover the fixed device membership')
  }
  assertMembership(preview)
  const target = join(batchDir, 'target.json')
  try {
    if (JSON.parse(await readFile(target, 'utf8')).deploymentId !== preview.deploymentId) {
      throw new Error('original production client target identity changed')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await atomicWrite(target, JSON.stringify({ deploymentId: preview.deploymentId }), 0o600)
  }
  let result = (await control.command<ClientRolloutResult>(['deployments', 'client-rollout', '--id', preview.deploymentId])).value
  const assertResult = () => {
    assertMembership(result)
    if (result.deploymentId !== preview.deploymentId) throw new Error('production client result belongs to another target')
  }
  assertResult()
  if (!result.started) {
    result = (await control.command<ClientRolloutResult>(['deployments', 'client-rollout', '--id', preview.deploymentId, '--start'])).value
    assertResult()
    if (!result.started) throw new Error('production client authorization was not acknowledged')
  }
  const summary = summarizeMainClients(result)
  const ready = summary.counts.failed === 0 && Boolean(result.started)
  return { kind: batch.kind, ready, result, summary }
}

export function productionRolloutSelection(archived: ReleaseManifest[], products: ProductReleases, promotedFeeds: ReleaseManifest[] = []) {
  const retired = new Set(declaredPluginRetirements().filter(item => item.host === 'core').map(item => item.componentId))
  const releases = archived.filter(item => !products.client || !retired.has(item.componentId)
    || products.client.members.some(member => member.componentId === item.componentId))
  assertProductReleases(products, releases)
  if (!promotedFeeds.length) return releases
  const existing = new Set(releases.map(item => item.componentId))
  const extras: ReleaseManifest[] = []
  for (const feed of promotedFeeds) {
    if (!isSignedFeedPluginRelease(feed) || feed.version.includes('-')
      || !['core', 'resource'].includes(releaseHost(feed.hostApi) ?? '')
      || existing.has(feed.componentId)) {
      throw new Error(`invalid promoted production client extension: ${feed.componentId}`)
    }
    existing.add(feed.componentId)
    extras.push(feed)
  }
  return [...releases, ...extras]
}

export function parseProductionClientArgs(argv: string[]) {
  const usage = 'usage: production-clients HTTPS_CONFIRMATION_URL PRIVATE_CLIENT_CONFIG PRIVATE_TASK [--deployment PRIVATE_PROD_YAML] [--dry-run]'
  const [archive, config, task, ...rest] = argv
  if (!archive || !config || !task) throw new Error(usage)
  let deploymentFile: string | undefined
  let dryRun = false
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (flag === '--deployment') {
      const value = rest[++i]
      if (!value || deploymentFile !== undefined) throw new Error(usage)
      deploymentFile = value
    } else if (flag === '--dry-run') {
      if (dryRun) throw new Error(usage)
      dryRun = true
    } else {
      throw new Error(usage)
    }
  }
  return {
    archive,
    config,
    task,
    ...(deploymentFile !== undefined ? { deploymentFile } : {}),
    ...(dryRun ? { dryRun: true as const } : {}),
  }
}

export function classifyProductionClientPlan(input: {
  batches: ProductionClientPlanBatch[]
  hasPromotedFeeds: boolean
  explicitMembership: boolean
  allNodes: ProductionClientNode[]
  targetedNodeIds: string[]
}): ProductionClientPlan {
  const nodeById = new Map(input.allNodes.map(node => [node.id, node]))
  const targeted = new Set(input.targetedNodeIds)
  const expectedExcluded: ProductionClientPlan['expectedExcluded'] = []
  if (!input.explicitMembership) {
    for (const node of [...input.allNodes].sort((a, b) => a.id.localeCompare(b.id))) {
      if (targeted.has(node.id)) continue
      const reason = !isControlPushEligibleNode(node)
        ? 'not-control-push-eligible'
        : node.lifecycle === 'revoked'
          ? 'revoked'
          : node.lifecycle === 'uninstalled'
            ? 'uninstalled'
            : 'client-core-disabled'
      expectedExcluded.push({ nodeId: node.id, reason })
    }
  }
  const singleHop: string[] = []
  const autoTwoHop: ProductionClientPlan['autoTwoHop'] = []
  const alreadyTarget: string[] = []
  const offline: ProductionClientPlan['offline'] = []
  const unexpectedBlocked: ProductionClientPlan['unexpectedBlocked'] = []
  for (const batch of input.batches) {
    for (const device of batch.result.devices) {
      if (device.status === 'rejected' || Boolean(device.error)) {
        unexpectedBlocked.push({ nodeId: device.nodeId, error: device.error ?? 'rejected' })
        continue
      }
      if (device.status === 'already-target') {
        alreadyTarget.push(device.nodeId)
        continue
      }
      const deferred = device.deferredExternalFeeds ? [...device.deferredExternalFeeds].sort() : []
      const twoHop = deferred.length > 0 || (batch.kind === 'legacy' && input.hasPromotedFeeds)
      const isOffline = device.delivery === 'pending-offline' || nodeById.get(device.nodeId)?.health === 'offline'
      if (isOffline) {
        offline.push({
          nodeId: device.nodeId,
          twoHop,
          ...(deferred.length ? { deferredExternalFeeds: deferred } : {}),
        })
      } else if (twoHop) {
        autoTwoHop.push({ nodeId: device.nodeId, deferredExternalFeeds: deferred })
      } else {
        singleHop.push(device.nodeId)
      }
    }
  }
  singleHop.sort()
  autoTwoHop.sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  alreadyTarget.sort()
  offline.sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  unexpectedBlocked.sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  return {
    counts: {
      singleHop: singleHop.length,
      autoTwoHop: autoTwoHop.length,
      alreadyTarget: alreadyTarget.length,
      offline: offline.length,
      expectedExcluded: expectedExcluded.length,
      unexpectedBlocked: unexpectedBlocked.length,
    },
    singleHop,
    autoTwoHop,
    alreadyTarget,
    offline,
    expectedExcluded,
    unexpectedBlocked,
  }
}

function formatProductionClientsDryRunSummary(
  confirmationId: string,
  mode: ProductionClientPlanMode,
  plan: ProductionClientPlan,
) {
  const ready = plan.unexpectedBlocked.length === 0
  const lines = [
    '### Production Client Rollout (Dry-Run Plan)',
    '',
    `- Confirmation: \`${confirmationId}\``,
    `- Mode: \`${mode}\``,
    `- Status: \`${ready ? 'ready' : 'blocked'}\``,
    '',
    '| Bucket | Devices |',
    '| --- | ---: |',
    ...Object.entries(plan.counts).map(([bucket, count]) => `| \`${bucket}\` | ${count} |`),
    '',
  ]
  if (plan.unexpectedBlocked.length) {
    lines.push(
      '| Blocked Device | Error |',
      '| --- | --- |',
      ...plan.unexpectedBlocked.map(item => `| \`${item.nodeId}\` | ${item.error.replaceAll('|', '\\|')} |`),
      '',
    )
  }
  return lines.join('\n')
}

function assertRolloutMembership(result: ClientRolloutResult, nodeIds: string[], products: ProductReleases) {
  const same = (ids: string[]) => ids.length === nodeIds.length && new Set(ids).size === ids.length && ids.every(id => nodeIds.includes(id))
  if (result?.productRelease?.id !== products.client?.id || !result || !Array.isArray(result.nodeIds) || !Array.isArray(result.devices)
    || !same(result.nodeIds) || !same(result.devices.map(device => device.nodeId))
    || !/^[a-f0-9]{64}$/.test(result.deploymentId)) {
    throw new Error('production client result does not cover the fixed device membership')
  }
}

async function loadProductionClientSession(
  archive: string,
  configFile: string,
  taskDirectory: string,
  timeoutMs: number,
  deploymentFile: string | undefined,
  boundReleasesPath: string,
) {
  const info = await lstat(configFile)
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid!()) throw new Error('production client configuration must be private')
  const config = JSON.parse(await readFile(configFile, 'utf8')) as { controlCli: string; controlConfig: string; context: string; server: string; nodeIds?: string[] }
  const keys = Object.keys(config).sort().join()
  const explicitMembership = Object.hasOwn(config, 'nodeIds')
  if (!['context,controlCli,controlConfig,server', 'context,controlCli,controlConfig,nodeIds,server'].includes(keys)
    || explicitMembership && (!Array.isArray(config.nodeIds) || !config.nodeIds.length
      || new Set(config.nodeIds).size !== config.nodeIds.length || config.nodeIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)))
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) throw new Error('explicit production client membership and bounded wait required')
  const confirmation = await readProductionConfirmation(archive), task = resolve(taskDirectory)
  await mkdir(task, { recursive: true, mode: 0o700 })
  const taskInfo = await lstat(task)
  if (!taskInfo.isDirectory() || taskInfo.mode & 0o077 || taskInfo.uid !== process.getuid!()) throw new Error('production client task must be private and operator-owned')
  const unlock = await acquireFileLock(join(task, '.clients.lock'))
  try {
    const control = new ControlCommandReader(config)
    const actual = await control.request<{ purpose: string; origin: string; productionConfirmationId?: string; clientUpdateTwoHop?: boolean }>('/api/instance')
    if (actual.purpose !== 'prod' || new URL(actual.origin).origin !== new URL(config.server).origin || actual.productionConfirmationId !== confirmation.id) {
      throw new Error('client push is connected to another environment or production confirmation')
    }
    const archived = Object.values(confirmation.catalog.releases).flatMap(versions => Object.values(versions)) as ReleaseManifest[]
    const products = Object.fromEntries(Object.values(confirmation.catalog.combinations ?? {}).filter(item => item.product).map(item => [item.product!.role, item])) as ProductReleases
    let promotedClientFeeds: ReleaseManifest[] = []
    if (deploymentFile) {
      const yaml = parseBusinessYaml(bindProductionYaml(await readPrivateRuntimeFile(deploymentFile), archive, boundReleasesPath))
      if (yaml.environment !== 'prod' || yaml.purpose !== 'prod') throw new Error('production client deployment configuration requires prod purpose and environment')
      if (yaml.artifacts.feeds?.length) {
        const feeds = await createPluginFeeds(yaml.artifacts.feeds, join(task, 'feed-cache'), {
          purpose: 'prod',
          registry: yaml.artifacts.registry,
          productionArchive: archive,
        })
        const { catalog: _catalog, schemaVersion: _schema, ...identity } = confirmation
        const confirmedCatalog = {
          ...confirmation.catalog,
          productionConfirmation: {
            ...identity,
            versions: Object.fromEntries(archived.map(release => [release.componentId, release.version])),
          },
        }
        const merged = await feeds.merge(confirmedCatalog)
        const latestFeeds = latestComponentReleases(eligibleCatalogReleases(merged, 'prod').filter(feeds.contains), compareReleaseVersions)
        const { disabledComponents } = resolveEnvironmentPlugins(yaml.plugins, [...archived, ...latestFeeds])
        promotedClientFeeds = latestFeeds.filter(item =>
          ['core', 'resource'].includes(releaseHost(item.hostApi) ?? '') && !disabledComponents.includes(item.componentId),
        )
      }
    }
    const mainOnlyReleases = productionRolloutSelection(archived, products, [])
    const fullReleases = promotedClientFeeds.length
      ? productionRolloutSelection(archived, products, promotedClientFeeds)
      : mainOnlyReleases
    return {
      config,
      explicitMembership,
      confirmation,
      task,
      unlock,
      control,
      actual,
      products,
      promotedClientFeeds,
      mainOnlyReleases,
      fullReleases,
      serverOrigin: new URL(actual.origin).origin,
    }
  } catch (error) {
    await unlock()
    throw error
  }
}

async function resolveProductionClientBatches(input: {
  explicitMembership: boolean
  configNodeIds?: string[]
  promotedClientFeeds: ReleaseManifest[]
  clientUpdateTwoHop?: boolean
  mainOnlyReleases: ReleaseManifest[]
  fullReleases: ReleaseManifest[]
  control: ControlCommandReader
}) {
  let listedNodes: ProductionClientNode[] = []
  let nodeIds: string[]
  if (input.explicitMembership) {
    nodeIds = input.configNodeIds!
    if (input.promotedClientFeeds.length && !input.clientUpdateTwoHop) {
      listedNodes = (await input.control.command<ProductionClientNode[]>(['clients', 'list'])).value
    }
  } else {
    listedNodes = (await input.control.command<ProductionClientNode[]>(['clients', 'list'])).value
    nodeIds = ordinaryMainClients(listedNodes, { validationNodeIds: [], sideValidationNodeIds: [] })
  }
  let batches: StoredRolloutBatch[]
  if (!nodeIds.length) {
    batches = []
  } else if (!input.promotedClientFeeds.length) {
    batches = [{ kind: 'full', nodeIds, releases: input.mainOnlyReleases }]
  } else if (input.clientUpdateTwoHop) {
    batches = [{ kind: 'full', nodeIds, releases: input.fullReleases }]
  } else {
    const { legacyNodeIds, fullNodeIds } = partitionProductionClientNodes(nodeIds, listedNodes)
    batches = [
      ...(legacyNodeIds.length ? [{ kind: 'legacy' as const, nodeIds: legacyNodeIds, releases: input.mainOnlyReleases }] : []),
      ...(fullNodeIds.length ? [{ kind: 'full' as const, nodeIds: fullNodeIds, releases: input.fullReleases }] : []),
    ]
  }
  return { nodeIds, batches, listedNodes }
}

export async function planConfirmedProductionClients(
  archive: string,
  configFile: string,
  taskDirectory: string,
  deploymentFile?: string,
) {
  const dryRunDir = join(resolve(taskDirectory), 'dry-run')
  const session = await loadProductionClientSession(
    archive,
    configFile,
    taskDirectory,
    0,
    deploymentFile,
    join(dryRunDir, 'deployment-releases.json'),
  )
  try {
    await mkdir(dryRunDir, { recursive: true, mode: 0o700 })
    const dryRunInfo = await lstat(dryRunDir)
    if (!dryRunInfo.isDirectory() || dryRunInfo.mode & 0o077 || dryRunInfo.uid !== process.getuid!()) {
      throw new Error('production client task must be private and operator-owned')
    }
    const { nodeIds, batches, listedNodes } = await resolveProductionClientBatches({
      explicitMembership: session.explicitMembership,
      configNodeIds: session.config.nodeIds,
      promotedClientFeeds: session.promotedClientFeeds,
      clientUpdateTwoHop: session.actual.clientUpdateTwoHop,
      mainOnlyReleases: session.mainOnlyReleases,
      fullReleases: session.fullReleases,
      control: session.control,
    })
    const previewBatches: ProductionClientPlanBatch[] = []
    for (const batch of batches) {
      const batchDir = join(dryRunDir, batch.kind)
      await mkdir(batchDir, { recursive: true, mode: 0o700 })
      const releaseFile = join(batchDir, 'releases.json')
      await atomicWrite(releaseFile, JSON.stringify(batch.releases), 0o600)
      const requestKey = randomBytes(32).toString('hex')
      const requestExpiresAt = new Date(Date.now() + 300_000).toISOString()
      const preview = (await session.control.command<ClientRolloutResult>([
        'deployments', 'client-rollout-preview',
        '--releases', releaseFile,
        ...(session.products.client ? ['--product-release-id', session.products.client.id] : []),
        '--clients', batch.nodeIds.join(','),
        '--request-key', requestKey,
        '--request-expires-at', requestExpiresAt,
      ])).value
      assertRolloutMembership(preview, batch.nodeIds, session.products)
      previewBatches.push({ kind: batch.kind, result: preview })
    }
    const mode: ProductionClientPlanMode = !nodeIds.length
      ? 'no-targets'
      : batches.length > 1
        ? 'split'
        : session.actual.clientUpdateTwoHop && session.promotedClientFeeds.length > 0
          ? 'native-two-hop'
          : batches[0]!.kind === 'legacy' && session.promotedClientFeeds.length > 0
            ? 'legacy-main-only'
            : 'full'
    const plan = classifyProductionClientPlan({
      batches: previewBatches,
      hasPromotedFeeds: session.promotedClientFeeds.length > 0,
      explicitMembership: session.explicitMembership,
      allNodes: listedNodes,
      targetedNodeIds: nodeIds,
    })
    const output = {
      confirmationId: session.confirmation.id,
      dryRun: true as const,
      ready: plan.unexpectedBlocked.length === 0,
      mode,
      nodeIds,
      ...plan,
      batches: previewBatches.map(batch => ({
        kind: batch.kind,
        deploymentId: batch.result.deploymentId,
        nodeIds: batch.result.nodeIds,
      })),
    }
    await atomicWrite(join(dryRunDir, 'plan.json'), JSON.stringify(output), 0o600)
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        formatProductionClientsDryRunSummary(session.confirmation.id, mode, plan),
      )
    }
    return output
  } finally {
    await session.unlock()
  }
}

export async function pushConfirmedProductionClients(archive: string, configFile: string, taskDirectory: string, timeoutMs = 600_000, deploymentFile?: string) {
  const session = await loadProductionClientSession(
    archive,
    configFile,
    taskDirectory,
    timeoutMs,
    deploymentFile,
    join(resolve(taskDirectory), 'deployment-releases.json'),
  )
  const { config, explicitMembership, confirmation, task, control, actual, products, promotedClientFeeds, mainOnlyReleases, fullReleases, serverOrigin } = session
  try {
    const bindingFile = join(task, 'binding.json')
    type StoredBinding = {
      products: typeof products
      confirmationId: string
      server: string
      explicitMembership?: boolean
      nodeIds: string[]
      releases: ReleaseManifest[]
      batches?: StoredRolloutBatch[]
    }
    const validNodeIds = (ids: unknown): ids is string[] =>
      Array.isArray(ids)
      && new Set(ids).size === ids.length
      && ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
    const sameNodeSet = (left: string[], right: string[]) =>
      left.length === right.length && new Set(left).size === left.length && left.every(id => right.includes(id))
    let nodeIds: string[]
    let batches: StoredRolloutBatch[]
    try {
      const retained = JSON.parse(await readFile(bindingFile, 'utf8')) as StoredBinding
      const expectedExplicit = retained.explicitMembership ?? true
      if (!retained || !isDeepStrictEqual(retained.products, products) || retained.confirmationId !== confirmation.id || retained.server !== serverOrigin
        || expectedExplicit !== explicitMembership || !validNodeIds(retained.nodeIds)
        || explicitMembership && !isDeepStrictEqual(retained.nodeIds, config.nodeIds)
        || !isDeepStrictEqual(retained.releases, fullReleases)) {
        throw new Error('production client task belongs to another release or membership')
      }
      if (retained.batches === undefined) {
        batches = retained.nodeIds.length ? [{ kind: 'full', nodeIds: retained.nodeIds, releases: retained.releases }] : []
      } else {
        if (!Array.isArray(retained.batches) || retained.batches.length > 2
          || (retained.nodeIds.length === 0 ? retained.batches.length !== 0 : retained.batches.length === 0)
          || new Set(retained.batches.map(batch => batch?.kind)).size !== retained.batches.length) {
          throw new Error('production client task belongs to another release or membership')
        }
        const combined: string[] = []
        for (const batch of retained.batches) {
          if (!batch || (batch.kind !== 'legacy' && batch.kind !== 'full')
            || !validNodeIds(batch.nodeIds) || !batch.nodeIds.length
            || (batch.kind === 'legacy' && (!promotedClientFeeds.length || !isDeepStrictEqual(batch.releases, mainOnlyReleases)))
            || (batch.kind === 'full' && !isDeepStrictEqual(batch.releases, fullReleases))) {
            throw new Error('production client task belongs to another release or membership')
          }
          combined.push(...batch.nodeIds)
        }
        if (!sameNodeSet(combined, retained.nodeIds)) {
          throw new Error('production client task belongs to another release or membership')
        }
        batches = retained.batches
      }
      nodeIds = retained.nodeIds
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const resolved = await resolveProductionClientBatches({
        explicitMembership,
        configNodeIds: config.nodeIds,
        promotedClientFeeds,
        clientUpdateTwoHop: actual.clientUpdateTwoHop,
        mainOnlyReleases,
        fullReleases,
        control,
      })
      nodeIds = resolved.nodeIds
      batches = resolved.batches
      await atomicWrite(bindingFile, JSON.stringify({
        products,
        confirmationId: confirmation.id,
        server: serverOrigin,
        explicitMembership,
        nodeIds,
        releases: fullReleases,
        batches,
      }), 0o600)
    }
    if (!nodeIds.length) {
      const counts = emptyRolloutCounts()
      const empty = { confirmationId: confirmation.id, status: 'no-targets' as const, ready: true, started: false, nodeIds: [] as string[], devices: [] as ClientRolloutResult['devices'], counts, pushSettled: true, activationComplete: true }
      await atomicWrite(join(task, 'result.json'), JSON.stringify(empty), 0o600)
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, formatProductionClientsSummary(confirmation.id, undefined, true, counts))
      return empty
    }
    if (batches.length === 1) {
      const single = await executeRolloutBatch(control, products, task, batches[0]!)
      const output = { confirmationId: confirmation.id, ready: single.ready, ...single.result, ...single.summary }
      await atomicWrite(join(task, 'result.json'), JSON.stringify(output), 0o600)
      if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(
          process.env.GITHUB_STEP_SUMMARY,
          formatProductionClientsSummary(confirmation.id, single.result.deploymentId, single.ready, single.summary.counts, {
            hasPromotedFeeds: promotedClientFeeds.length > 0,
            singleBatchKind: single.kind,
          }),
        )
      }
      return output
    }
    const executed: ExecutedRolloutBatch[] = []
    for (const batch of batches) {
      executed.push(await executeRolloutBatch(control, products, join(task, 'batches', batch.kind), batch))
    }
    if (new Set(executed.map(item => item.result.deploymentId)).size !== executed.length) {
      throw new Error('split production client batches must have distinct rollout targets')
    }
    const counts = emptyRolloutCounts()
    for (const item of executed) {
      for (const bucket of Object.keys(counts) as Array<keyof typeof counts>) {
        counts[bucket] += item.summary.counts[bucket]
      }
    }
    const devices = executed.flatMap(item => item.summary.devices)
    const pushSettled = executed.every(item => item.summary.pushSettled)
    const activationComplete = executed.every(item => item.summary.activationComplete)
    const started = executed.every(item => item.result.started)
    const ready = counts.failed === 0 && started
    const status = executed.some(item => item.result.status === 'failed') ? 'failed' as const
      : executed.some(item => item.result.status === 'superseded') ? 'superseded' as const
        : executed.some(item => item.result.status === 'partial') ? 'partial' as const
          : executed.every(item => item.result.status === 'prepared') ? 'prepared' as const
            : 'pending' as const
    const output = {
      confirmationId: confirmation.id,
      split: true as const,
      ready,
      started,
      status,
      nodeIds,
      counts,
      devices,
      pushSettled,
      activationComplete,
      batches: executed.map(item => ({ kind: item.kind, ready: item.ready, ...item.result, ...item.summary })),
    }
    await atomicWrite(join(task, 'result.json'), JSON.stringify(output), 0o600)
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        formatProductionClientsSummary(confirmation.id, undefined, ready, counts, {
          hasPromotedFeeds: promotedClientFeeds.length > 0,
          batches: executed,
        }),
      )
    }
    return output
  } finally { await session.unlock() }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const parsed = parseProductionClientArgs(process.argv.slice(2))
  const deployment = parsed.deploymentFile ? resolve(parsed.deploymentFile) : undefined
  const result = parsed.dryRun
    ? await planConfirmedProductionClients(parsed.archive, parsed.config, parsed.task, deployment)
    : await pushConfirmedProductionClients(parsed.archive, parsed.config, parsed.task, 600_000, deployment)
  console.log(JSON.stringify(result)); if (!result.ready) process.exitCode = 1
}
