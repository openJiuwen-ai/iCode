// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertArchivedServerReleases, serverReleaseSelectionId } from '../../../../../engineering/release/src/server-release-selection.js'
import { atomicWrite } from '../../../../../framework/shared/atomic-file/atomic-file.js'
import { endChildStdin } from '../../../../../framework/shared/shutdown/child-stdin.js'
import { mainTaskJournal } from '../../src/main-task-journal.js'
import { mainPreflightReleases, preflightMainEnvironment } from '../../src/main-targets.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { assertServerDeploymentRelease, readServerDeployment, unpackServerDeployment } from '../../../../../engineering/release/src/server-deployment.js'
import { assertServerInstallationSet, assertServerRuntimeRelease, assertServerRuntimeSet } from '../../../../../engineering/release/src/server-runtime.js'
import { checkedDeploymentPolicy, serverInstallationProfile } from '../../contracts/deployment-policy.js'
import { candidateCatalog } from '../../src/candidate-admission.js'
import { fetchCandidateCatalog } from '../../src/candidate-catalog.js'
import { checkedMainCandidate, assertCandidateRelease, assertCurrentMainCandidate } from '../../../../../engineering/release/src/main-candidate.js'
import { spawn } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { checkedBusinessSpec, checkBusinessPluginPlatforms, checkBusinessStorageContent, checkBusinessStorageSecrets, renderBusinessIngress, stackValues, type BusinessDeploymentSpec } from './spec.js'
import type { RemoteBusinessInput } from './remote.js'
import { npmRegistryArguments } from '../../../../../engineering/release/npm-registry-config.js'
import { fetchNpmReleaseCatalog, type CatalogSelection } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { createPluginFeeds } from '../../../../../engineering/release/src/plugin-feed.js'
import { normalizePluginFeeds, pluginPackageName } from '../../../../../engineering/release/src/private-plugins.js'
import { exportNpmArtifact, npmReleaseExportFile } from '../../../../../engineering/release/src/npm-artifact-export.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { deploymentJournal } from './deployment-journal.js'
import { replaceEnv, serverInstallationDerivedKeys } from '../server/env-file.js'
import { businessDatabaseTarget, checkedStackDatabaseUrl, rejectLegacyAnalyticsDatabase } from '../server/database-url.js'
import { verifyMetricsExposure } from './metrics-exposure.js'

export async function captureBusinessPublication(
  read: (selection: CatalogSelection) => ReturnType<typeof fetchNpmReleaseCatalog>,
  selection: CatalogSelection, installationVersion: string,
) {
  const first = await read(selection)
  if (!first) throw new Error('business publication catalog is unavailable')
  const installation = first.catalog.releases['server-install']?.[installationVersion] as ReleaseManifest | undefined
  if (!installation?.serverInstallation) throw new Error('release action required: server installation requires the v2 runtime contract')
  const current = await read({ ...selection, releases: [...selection.releases ?? [],
    { componentId: 'server-install', version: installationVersion }, { componentId: 'server-runtime', version: installation.serverInstallation.runtime.version }] })
  if (!current || !isDeepStrictEqual(installation, current.catalog.releases['server-install']?.[installationVersion])) throw new Error('server installation identity changed while capturing runtime')
  return current
}

export async function retainArchivedServerSelection(task: Awaited<ReturnType<typeof mainTaskJournal>>, result: { previewId: string; previousPreviewId?: string }) {
  const previous = await task.read<{ previewId: string; previousPreviewId?: string }>('selection')
  if (previous && previous.previewId !== result.previewId) {
    if (previous.previewId !== result.previousPreviewId) throw new Error('archived successor differs from the original retained selection')
    const name = `selection-${previous.previewId}`
    const archived = await task.read(name)
    if (archived && !isDeepStrictEqual(archived, previous)) throw new Error('archived predecessor binding differs from its retained history')
    if (!archived) await task.save(name, previous)
  }
  await task.save('selection', previous?.previewId === result.previewId && previous.previousPreviewId ? { ...result, previousPreviewId: previous.previousPreviewId } : result)
}

async function privateRead(file: string): Promise<string> {
  const info = await lstat(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error(`private regular file required: ${file}`)
  const source = await readFile(file, 'utf8')
  if (!source.trim() || source.includes('\0')) throw new Error(`empty or invalid private file: ${file}`)
  return source
}

export async function command(program: string, args: string[], input?: string): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    let failure: Error | undefined
    child.stdout.on('data', value => { stdout += value })
    child.stderr.on('data', value => { stderr += value })
    child.once('error', error => { failure ??= error })
    child.once('close', code => failure ? reject(failure) : code === 0 ? accept(stdout) : reject(new Error(`${program} failed (${code}): ${stderr.slice(-4000)}`)))
    endChildStdin(child.stdin, input, {
      ignoreEpipe: false,
      onError: error => {
        failure ??= error
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      },
    })
  })
}

