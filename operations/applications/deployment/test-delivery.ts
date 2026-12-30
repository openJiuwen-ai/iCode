// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertProductReleases, type ProductReleases } from '../../../engineering/release/contracts/product-release.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isDeepStrictEqual } from 'node:util'
import { lstat, readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { join, dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { dump } from 'js-yaml'
import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'
import { mainTaskJournal } from './src/main-task-journal.js'
import type { BusinessYaml } from './install/business/yaml-config.js'
import { assertTestInventory, checkedTestScope, disabledTestPlugins, selectTestEdition, testDeploymentYaml, testEditions, type TestEdition, type TestEditionScope } from './src/test-edition.js'
import { deployYaml, readFeedCredentialInputs } from './install/business/deploy.js'
import type { EnvironmentPlugins } from './contracts/environment-plugins.js'
import { resolveEnvironmentPlugins } from './src/environment-plugins.js'
import { selectEnvironmentReleases } from './src/environment-release-selection.js'
import { serverInstallationProfile } from './contracts/deployment-policy.js'
import { freezeEnvironmentValidation, preflightTestDevice, validateEnvironment } from './environment-validation.js'
import { deployMonitoring } from './monitoring/src/deploy.js'
import { verifyNodeMetrics } from './monitoring/src/verify.js'
import { formatArchivedResult } from '../../../engineering/release/release-feedback.js'
import { archivedCombination } from '../../../engineering/release/release-result.js'
import { publicationEnabled, publicationRepository } from '../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { assertFrozenReleaseMember } from '../../../engineering/release/src/release-combination.js'
import { checkedServerReleases, selectServerReleases, serverReleaseSelectionId } from '../../../engineering/release/src/server-release-selection.js'
import { releaseHost } from '../../../engineering/release/contracts/release-dependencies.js'
import { clientPlatformIds } from '../../../engineering/release/contracts/client-platform.js'
import { releaseComponentIds } from '../../../engineering/release/src/release-request.js'
import { createPluginFeeds } from '../../../engineering/release/src/plugin-feed.js'
import { eligibleCatalogReleases, fetchNpmReleaseCatalog, type NpmCatalogRevision } from '../../../engineering/release/src/npm-release-catalog.js'
import { npmRegistryArguments } from '../../../engineering/release/npm-registry-config.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import type { PluginRetirement } from '../../../engineering/release/contracts/plugin-retirement.js'
import { checkedPluginRetirements, declaredPluginRetirements } from '../../../engineering/release/src/plugin-retirement.js'

export const deliveryStages = ['publication', 'server', 'client', 'business'] as const
export type DeliveryStage = typeof deliveryStages[number]
export const deliveryModes = ['checked-source', 'all-latest'] as const
export type DeliveryMode = typeof deliveryModes[number]
type TestSelection = { catalogRevision: string; releases: ReleaseManifest[]; retirements?: PluginRetirement[]; products?: ProductReleases }
type Task = Awaited<ReturnType<typeof mainTaskJournal>>
type EditionInput = { scope: TestEditionScope; artifacts: BusinessYaml['artifacts']; feedCache?: string }

async function privateText(path: string) {
  if (!isAbsolute(path)) throw new Error('absolute private input required')
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.mode & 0o077) throw new Error('private regular input required')
  return readFile(path, 'utf8')
}
async function fixedFile(path: string, value: string) {
  try {
    if (await privateText(path) !== value) throw new Error('frozen delivery input changed')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const pending = `${path}.${randomUUID()}.tmp`
    await writeFile(pending, value, { flag: 'wx', mode: 0o600, flush: true })
    await rename(pending, path)
  }
}

export async function deliveryStage<T>(directory: string, source: string, stage: DeliveryStage, run: () => Promise<T>, mode: DeliveryMode = 'checked-source', edition: TestEdition = 'full') {
  const stages: readonly DeliveryStage[] = mode === 'all-latest' ? deliveryStages.slice(1) : deliveryStages
  if (!testEditions.includes(edition)) throw new Error('valid TEST edition required')
  if (!/^[a-f0-9]{40}$/.test(source) || !deliveryModes.includes(mode) || !stages.includes(stage)) throw new Error('fixed source and valid delivery mode and stage required')
  const journal = await mainTaskJournal(directory)
  const unlock = await acquireFileLock(join(directory, '.delivery.lock'))
  try {
    const binding = await journal.read<{ source: string; mode?: DeliveryMode; edition?: TestEdition }>('source')
    if (binding && binding.source !== source) throw new Error('delivery task belongs to another source')
    if (binding && (binding.mode ?? 'checked-source') !== mode) throw new Error('delivery task belongs to another mode')
    if (binding && (binding.edition ?? 'full') !== edition) throw new Error('delivery task belongs to another edition')
    if (!binding) await journal.save('source', { source, mode, edition })
    for (const previous of stages.slice(0, stages.indexOf(stage))) {
      if ((await journal.read<{ status: string }>(previous))?.status !== 'success') throw new Error(`delivery requires successful ${previous}`)
    }
    await journal.save(stage, { status: 'running' })
    try {
      const result = await run()
      await journal.save(stage, { status: 'success', result })
      return result
    } catch (error) {
      await journal.save(stage, { status: 'failure' })
      throw error
    }
  } finally { await unlock() }
}

export function publicationDeploymentReleases(members: Parameters<typeof assertFrozenReleaseMember>[1][], catalog: Record<string, Record<string, unknown>>) {
  return members.filter(member => !['platform', 'bootstrap'].includes(member.componentId)).map(member => {
    const release = catalog[member.componentId]?.[member.version] as ReleaseManifest | undefined
    if (!release) throw new Error(`publication member missing: ${member.componentId}`)
    assertFrozenReleaseMember(release, member)
    return release
  }).filter(release => ['server-runtime', 'server-deployment', 'control-cli'].includes(release.componentId)
    || release.hostApi === 'server-host-v1' || ['core', 'service', 'resource'].includes(releaseHost(release.hostApi) ?? ''))
}

async function freezeTestSelection(task: Task, mode: DeliveryMode, plugins: EnvironmentPlugins,
  read: () => Promise<{ catalog: NpmCatalogRevision['catalog']; releases: ReleaseManifest[]; products?: ProductReleases }>, input?: EditionInput) {
  const key = mode === 'all-latest' ? 'latest-selection' : 'checked-selection'
  const retained = await task.read<TestSelection>(key)
  if (retained) {
    if (!/^[a-f0-9]{64}$/.test(retained.catalogRevision)) throw new Error('invalid frozen TEST catalog revision')
    const releases = checkedServerReleases(retained.releases, input?.scope.edition === 'full')
    if (retained.retirements !== undefined) checkedPluginRetirements(retained.retirements, new Set(releases.map(item => item.componentId)))
    if (retained.products !== undefined) assertProductReleases(retained.products, releases, { allowExternalFeeds: input?.scope.edition === 'full' })
    return retained
  }
  const { catalog, releases: base, products } = await read()
  let selection: TestSelection
  if (input) {
    const { scope, artifacts, feedCache } = input
    let feed
    if (scope.edition === 'full') {
      if (!artifacts.feeds?.length || !feedCache) throw new Error('full TEST requires the signed feed and private cache')
      feed = await createPluginFeeds(artifacts.feeds, feedCache, { purpose: 'dev', registry: artifacts.registry })
    }
    const merged = feed ? await feed.merge(catalog) : catalog
    const signed = feed ? eligibleCatalogReleases(merged, 'test').filter(feed.contains) : []
    const selected = await selectTestEdition(base, plugins, scope, signed)
    const retirements = checkedPluginRetirements([...declaredPluginRetirements(new Set(releaseComponentIds)), ...selected.retirements],
      new Set(selected.releases.map(item => item.componentId)))
    selection = { catalogRevision: merged.revision, releases: selected.releases, retirements }
  } else {
    const releases = checkedServerReleases(await selectEnvironmentReleases(base, plugins, mode === 'all-latest'))
    selection = { catalogRevision: catalog.revision, releases, ...(mode === 'all-latest' ? { retirements: declaredPluginRetirements(new Set(releaseComponentIds)) } : {}) }
  }
  if (mode === 'checked-source') {
    const main = selection.releases.filter(item => item.npmArtifact)
    const checked = assertProductReleases(products, main)
    if (!checked.client || !checked.server) throw new Error('TEST publication receipt is missing application versions')
    if (main.length === selection.releases.length) selection.products = checked
  }
  await task.save(key, selection)
  return selection
}

export async function freezeLatestTestSelection(task: Task, plugins: EnvironmentPlugins,
  readCatalog: () => Promise<Pick<NpmCatalogRevision, 'catalog'> | undefined>, input?: EditionInput) {
  return freezeTestSelection(task, 'all-latest', plugins, async () => {
    const snapshot = await readCatalog()
    if (!snapshot) throw new Error('TEST publication catalog is unavailable')
    const { catalog } = snapshot
    const disabledComponents = input ? disabledTestPlugins(plugins).map(item => item.componentId) : resolveEnvironmentPlugins(plugins).disabledComponents
    const componentIds = releaseComponentIds.filter(id => !disabledComponents.includes(id) && (input || Object.hasOwn(catalog.releases, id)))
    const releases = selectServerReleases(catalog, { purpose: 'dev', componentIds: [...clientPlatformIds, 'server-deployment', ...componentIds] })
    return { catalog, releases }
  }, input)
}

async function checkedTestPublication(task: Task, source: string, registry: string) {
  const evidence = await task.read<{ directory: string }>('publication-evidence')
  if (!evidence) throw new Error('successful publication evidence missing')
  const publication = evidence.directory
  const run = JSON.parse(await readFile(join(publication, 'actions-run.json'), 'utf8'))
  const receipt = JSON.parse(await readFile(join(publication, 'receipt/release-result.json'), 'utf8'))
  const plan = JSON.parse(await readFile(join(publication, 'receipt/release-plan.json'), 'utf8'))
  if (run.path !== '.github/workflows/publish-release.yml' || run.event !== 'workflow_dispatch' || run.conclusion !== 'success'
    || !publicationEnabled || run.repository?.full_name !== publicationRepository) throw new Error('successful official publication required')
  formatArchivedResult(receipt, run.id, run.run_attempt, { commit: source, channel: 'test', scope: 'all' })
  if (receipt.npmRegistry !== registry || receipt.schemaVersion !== 1 || plan.sourceCommit !== source
    || plan.request.channel !== 'test' || plan.request.scope !== 'all' || plan.operationKey !== receipt.requested.operationKey) throw new Error('publication differs from fixed TEST input')
  return { receipt, plan }
}

async function dispatchTestPublication(source: string, dispatch: string, publication: string, recover: boolean) {
  const args = ['--import', 'tsx', 'engineering/release/dispatch-release.ts', '--ref', source, '--expected-commit', source,
    '--channel', 'test', '--scope', 'all', '--dispatch-id', dispatch, ...(recover ? ['--reuse-only'] : []), '--evidence-dir', publication]
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, args, { maxBuffer: 16 * 1024 * 1024, timeout: 7_500_000 })
    await fixedFile(join(publication, 'dispatch.log'), stdout + stderr)
  } catch (error) {
    throw new Error('TEST publication did not complete; inspect the original dispatch and private receipt', { cause: error })
  }
}

