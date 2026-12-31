// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertProductReleases } from '../../../../../engineering/release/contracts/product-release.js'
import { selectEnvironmentReleases } from '../../src/environment-release-selection.js'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load, dump, JSON_SCHEMA } from 'js-yaml'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { eligibleCatalogReleases, fetchNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { createPluginFeeds } from '../../../../../engineering/release/src/plugin-feed.js'
import { latestComponentReleases } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { deployYaml } from './deploy.js'
import { parseBusinessYaml } from './yaml-config.js'
import { readPrivateRuntimeFile } from './runtime-inputs.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { deploymentJournal } from './deployment-journal.js'
import { checkedProductionArchive } from '../../../../../engineering/release/src/production-archive.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { exportNpmArtifact, npmReleaseExportFile } from '../../../../../engineering/release/src/npm-artifact-export.js'

async function retain(file: string, content: string) {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.mode & 0o077 || await readFile(file, 'utf8') !== content) throw new Error('production task input changed; retain the original task and choose a new task for new work')
    return
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const pending = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try { await writeFile(pending, content, { flag: 'wx', mode: 0o600, flush: true }); await rename(pending, file) }
  finally { await rm(pending, { force: true }) }
}

function productionYaml(source: string): Record<string, unknown> {
  let raw: unknown
  try { raw = load(source, { schema: JSON_SCHEMA }) }
  catch { throw new Error('invalid production YAML syntax or duplicate keys') }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as Record<string, unknown>).environment !== 'prod' || (raw as Record<string, unknown>).purpose !== 'prod') throw new Error('production command requires an explicit prod purpose and environment')
  return raw as Record<string, unknown>
}

export function bindProductionYaml(source: string, productionArchive: string, releasesFile: string): string {
  const raw = productionYaml(source)
  return dump({ ...raw, candidateFile: undefined, productionArchive: checkedProductionArchive(productionArchive), releasesFile, bootstrap: undefined })
}

export type ProductionAction = 'plan' | 'apply' | 'verify'

export interface ParsedProductionArgs {
  action: ProductionAction
  file: string
  archiveValue: string
  taskDirectory: string
}

const productionActions = new Set<ProductionAction>(['plan', 'apply', 'verify'])

export function parseProductionArgs(argv: string[]): ParsedProductionArgs {
  if (argv.length === 4 && productionActions.has(argv[0] as ProductionAction)) {
    const [action, file, archiveValue, taskDirectory] = argv as [ProductionAction, string, string, string]
    if (!file || !archiveValue || !taskDirectory) throw new Error('usage: production.ts [plan|apply|verify] /private/prod.yaml HTTPS_CONFIRMATION_URL /private/task')
    return { action, file, archiveValue, taskDirectory }
  }
  if (argv.length === 3) {
    const [file, archiveValue, taskDirectory] = argv as [string, string, string]
    if (!file || !archiveValue || !taskDirectory || productionActions.has(file as ProductionAction)) {
      throw new Error('usage: production.ts [plan|apply|verify] /private/prod.yaml HTTPS_CONFIRMATION_URL /private/task')
    }
    return { action: 'apply', file, archiveValue, taskDirectory }
  }
  throw new Error('usage: production.ts [plan|apply|verify] /private/prod.yaml HTTPS_CONFIRMATION_URL /private/task')
}

export async function deployProduction(
  file: string,
  archiveValue: string,
  taskDirectory: string,
  action: ProductionAction = 'apply',
) {
  if (!productionActions.has(action)) throw new Error(`unsupported production action: ${String(action)}`)
  const productionArchive = checkedProductionArchive(archiveValue), source = await readPrivateRuntimeFile(file)
  productionYaml(source)
  const task = resolve(taskDirectory)
  await mkdir(task, { recursive: true, mode: 0o700 })
  const info = await lstat(task)
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid!()) throw new Error('production task directory must be a private operator-owned directory')
  const unlock = await acquireFileLock(join(task, '.production.lock')), journal = deploymentJournal(join(task, 'production-operations'))
  const telemetry = setupTelemetry({ serviceName: 'business-production-deployer', record: record => journal.record(record) })
  try {
    return await telemetry.observe.run('business.production.deploy', { productionArchive, action }, async operation => {
      await retain(join(task, 'request.sha256'), createHash('sha256').update(source).update(productionArchive).digest('hex'))
      const releasesFile = join(task, 'releases.json')
      const yaml = bindProductionYaml(source, productionArchive, releasesFile)
      const config = parseBusinessYaml(yaml)
      const registry = { registry: config.artifacts.registry, token: config.artifacts.token, cache: join(task, 'npm-cache'), productionArchive, observe: telemetry.observe }
      const captured = await fetchNpmReleaseCatalog(registry)
      if (!captured?.catalog.productionConfirmation) throw new Error('confirmed production catalog is unavailable')
      const identity = captured.catalog.productionConfirmation
      const mainReleases = Object.entries(identity.versions).map(([id, version]) => captured.catalog.releases[id][version] as ReleaseManifest)
      if (mainReleases.some(release => captured.catalog.withdrawn?.some(w => w.componentId === release.componentId && w.version === release.version))) throw new Error('confirmed production release contains a withdrawn component')
      const host = mainReleases.find(release => release.componentId === 'control-host')
      if (!host) throw new Error('confirmed production release is missing Control')
      const artifact = await exportNpmArtifact(registry, npmReleaseExportFile(host), join(task, 'preflight'))
      if (JSON.parse(await readFile(artifact, 'utf8')).productionConfirmation !== 1) throw new Error('confirmed Control does not support MAIN confirmation; publish and validate the upgraded Control in MAIN before production deployment')
      let promotedFeeds: ReleaseManifest[] = []
      if (config.artifacts.feeds?.length) {
        const feeds = await createPluginFeeds(config.artifacts.feeds, join(task, 'feed-cache'), {
          purpose: 'prod',
          registry: config.artifacts.registry,
          productionArchive,
        })
        const merged = await feeds.merge(captured.catalog)
        promotedFeeds = latestComponentReleases(eligibleCatalogReleases(merged, 'prod').filter(feeds.contains), compareReleaseVersions)
      }
      const selected = await selectEnvironmentReleases([...mainReleases, ...promotedFeeds], config.plugins)
      await retain(releasesFile, JSON.stringify(selected, null, 2) + '\n')
      const products = assertProductReleases(
        Object.fromEntries(Object.values(captured.catalog.combinations ?? {}).filter(item => item.product).map(item => [item.product!.role, item])),
        selected,
        { allowExternalFeeds: Boolean(config.artifacts.feeds?.length) },
      )
      await retain(`${releasesFile}.products.json`, JSON.stringify(products, null, 2) + '\n')
      const environment = join(task, 'environment.yaml')
      await retain(environment, yaml)
      const result = await deployYaml(action, environment, join(task, action))
      operation.result({ confirmationId: identity.id, action, ...(action === 'plan' ? {} : { ready: result.ready === true }) })
      return { ...result, action, confirmationId: identity.id, mainRunId: identity.main.runId, taskDirectory: task }
    })
  } finally { try { await telemetry.shutdown(); await journal.close() } finally { await unlock() } }
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseProductionArgs(process.argv.slice(2))
  try {
    const result = await deployProduction(resolve(parsed.file), parsed.archiveValue, resolve(parsed.taskDirectory), parsed.action)
    console.log(JSON.stringify(result))
    if (parsed.action !== 'plan' && !result.ready) process.exitCode = 4
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'production deployment failed' }))
    process.exitCode = 1
  }
}