export async function prepareBusinessTool(directory: string) {
  const bundle = join(directory, 'business-remote.cjs')
  try { const info = await lstat(bundle); if (!info.isFile() || info.mode & 0o077) throw new Error('private prepared remote adapter required') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const pending = `${bundle}.pending`
    try {
      await build({ entryPoints: [fileURLToPath(new URL('./remote.ts', import.meta.url))], outfile: pending, bundle: true, platform: 'node', target: 'node22', format: 'cjs', logLevel: 'silent' })
      await chmod(pending, 0o600)
      await rename(pending, bundle)
    } finally { await rm(pending, { force: true }) }
  }
  return bundle
}

export interface BusinessApplyCallbacks {
  remote(step: RemoteBusinessInput['action']): Promise<any>
  installHost(mode: 'dry-run' | 'apply'): Promise<void>
  checkPluginPlatforms(): void
}

export async function executeBusinessApply(
  spec: BusinessDeploymentSpec,
  plan: { server: 'install' | 'retain' },
  hasRetirements: boolean,
  callbacks: BusinessApplyCallbacks,
) {
  if (plan.server !== 'retain' && spec.deployment?.disablePlanId) {
    await callbacks.remote('disable-plugins')
    delete spec.deployment.disablePlanId
  }
  await callbacks.remote('prepare')
  if (plan.server !== 'retain') {
    await callbacks.installHost('dry-run')
    await callbacks.installHost('apply')
  }
  await callbacks.remote('ingress')
  if (hasRetirements) await callbacks.remote('retirements')
  if (spec.deployment && !spec.deployment.planId && (plan.server !== 'retain' || hasRetirements)) {
    const selected = await callbacks.remote('selection')
    spec.plugins = selected.plugins; spec.deployment.planId = selected.previewId; spec.deployment.disablePlanId = selected.disablePreviewId
    callbacks.checkPluginPlatforms()
  }
  if (spec.deployment?.disablePlanId) {
    await callbacks.remote('disable-plugins')
    delete spec.deployment.disablePlanId
    const selected = await callbacks.remote('selection')
    if (selected.disablePreviewId) throw new Error('plugin disable is not verified; later deployment remains blocked')
    spec.plugins = selected.plugins; spec.deployment.planId = selected.previewId
  }
  if (spec.migrations?.length) await callbacks.remote('migrate')
  await callbacks.remote('plugins')
}