export async function publishTestSource(task: Task, source: string, registry: string, publish = dispatchTestPublication) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  const key = createHash('sha256').update(JSON.stringify([registry, source])).digest('hex')
  const root = await mainTaskJournal(join(dirname(task.directory), '.test-publications'))
  const shared = await mainTaskJournal(join(root.directory, key))
  const unlock = await acquireFileLock(join(shared.directory, '.publication.lock'))
  try {
    const previous = await task.read<{ directory: string }>('publication-evidence')
    if (previous) {
      await checkedTestPublication(task, source, registry)
      if (!await shared.read('publication-evidence')) await shared.save('publication-evidence', previous)
      return { reused: true }
    }
    const intent = await task.read<{ dispatch: string }>('publication-intent')
    const published = await shared.read<{ directory: string }>('publication-evidence')
    if (published && !intent) {
      await checkedTestPublication(shared, source, registry)
      await task.save('publication-evidence', published)
      return { reused: true }
    }
    const dispatch = intent?.dispatch ?? randomUUID()
    if (!intent) await task.save('publication-intent', { dispatch })
    const publication = join(shared.directory, `publication-${randomUUID()}`)
    await task.save('publication-attempt', { dispatch, directory: publication })
    await publish(source, dispatch, publication, !!intent)
    await task.save('publication-evidence', { directory: publication })
    await checkedTestPublication(task, source, registry)
    await shared.save('publication-evidence', { directory: publication })
    return { dispatch, reused: false }
  } finally { await unlock() }
}