export async function deployBusiness(action: 'plan' | 'apply' | 'verify', specFile: string, output: string, resumePreviewIds?: RemoteBusinessInput['resumePreviewIds'], testFeedCache?: string) {
  const spec = checkedBusinessSpec(JSON.parse(await privateRead(resolve(specFile))))
  await mkdir(output, { recursive: true, mode: 0o700 })
  await chmod(output, 0o700)
  const journal = deploymentJournal(join(output, 'operations'))
  const telemetry = setupTelemetry({ serviceName: 'business-deployer', record: record => journal.record(record) })
  let staging: string | undefined
  let workFailure: unknown
  const local = await mkdtemp(join(tmpdir(), 'icode-business-'))
  try {
    return await telemetry.observe.run('business.deploy', { instance: spec.instance, action, version: spec.release }, async operation => {
      let stack = await privateRead(spec.stackEnvFile)
      let values = stackValues(stack)
      rejectLegacyAnalyticsDatabase(values)
      if (values.ICODE_DEPLOYMENT_ENVIRONMENT !== spec.environment) throw new Error('stack environment differs from business specification')
      if (!values.ICODE_ADMIN_USERNAME || !values.ICODE_ADMIN_PASSWORD) throw new Error('business verification requires the configured administrator authentication')
      let objectStorage: string | undefined
      if (spec.objectStorage) {
        if (values.ICODE_OBJECT_STORAGE_CONFIG_FILE !== spec.objectStorage.target) throw new Error('stack object storage path differs from generated specification')
        if ((values.ICODE_OBJECT_STORAGE_KEYS_DIRECTORY || undefined) !== spec.objectStorage.keysDirectory) throw new Error('stack object storage key directory differs from generated specification')
        objectStorage = await privateRead(spec.objectStorage.source)
        checkBusinessStorageContent(spec.objectStorage, objectStorage)
      } else if (values.ICODE_OBJECT_STORAGE_CONFIG_FILE) throw new Error('stack object storage file has no declared generated configuration')
      const connection = checkedStackDatabaseUrl((await privateRead(spec.database.connectionFile)).trim())
      const target = businessDatabaseTarget(connection.href, spec.database.name)
      if (values.ICODE_DATABASE_URL || values.ICODE_DATABASE_URL_FILE) throw new Error('declare database connection in the business specification only')
      stack = replaceEnv(stack, target.protocol === 'mysql:' || target.protocol === 'sqlite:'
        ? { ICODE_DATABASE_URL: target.href, ICODE_PG_URL: '', ICODE_PG_URL_FILE: '' }
        : { ICODE_PG_URL: target.href, ICODE_PG_URL_FILE: '' })
      values = stackValues(stack)
      const registry = (await npmRegistryArguments(['--registry-config', spec.registryConfigFile], telemetry.observe)).registry!
      if (values.ICODE_NPM_REGISTRY !== registry.registry) throw new Error('runtime and installation registry identities differ')
      const candidateContent = spec.candidate ? await privateRead(spec.candidate.source) : undefined
      const candidate = candidateContent ? checkedMainCandidate(JSON.parse(candidateContent)) : undefined
      if (candidate) assertCurrentMainCandidate(candidate)
      const feedSecretEntry = values.ICODE_PLUGIN_FEED_FILE
        ? spec.secrets.find(secret => secret.target === values.ICODE_PLUGIN_FEED_FILE)
        : undefined
      const configuredFeeds = feedSecretEntry
        ? normalizePluginFeeds(JSON.parse(await privateRead(feedSecretEntry.source)))
        : []
      const secretSourceByTarget = new Map(spec.secrets.map(secret => [secret.target, secret.source]))
      const localConfiguredFeeds = configuredFeeds.map(feed => ({
        ...feed,
        publicKeyFile: secretSourceByTarget.get(feed.publicKeyFile) ?? feed.publicKeyFile,
        ...(feed.promotionPublicKeyFile !== undefined
          ? { promotionPublicKeyFile: secretSourceByTarget.get(feed.promotionPublicKeyFile) ?? feed.promotionPublicKeyFile }
          : {}),
        tokenFile: secretSourceByTarget.get(feed.tokenFile) ?? feed.tokenFile,
      }))
      const feedScopes = new Set(configuredFeeds.map(feed => pluginPackageName(feed)))
      const isConfiguredFeedRelease = (item: ReleaseManifest) =>
        item.npmArtifact === undefined && typeof item.publisher === 'string' && feedScopes.has(item.publisher)
      const catalogUpdate = candidate?.combination.scope === 'catalog' || Boolean(spec.releases && !spec.releases.some(item => item.componentId === 'server-install'))
      const selection: CatalogSelection = spec.releases ? { includeCurrent: false, releases: spec.releases.filter(item => !isConfiguredFeedRelease(item)).map(({ componentId, version }) => ({ componentId, version })) } : candidate ? { mainCandidateIds: [candidate.id], promotionIds: [candidate.id] }
        : { releases: [{ componentId: 'server-install', version: spec.release }, { componentId: 'control-cli', version: spec.controlCli.version }, ...spec.plugins] }
      const catalog = candidate
        ? await (catalogUpdate ? fetchCandidateCatalog(registry, candidate) : captureBusinessPublication(selected => fetchCandidateCatalog(registry, candidate, selected), {}, spec.release))
        : catalogUpdate
          ? await fetchNpmReleaseCatalog(registry, undefined, selection)
          : await captureBusinessPublication(selected => fetchNpmReleaseCatalog(registry, undefined, selected), selection, spec.release)
      if (!catalog) throw new Error('business publication catalog is unavailable')
      const effectiveCatalog = localConfiguredFeeds.length
        ? await (await createPluginFeeds(localConfiguredFeeds, testFeedCache ?? join(local, 'feed-cache'), {
            purpose: spec.purpose ?? (spec.environment === 'test' ? 'dev' : 'prod'),
            registry: registry.registry,
            ...(spec.productionArchive ? { productionArchive: spec.productionArchive } : {}),
          })).merge(catalog.catalog)
        : catalog.catalog
      if (spec.releases) {
        assertArchivedServerReleases(spec.releases, effectiveCatalog, (spec.purpose === 'dev' || spec.purpose === 'prod') && localConfiguredFeeds.length > 0)
        if (spec.releases.some(item => !isConfiguredFeedRelease(item) && item.npmArtifact?.registry !== registry.registry) || spec.purpose === 'main' && spec.releases.some(item => item.version.includes('-'))) throw new Error('archived releases belong to another registry or MAIN version channel')
        if (spec.purpose === 'main') for (const release of spec.releases) {
          if (isConfiguredFeedRelease(release)) continue
          await command('git', ['merge-base', '--is-ancestor', release.source!.commit, 'origin/main'])
        }
      }
      if (candidate) {
        if (catalogUpdate) assertServerRuntimeSet(candidate.components.map(item => item.release))
        else assertServerInstallationSet(candidate.components.map(item => item.release))
        if (candidate.id !== spec.candidate!.id || values.ICODE_INSTANCE_PURPOSE !== spec.purpose || values.ICODE_MAIN_CANDIDATE_FILE !== `/run/icode-instance/${candidate.id}.json`) throw new Error('main stack candidate identity differs')
        candidateCatalog(candidate, catalog.catalog, spec.environment === 'prod' ? 'prod' : 'main')
        checkedDeploymentPolicy(spec.environment, { purpose: spec.purpose!, candidateFile: spec.candidate!.source, ...(values.ICODE_MAIN_VALIDATION_NODE_IDS ? { mainValidationNodeIds: values.ICODE_MAIN_VALIDATION_NODE_IDS.split(',') } : {}), ...(values.ICODE_MAIN_SIDE_VALIDATION_NODE_IDS ? { mainSideValidationNodeIds: values.ICODE_MAIN_SIDE_VALIDATION_NODE_IDS.split(',') } : {}) })
        if (spec.purpose === 'main' && !values.ICODE_MAIN_VALIDATION_NODE_IDS) throw new Error('main server deployment requires fixed mainValidationNodeIds')
      } else if (values.ICODE_MAIN_CANDIDATE_FILE || values.ICODE_INSTANCE_PURPOSE === 'prod' && !spec.productionArchive || values.ICODE_INSTANCE_PURPOSE === 'main' && !spec.releases) throw new Error('main stack requires a candidate')
      if (spec.productionArchive && (values.ICODE_PRODUCTION_ARCHIVE !== spec.productionArchive || !catalog.catalog.productionConfirmation)) throw new Error('production stack requires its exact MAIN confirmation')
      const materials = catalogUpdate ? (spec.releases ?? candidate!.components.map(item => item.release)).find(item => item.componentId === 'server-deployment') : undefined
      if (catalogUpdate) assertServerDeploymentRelease(materials!)
      const release = materials ?? catalog.catalog.releases['server-install']?.[spec.release] as ReleaseManifest | undefined
      if (!release?.npmArtifact || (catalog.catalog.withdrawn ?? []).some(item => item.componentId === release.componentId && item.version === release.version && item.channel === spec.environment)) throw new Error('declared server materials or installation are missing or withdrawn')
      const installation = release.serverInstallation
      if (!catalogUpdate && !installation) throw new Error('release action required: server installation requires the v2 runtime contract')
      const runtime = catalogUpdate ? (spec.releases ?? candidate!.components.map(item => item.release)).find(item => item.componentId === 'server-runtime')
        : catalog.catalog.releases['server-runtime']?.[installation!.runtime.version] as ReleaseManifest | undefined
      if (!runtime?.npmArtifact || installation && runtime.sha256 !== installation.runtime.sha256 || catalog.catalog.withdrawn?.some(item => item.componentId === 'server-runtime' && item.version === runtime.version && item.channel === spec.environment)) throw new Error('server runtime is missing, withdrawn or differs from installation')
      assertServerRuntimeRelease(runtime)
      if (spec.environment === 'prod' && !candidate && !catalog.catalog.productionConfirmation) throw new Error('prod installation requires an admitted release')
      if (candidate) {
        assertCandidateRelease(candidate, release)
        assertCandidateRelease(candidate, catalog.catalog.releases['control-cli']?.[spec.controlCli.version] as ReleaseManifest)
      }
      for (const plugin of spec.plugins) if (candidate) assertCandidateRelease(candidate, catalog.catalog.releases[plugin.componentId]?.[plugin.version] as ReleaseManifest)
      const expectedOrigin = `https://${spec.ingress.hostname}${spec.ingress.port === 443 ? '' : `:${spec.ingress.port}`}`
      if (values.ICODE_ARTIFACT_ARCHIVE_ORIGIN !== expectedOrigin) throw new Error('Control artifact origin differs from the configured HTTPS ingress')
      const secrets = await Promise.all(spec.secrets.map(async secret => ({ target: secret.target, content: await privateRead(secret.source) })))
      const runtimeFiles = await Promise.all((spec.runtime?.seeds ?? []).map(async seed => ({ componentId: seed.componentId, path: seed.path, content: await privateRead(seed.source) })))
      const migrationPrograms = await Promise.all((spec.migrations ?? []).map(async migration => ({ componentId: migration.componentId, content: await privateRead(migration.source) })))
      checkBusinessStorageSecrets(spec, objectStorage, secrets)
      const required = [
        'ICODE_NPM_TOKEN_FILE',
        'ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE',
        ...(values.ICODE_PLUGIN_SECRETS_FILE ? ['ICODE_PLUGIN_SECRETS_FILE'] : []),
        ...(values.ICODE_PLUGIN_FEED_FILE ? ['ICODE_PLUGIN_FEED_FILE'] : []),
      ]
      for (const key of required) if (!secrets.some(secret => secret.target === values[key])) throw new Error(`business specification does not supply ${key}`)
      if (values.ICODE_PLUGIN_FEED_KEYS_DIRECTORY) {
        for (const feed of configuredFeeds) {
          for (const file of [feed.publicKeyFile, ...(feed.promotionPublicKeyFile !== undefined ? [feed.promotionPublicKeyFile] : []), feed.tokenFile]) {
            if (!file.startsWith(`${values.ICODE_PLUGIN_FEED_KEYS_DIRECTORY}/`) || file.slice(values.ICODE_PLUGIN_FEED_KEYS_DIRECTORY.length + 1).includes('/')) {
              throw new Error('plugin feed credential file must reside inside ICODE_PLUGIN_FEED_KEYS_DIRECTORY')
            }
            if (!secrets.some(secret => secret.target === file)) {
              throw new Error(`business specification does not supply plugin feed credential file: ${file}`)
            }
          }
        }
      }
      const key = secrets.find(secret => secret.target === values.ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY_FILE)!.content.trim()
      const nginx = spec.ingress.external ? '' : renderBusinessIngress(spec, values, key)
      const manifest = JSON.parse(await readFile(join(spec.controlCli.prefix, 'node_modules/@icode-teams/component-control-cli/package.json'), 'utf8'))
      if (manifest.name !== '@icode-teams/component-control-cli' || manifest.version !== spec.controlCli.version || manifest.bin?.['icode-teams-control'] !== 'payload/icode-teams-control.js') throw new Error('installed Control CLI does not match its exact published identity')
      const cli = join(spec.controlCli.prefix, 'node_modules/@icode-teams/component-control-cli/payload/icode-teams-control.js')
      const cliRelease = (spec.releases ?? candidate?.components.map(item => item.release) ?? Object.values(catalog.catalog.releases['control-cli'] ?? {}) as ReleaseManifest[]).find(item => item.componentId === 'control-cli' && item.version === spec.controlCli.version)
      if (!cliRelease || createHash('sha256').update(await readFile(cli)).digest('hex') !== cliRelease.sha256) throw new Error('prepared Control CLI payload differs from the archived release')
      const bundle = await prepareBusinessTool(dirname(resolve(specFile)))
      const created = await command('ssh', ['-o', 'BatchMode=yes', spec.target, 'mktemp -d /tmp/icode-business.XXXXXXXX'])
      staging = created.trim()
      if (!/^\/tmp\/icode-business\.[A-Za-z0-9]{8}$/.test(staging)) throw new Error('invalid remote business staging directory')
      await command('scp', ['-q', '-o', 'BatchMode=yes', bundle, `${spec.target}:${staging}/business-remote.cjs`])
      await command('scp', ['-q', '-o', 'BatchMode=yes', cli, `${spec.target}:${staging}/control-cli.js`])
      await command('ssh', [spec.target, `printf '%s' '{"type":"module"}' > '${staging}/package.json'`])
      const hosts = catalogUpdate ? (['control', 'business'] as const).map(role => ({ role, release: (spec.releases ?? candidate!.components.map(item => item.release)).find(item => item.componentId === `${role}-host`)! })) : []
      const input: RemoteBusinessInput = { action: 'plan', spec, stack, infrastructure: { runtime: { version: runtime.version, sha256: runtime.sha256 }, ...(catalogUpdate ? { materials: { version: release.version, sha256: release.sha256 }, hosts: Object.fromEntries(hosts.map(({ role, release }) => [role, { version: release.version, sha256: release.sha256 }])) } : { installation: { version: release.version, sha256: release.sha256, materialsSha256: installation!.materialsSha256 } }) }, databaseConnection: connection.href, secrets, nginx, staging, ...(objectStorage === undefined ? {} : { objectStorage }), ...(candidateContent ? { candidateContent } : {}) }
      input.runtimeFiles = runtimeFiles
      input.migrationPrograms = migrationPrograms
      const selectionId = spec.releases ? serverReleaseSelectionId(spec.releases) : candidate?.id
      const task = selectionId ? await mainTaskJournal(join(dirname(resolve(specFile)), 'tasks', selectionId)) : undefined
      const binding = { ...(spec.products ? { products: spec.products } : {}), candidateId: selectionId, instance: spec.instance, target: spec.target, configurationSha256: createHash('sha256').update(JSON.stringify({ release: spec.release, values: Object.entries(values).filter(([key]) => !serverInstallationDerivedKeys.has(key)).sort(([a], [b]) => a.localeCompare(b)) })).digest('hex') }
      const previousBinding = await task?.read<typeof binding>('binding')
      if (previousBinding && !isDeepStrictEqual(previousBinding, binding)) throw new Error('deployment task configuration differs from its original binding')
      if (task && !previousBinding) await task.save('binding', binding)
      input.resumePreviewIds = resumePreviewIds
      const remote = async (step: RemoteBusinessInput['action']) => {
        const source = await command('ssh', ['-o', 'BatchMode=yes', spec.target, `NODE_OPTIONS=--use-openssl-ca ICODE_TEAMS_CONTROL_CONFIG='${staging}/control.json' node '${staging}/business-remote.cjs'`], JSON.stringify({ ...input, action: step }))
        const result = JSON.parse(source)
        await (await mainTaskJournal(output)).save(step, result)
        if (task && step === 'selection' && spec.releases && !result.disablePreviewId) await retainArchivedServerSelection(task, result)
        else if (task && ['selection', 'disable-selection', 'plugins', 'disable-plugins', 'verify'].includes(step)) await task.save(step === 'selection' && result.disablePreviewId ? 'disable-selection' : step, result)
        operation.event(`business.deploy.${step}`, { instance: spec.instance, version: spec.release })
        return result
      }
      if (spec.releases) input.targets = spec.releases.filter(item => item.hostApi === 'server-host-v1' || ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(item.hostApi)).map(({ componentId, version }) => ({ componentId, version }))
      const plan = action !== 'verify' ? await remote('plan') : undefined
      if (candidate && spec.deployment) {
        if (catalogUpdate && plan?.initialized === false) throw new Error('catalog update requires an initialized v2 installation; use the explicit full installer route')
        const actual = plan?.initialized === false ? { overview: { components: [] }, clients: [] } : await remote('inspect')
        if (actual.installation?.transactions.length) throw new Error(`original server installation requires recovery before deployment: ${actual.installation.transactions.map((item: { transaction: string; phase: string }) => `${item.transaction}/${item.phase}`).join(',')}`)
        if (catalogUpdate && !actual.overview.deploymentCapabilities?.catalogDeployment) throw new Error('installed Control cannot consume the catalog/materials contract; complete a supported published Control Host transition before selecting this catalog')
        if (plan?.initialized !== false && (spec.deployment.defaultPlugins !== undefined && !actual.overview.deploymentCapabilities?.environmentPlugins
          || Object.keys(spec.deployment.settings).length && !actual.overview.deploymentCapabilities?.runtimeConfiguration)) throw new Error('installed Control cannot execute the environment policy; upgrade its published Host before deploying this candidate')
        const installedReferences = ((actual.overview.components ?? []) as Array<{ id: string; version?: string; installation?: { version?: string; artifactSha256?: string } }>)
          .filter(item => item.version && item.installation?.artifactSha256)
          .map(item => ({ componentId: item.id, version: item.version! }))
        const installedCatalog = installedReferences.length ? await fetchCandidateCatalog(registry, candidate, { includeCurrent: false, releases: installedReferences }) : undefined
        const installedReleases = installedCatalog ? Object.values(installedCatalog.catalog.releases).flatMap(versions => Object.values(versions) as ReleaseManifest[]) : []
        const checked = await preflightMainEnvironment({ candidate, policy: { defaults: spec.deployment.defaultPlugins ?? [], disabled: spec.deployment.disabledPlugins ?? [], config: {} },
          releases: mainPreflightReleases(catalog.catalog.releases as Record<string, Record<string, ReleaseManifest>>, installedReleases, installedCatalog?.catalog.withdrawn ?? [], spec.environment), catalogRevision: catalog.catalog.revision,
          server: actual.overview.components, ...(plan?.initialized === false ? {} : { validationNodeIds: values.ICODE_MAIN_VALIDATION_NODE_IDS?.split(',') }), clients: [] })
        input.targets = checked.targets
        await (await mainTaskJournal(output)).save('target-preflight', checked)
        const retained = await task?.read<{ previewId: string; targets: typeof checked.targets; plugins: typeof spec.plugins }>('selection')
        if (retained) {
          if (!isDeepStrictEqual(retained.targets, checked.targets)) throw new Error('MAIN target set changed; recover the original deployment before creating another task')
          spec.plugins = retained.plugins; spec.deployment.planId = retained.previewId
          await (await mainTaskJournal(output)).save('selection', retained)
        }
      }
      const retirements = candidate?.retirements ?? spec.testRetirements
      const hasRetirements = Boolean(retirements?.some(item => item.host === 'service'))
      if (spec.releases) {
        const retained = await task?.read<{ previewId: string; plugins: typeof spec.plugins; targets: typeof input.targets }>('selection')
        if (retained) {
          if (!isDeepStrictEqual(retained.targets, input.targets)) throw new Error('frozen server targets changed')
          spec.plugins = retained.plugins; spec.deployment!.planId = retained.previewId
          if (resumePreviewIds?.server && action !== 'verify') {
            const recovered = await remote('selection')
            spec.plugins = recovered.plugins; spec.deployment!.planId = recovered.previewId
          } else await (await mainTaskJournal(output)).save('selection', retained)
        }
      }
      if (hasRetirements && plan) {
        const retained = spec.testRetirements ? await task?.read<NonNullable<RemoteBusinessInput['retirementBaseline']>>('retirement-baseline') : undefined
        input.retirementBaseline = retained ?? (await remote('retirement-plan')).targets
        if (spec.testRetirements && !retained) await task!.save('retirement-baseline', input.retirementBaseline)
      }
      if (spec.deployment && !spec.deployment.planId && action !== 'verify' && plan?.server === 'retain' && !hasRetirements) {
        const selected = await remote('selection')
        spec.plugins = selected.plugins
        spec.deployment.planId = selected.previewId; spec.deployment.disablePlanId = selected.disablePreviewId
      }
      if (plan?.server !== 'retain' && action !== 'verify' && spec.deployment?.disabledPlugins?.length && !candidate) {
        spec.deployment.disablePlanId = (await remote('disable-selection')).disablePreviewId
      }
      if (plan) {
        checkBusinessPluginPlatforms(spec, effectiveCatalog.releases as Record<string, Record<string, ReleaseManifest>>, plan.platform)
        for (const target of spec.plugins) if (effectiveCatalog.withdrawn?.some(item => item.componentId === target.componentId && item.version === target.version && item.channel === spec.environment)) throw new Error(`selected business plugin is withdrawn: ${target.componentId}`)
      }
      if (action === 'plan') return { ...plan, ...(hasRetirements ? { retirements, retirementTargets: input.retirementBaseline, selectionDeferredUntilRetirement: true } : {}), ...(spec.deployment ? { selection: { strategy: spec.deployment.strategy, previewId: spec.deployment.planId, disablePreviewId: spec.deployment.disablePlanId, selectionDeferredUntilDisable: Boolean(spec.deployment.disablePlanId), plugins: spec.plugins, disabled: spec.deployment.disabled } } : {}) }
      let installArgs: string[] = []
      if (action === 'apply' && plan!.server !== 'retain') {
        const retainMaterials = catalogUpdate && spec.releases && plan!.infrastructure?.materials.action === 'retain'
        const materialsManifest = join(local, 'retained-materials.manifest.json')
        let packageFile: string | undefined
        if (retainMaterials) {
          await writeFile(materialsManifest, JSON.stringify(release), { mode: 0o600, flush: true })
        } else {
          const file = await exportNpmArtifact(registry, { npmArtifact: release.npmArtifact, filename: release.artifact, sha256: release.sha256, size: release.size! }, join(local, 'exports'))
          packageFile = join(local, release.artifact)
          await writeFile(packageFile, await readFile(file), { mode: 0o600 })
          await writeFile(`${packageFile}.manifest.json`, JSON.stringify(release), { mode: 0o600 })
          if (catalogUpdate) {
            const checkedMaterials = join(local, 'checked-materials')
            await mkdir(checkedMaterials)
            unpackServerDeployment(packageFile, checkedMaterials)
            await readServerDeployment(checkedMaterials, release.version)
          }
        }
        const config = join(local, 'stack.env'); await writeFile(config, stack, { mode: 0o600 })
        const installer = fileURLToPath(new URL('../server/deploy-server-stack.sh', import.meta.url))
        installArgs = [installer, '--target', spec.target, ...(retainMaterials ? ['--retain-materials', materialsManifest] : ['--package', packageFile!]), '--release', spec.release, '--environment', serverInstallationProfile(spec.environment, spec.purpose), '--config', config]
        if (catalogUpdate) {
          for (const { role, release: host } of hosts.filter(({ role }) => plan!.infrastructure.hosts[role].action === 'install')) {
            const file = await exportNpmArtifact(registry, npmReleaseExportFile(host), join(local, 'exports'))
            const artifact = join(local, `${role}-host.json`)
            await writeFile(artifact, await readFile(file), { mode: 0o600, flush: true })
            await writeFile(`${artifact}.manifest.json`, JSON.stringify(host), { mode: 0o600, flush: true })
            installArgs.push(`--${role}-host`, artifact)
          }
          if (spec.releases && plan!.infrastructure?.runtime.action === 'retain') {
            const manifest = join(local, 'retained-runtime.manifest.json')
            await writeFile(manifest, JSON.stringify(runtime), { mode: 0o600, flush: true })
            installArgs.push('--retain-runtime', manifest)
          } else {
            const runtimeFile = await exportNpmArtifact(registry, { npmArtifact: runtime.npmArtifact!, filename: runtime.artifact, sha256: runtime.sha256, size: runtime.size! }, join(local, 'exports'))
            const runtimePackage = join(local, 'server-runtime.zip')
            await writeFile(runtimePackage, await readFile(runtimeFile), { mode: 0o600 })
            await writeFile(`${runtimePackage}.manifest.json`, JSON.stringify(runtime), { mode: 0o600, flush: true })
            installArgs.push('--runtime', runtimePackage)
          }
        }
      }
      if (action === 'apply') {
        await executeBusinessApply(spec, plan!, hasRetirements, {
          remote,
          installHost: async mode => {
            if (mode === 'dry-run') await writeFile(join(output, 'install-preflight.log'), await command('sh', [...installArgs, '--dry-run']), { mode: 0o600 })
            else await writeFile(join(output, 'install.log'), await command('sh', installArgs), { mode: 0o600 })
          },
          checkPluginPlatforms: () => checkBusinessPluginPlatforms(spec, effectiveCatalog.releases as Record<string, Record<string, ReleaseManifest>>, plan!.platform),
        })
      }
      const verified = await remote('verify')
      try {
        const publicHealth = await fetch(`${expectedOrigin}/health`, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
        if (!publicHealth.ok || !(await publicHealth.json() as { ok?: boolean }).ok) throw new Error(`HTTP ${publicHealth.status}`)
      } catch (error) {
        const code = (error as { cause?: { code?: string } }).cause?.code ?? (error instanceof Error ? error.message : 'unavailable')
        await atomicWrite(join(output, 'public-ingress.json'), JSON.stringify({ ready: false, origin: expectedOrigin, error: code }) + '\n', 0o600)
        throw new Error(`public Control ingress failed (${code}); successful host checks are recorded separately`)
      }
      await atomicWrite(join(output, 'public-ingress.json'), JSON.stringify({ ready: true, origin: expectedOrigin }) + '\n', 0o600)
      let metricsExposure: Awaited<ReturnType<typeof verifyMetricsExposure>>
      try {
        metricsExposure = await verifyMetricsExposure({
          origin: expectedOrigin, profile: serverInstallationProfile(spec.environment, spec.purpose),
          token: values.ICODE_METRICS_TOKEN ? values.ICODE_METRICS_TOKEN : undefined,
          run: script => command('ssh', ['-o', 'BatchMode=yes', spec.target, 'node'], script),
        })
      } catch (error) {
        const code = error instanceof Error ? error.message : 'unavailable'
        await atomicWrite(join(output, 'metrics-exposure.json'), JSON.stringify({ ready: false, error: code }) + '\n', 0o600)
        throw new Error(`metrics exposure verification failed: ${code}`)
      }
      await atomicWrite(join(output, 'metrics-exposure.json'), JSON.stringify({ ready: true, ...metricsExposure }) + '\n', 0o600)
      const result = { ...verified, publicIngressReady: true, metricsExposure }
      await atomicWrite(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', 0o600)
      operation.result({ ready: result.ready, version: spec.release })
      return result
    })
  } catch (error) { workFailure = error; throw error }
  finally {
    try {
      if (staging) await command('ssh', ['-o', 'BatchMode=yes', spec.target, `rm -rf -- '${staging}'`])
    } catch (cleanupError) {
      if (workFailure) throw new AggregateError([workFailure, cleanupError], `business deployment and staging cleanup failed; retained remote directory: ${staging}`)
      throw cleanupError
    } finally {
      await rm(local, { recursive: true, force: true })
      await telemetry.shutdown(); await journal.close()
    }
  }
}