async function preparedTestControlCli(server: string, releases: ReleaseManifest[]) {
  const compiled = JSON.parse(await privateText(join(server, 'prepared/compiled.json')))
  const executable = join(compiled.controlCli.prefix, 'node_modules/@icode-teams/component-control-cli/payload/icode-teams-control.js')
  if (createHash('sha256').update(await readFile(executable)).digest('hex') !== releases.find(item => item.componentId === 'control-cli')?.sha256) {
    throw new Error('TEST delivery requires the frozen published Control CLI')
  }
  return executable
}

export async function testDelivery(stage: DeliveryStage, inputFile: string, directory: string, source: string, mode: DeliveryMode = 'checked-source',
  edition?: TestEdition, scopeFile?: string) {
  if (!publicationEnabled && mode === 'checked-source') throw new Error('shared publication is disabled')
  if (edition !== undefined && !scopeFile || edition === undefined && scopeFile) throw new Error('explicit TEST edition and private scope must be supplied together')
  const inputText = await privateText(inputFile)
  const input = JSON.parse(inputText) as { deployment: string; validations: string[] }
  if (!input || Object.keys(input).sort().join() !== 'deployment,validations' || !Array.isArray(input.validations) || !input.validations.length
    || new Set(input.validations).size !== input.validations.length) throw new Error('deployment and explicit dedicated validation inputs required')
  const scope = scopeFile && edition ? checkedTestScope(JSON.parse(await privateText(scopeFile)), edition) : undefined
  const yaml = testDeploymentYaml(await privateText(input.deployment), scope)
  const validationInputs = await Promise.all(input.validations.map(async file => JSON.parse(await privateText(file))))
  if (validationInputs.some(config => !config.testClient?.nodeId || new URL(config.testClient.origin).origin !== new URL(yaml.access.url).origin
    || scope && config.device && config.device.nodeId !== config.testClient.nodeId
    || !config.clientRestartCommand || !config.businessCommand) || new Set(validationInputs.map(config => config.testClient.nodeId)).size !== validationInputs.length) {
    throw new Error('unique dedicated TEST devices, restart and business commands required')
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  return deliveryStage(directory, source, stage, async () => {
    await fixedFile(join(directory, 'input.json'), inputText)
    await fixedFile(join(directory, 'edition-scope.json'), JSON.stringify(scope ?? null))
    await fixedFile(join(directory, 'deployment-input.json'), JSON.stringify(yaml))
    if (scope?.edition === 'full') {
      const credentials = await readFeedCredentialInputs(yaml)
      await fixedFile(join(directory, 'feed-input.sha256'), createHash('sha256').update(JSON.stringify(credentials)).digest('hex'))
    }
    await fixedFile(join(directory, 'validation-inputs.json'), JSON.stringify(validationInputs))
    const task = await mainTaskJournal(directory)
    if (stage === 'publication') return publishTestSource(task, source, yaml.artifacts.registry)
    const publication = mode === 'checked-source' ? await checkedTestPublication(task, source, yaml.artifacts.registry) : undefined
    const server = join(directory, 'server'), environment = join(server, 'environment.yaml'), releasesFile = join(server, 'releases.json')
    let feedCache: string | undefined
    if (scope?.edition === 'full') {
      const root = await mainTaskJournal(join(dirname(directory), '.test-feed-cache'))
      const key = createHash('sha256').update(JSON.stringify([scope.repository, scope.scope, yaml.artifacts.feeds![0]!.registry])).digest('hex')
      feedCache = (await mainTaskJournal(join(root.directory, key))).directory
    }
    const editionInput = scope ? { scope, artifacts: yaml.artifacts, feedCache } : undefined
    const registryConfig = join(directory, 'registry.json')
    const validationSource = { testEdition: scope?.edition, testFeeds: scope?.edition === 'full' ? yaml.artifacts.feeds : undefined, testFeedCache: feedCache }
    const clientRetirementsFile = join(directory, 'client-retirements.json')
    if (stage === 'server') {
      await mkdir(server, { recursive: true, mode: 0o700 })
      const tokenFile = join(directory, 'registry-token')
      await fixedFile(tokenFile, yaml.artifacts.token)
      await fixedFile(registryConfig, JSON.stringify({ registry: yaml.artifacts.registry, tokenFile, cache: join(directory, 'npm-cache') }))
      const telemetry = setupTelemetry({ serviceName: 'test-delivery' })
      let selectionEvidence: { selectionId: string; catalogRevision: string } | undefined
      let serverRetirements: PluginRetirement[] | undefined
      try {
        const { registry } = await npmRegistryArguments(['--registry-config', registryConfig], telemetry.observe)
        const selection = publication ? await freezeTestSelection(task, mode, yaml.plugins, async () => {
          const { receipt, plan } = publication
          const captured = await fetchNpmReleaseCatalog(registry!, receipt.catalogVersion, { combinationIds: [receipt.combination.id] })
          if (!captured || captured.catalog.revision !== receipt.catalogRevision || !isDeepStrictEqual(captured.reference, receipt.catalogRef)) throw new Error('immutable publication catalog differs')
          const combination = archivedCombination(plan, receipt.combination, captured.catalog.withdrawn)
          if (!isDeepStrictEqual(combination, captured.catalog.combinations[combination.id])) throw new Error('publication combination is not archived')
          const releases = publicationDeploymentReleases(combination.members, captured.catalog.releases)
          return { releases, catalog: captured.catalog, products: receipt.installation?.products }
        }, editionInput) : await freezeLatestTestSelection(task, yaml.plugins, () => fetchNpmReleaseCatalog(registry!), editionInput)
        selectionEvidence = { selectionId: serverReleaseSelectionId(selection.releases), catalogRevision: selection.catalogRevision }
        if (selection.retirements !== undefined) {
          serverRetirements = selection.retirements.filter(item => item.host === 'service')
          await fixedFile(clientRetirementsFile, JSON.stringify(selection.retirements.filter(item => item.host === 'core')))
        }
        await fixedFile(releasesFile, JSON.stringify(selection.releases))
        await fixedFile(`${releasesFile}.products.json`, JSON.stringify(selection.products ?? {}))
        const { domains: _domains, bootstrap: _bootstrap, ...config } = yaml
        await fixedFile(environment, dump({ ...config, releasesFile,
          ...(mode === 'all-latest' ? { deployment: { strategy: 'latest', scope: 'server' } } : {}) }))
      } finally { await telemetry.shutdown() }
      for (const action of ['prepare', 'plan', 'apply', 'verify'] as const) {
        const result = await deployYaml(action, environment, join(server, action), undefined, serverRetirements, feedCache)
        if (action === 'prepare' && scope) {
          const releases = JSON.parse(await privateText(releasesFile))
          const retirements = JSON.parse(await privateText(clientRetirementsFile))
          const controlCli = await preparedTestControlCli(server, releases)
          await Promise.all(validationInputs.map(config => preflightTestDevice({ ...config, ...validationSource, controlCli, registryConfig }, releases, retirements)))
        }
        if (action === 'verify' && result.ready !== true) throw new Error('TEST server verification is incomplete')
        if (action === 'verify' && scope) assertTestInventory('server', JSON.parse(await privateText(releasesFile)), result.plugins)
      }
      await deployMonitoring({ target: yaml.server.ssh, environment: serverInstallationProfile(yaml.environment, yaml.purpose), grafana: true, verifyOnly: false, dryRun: false })
      const selection = JSON.parse(await privateText(join(server, 'apply/selection.json')))
      if (!/^[a-f0-9]{64}$/.test(selection.previewId)) throw new Error('original server deployment receipt missing')
      return { edition: edition ?? 'full', deploymentId: selection.previewId, ...selectionEvidence }
    }
    const selection = JSON.parse(await privateText(join(server, 'apply/selection.json')))
    let retirementFile: string | undefined
    const frozenSelection = await task.read<TestSelection>(mode === 'all-latest' ? 'latest-selection' : 'checked-selection')
    if (!frozenSelection || JSON.stringify(frozenSelection.releases) !== await privateText(releasesFile)
      || JSON.stringify(frozenSelection.products ?? {}) !== await privateText(`${releasesFile}.products.json`)) throw new Error('frozen TEST catalog selection is missing or changed')
    if (frozenSelection.retirements !== undefined) {
      const expected = JSON.stringify(frozenSelection.retirements.filter(item => item.host === 'core'))
      if (await privateText(clientRetirementsFile) !== expected) throw new Error('frozen TEST client retirements differ')
      retirementFile = clientRetirementsFile
    }
    const controlCli = await preparedTestControlCli(server, frozenSelection.releases)
    const results = []
    const outcomes = await Promise.allSettled(validationInputs.map(async (config, index) => {
      const device = join(directory, `device-${index}`)
      await mkdir(device, { recursive: true, mode: 0o700 })
      const configFile = join(device, 'config.json')
      await fixedFile(configFile, JSON.stringify({ ...config, ...validationSource, controlCli, registryConfig }))
      const frozen = await freezeEnvironmentValidation(releasesFile, configFile, selection.previewId, join(device, 'inventory'))
      const validated = await validateEnvironment(stage, frozen.releasesFile, configFile, selection.previewId, join(device, stage), retirementFile)
      if (stage === 'client') await verifyNodeMetrics({ target: yaml.server.ssh, profile: serverInstallationProfile(yaml.environment, yaml.purpose), nodeId: config.testClient.nodeId, components: ['client-core', 'client-daemon'] })
      return validated
    }))
    for (const outcome of outcomes) if (outcome.status === 'fulfilled') results.push(outcome.value)
    if (outcomes.some(outcome => outcome.status === 'rejected')) throw new AggregateError(outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason), 'dedicated TEST validation incomplete; inspect original device journals')
    return results
  }, mode, edition ?? 'full')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [stage, input, directory, source, mode, edition, scope, ...extra] = process.argv.slice(2)
  if (!input || !directory || !source || extra.length) throw new Error('usage: test-delivery.ts publication|server|client|business PRIVATE_INPUT TASK_DIRECTORY SOURCE_SHA [checked-source|all-latest] [full|oss PRIVATE_EDITION_SCOPE]')
  console.log(JSON.stringify(await testDelivery(stage as DeliveryStage, input, directory, source, mode as DeliveryMode | undefined, edition as TestEdition | undefined, scope)))
}
