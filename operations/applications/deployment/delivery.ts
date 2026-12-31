// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseEnv } from 'node:util'
import { lstat } from 'node:fs/promises'
import { deploymentYaml, inventory, options, privateFile, siteConfig, targets, type Site } from './src/delivery-config.js'
import { atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { eligibleCatalogReleases, fetchNpmReleaseCatalog } from '../../../engineering/release/src/npm-release-catalog.js'
import { createPluginFeeds } from '../../../engineering/release/src/plugin-feed.js'
import { isSignedFeedPluginRelease, serverReleaseSelectionId } from '../../../engineering/release/src/server-release-selection.js'
import { validateReleaseSet } from '../../../engineering/release/validation/release-set.js'
import { latestComponentReleases } from '../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../engineering/release/contracts/release-versions.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import { confirmVerifiedDeployment, prepareProductionCatalog } from '../../../engineering/release/src/main-confirmation.js'
import { materializeConfirmation } from '../../../engineering/release/confirm-main.js'
import { mainTaskJournal } from './src/main-task-journal.js'
import { dynamicPluginCatalogFromReleases, resolveEnvironmentPlugins } from './src/environment-plugins.js'
import { assertAcceptance, selectStableProducts, type Acceptance, type Selection } from './src/verified-delivery.js'
import { deployYaml } from './install/business/deploy.js'
import { deployProduction } from './install/business/production.js'
import { serverInstallationProfile } from './contracts/deployment-policy.js'
import { deployMonitoring } from './monitoring/src/deploy.js'
import { verifyNodeMetrics } from './monitoring/src/verify.js'
import { readPrivateRuntimeFile } from './install/business/runtime-inputs.js'
import { validateEnvironment } from './environment-validation.js'
import { syncProductionArchive } from './sync-production.js'
import { pushConfirmedProductionClients } from './production-clients.js'

const json = async <T>(path: string): Promise<T> => JSON.parse(await readPrivateRuntimeFile(path))
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function verifiedSiteReleases(siteReleases: ReleaseManifest[], mainSelection: Selection): string {
  const byId = new Map(siteReleases.map(release => [release.componentId, release]))
  if (byId.size !== siteReleases.length) throw new Error('duplicate release in site acceptance inventory')
  for (const mainRelease of mainSelection.releases) {
    if (!isDeepStrictEqual(byId.get(mainRelease.componentId), mainRelease)) {
      throw new Error(`site acceptance release differs from frozen selection: ${mainRelease.componentId}`)
    }
  }
  const mainIds = new Set(mainSelection.releases.map(release => release.componentId))
  for (const release of siteReleases) {
    if (!mainIds.has(release.componentId) && !isSignedFeedPluginRelease(release)) {
      throw new Error(`unexpected non-feed release in site acceptance inventory: ${release.componentId}`)
    }
  }
  return serverReleaseSelectionId(siteReleases)
}

async function evidence(directory: string, selection: Selection): Promise<Acceptance> {
  const binding = await json<{ origin: string; target: string; selection: string; siteSelectionId?: string }>(join(directory, 'binding.json'))
  const { origin, target } = binding
  const state = await json<{ action: string; status: string }>(join(directory, 'server-state.json'))
  if (state.status !== 'verified') throw new Error('latest server verification is incomplete')
  if (binding.selection !== hash(selection)) throw new Error('acceptance belongs to a different frozen selection')
  const siteReleases = await json<ReleaseManifest[]>(join(directory, 'releases.json'))
  const siteSelectionId = verifiedSiteReleases(siteReleases, selection)
  if (binding.siteSelectionId && binding.siteSelectionId !== siteSelectionId) {
    throw new Error('site selection identity differs from frozen releases')
  }
  const { previewId } = await json<{ previewId: string }>(join(directory, 'prepared/tasks', siteSelectionId, 'selection.json'))
  const applied = await json<{ deploymentId: string }>(join(directory, 'apply/plugins.json'))
  if (applied.deploymentId !== previewId) throw new Error('original server execution differs from application receipt')
  const server = await json<Acceptance['server']>(join(directory, state.action, 'result.json'))
  const client = await json<Acceptance['client']>(join(directory, 'client/result.json'))
  const business = await json<Acceptance['business']>(join(directory, 'business/result.json'))
  if (server.selectionId !== siteSelectionId || client.selectionId !== siteSelectionId || business.selectionId !== siteSelectionId) {
    throw new Error('inconsistent server, client or business site acceptance selection')
  }
  return {
    origin,
    target,
    server: { ...server, deploymentId: previewId, selectionId: selection.selectionId },
    client: { ...client, selectionId: selection.selectionId },
    business: { ...business, selectionId: selection.selectionId },
  }
}

type Journal = Awaited<ReturnType<typeof mainTaskJournal>>
type Flags = ReturnType<typeof options>

async function select(task: Journal, flags: Flags, registry: Parameters<typeof fetchNpmReleaseCatalog>[0]) {
  const retained = await task.read<Selection>('selection')
  if (!retained && (flags.action !== 'test' || flags.stage && !['plan', 'server'].includes(flags.stage))) throw new Error('original frozen selection required')
  if (retained && (flags.server && retained.products.server?.version !== flags.server || flags.client && retained.products.client?.version !== flags.client)) throw new Error('requested product differs from task')
  const captured = await fetchNpmReleaseCatalog(registry, undefined, retained ? {
    combinationIds: Object.values(retained.products).map(product => product.id),
    releases: Object.values(retained.products).flatMap(product => [...product.members, ...product.product.materials!])
      .map(({ componentId, version }) => ({ componentId, version })),
  } : {})
  if (!captured) throw new Error('publication catalog unavailable')
  const selection = selectStableProducts(captured.catalog, { server: retained?.products.server?.version ?? flags.server, client: retained?.products.client?.version ?? flags.client })
  if (retained && !isDeepStrictEqual(retained, selection)) throw new Error('frozen product or release changed')
  const commits = selection.releases.map(release => release.source!.commit)
  for (const product of Object.values(selection.products)) commits.push(product.source.commit, ...product.product.materials!.map(material => material.source.commit))
  for (const commit of new Set(commits)) execFileSync('git', ['merge-base', '--is-ancestor', commit, 'origin/main'])
  if (!retained) await task.save('selection', selection)
  return { selection, catalog: captured.catalog }
}

async function promote(task: Journal, flags: Flags, registry: Parameters<typeof fetchNpmReleaseCatalog>[0], policy: { name: string; origin: string; target: string; nodeId: string }[]) {
  const { selection, catalog } = await select(task, flags, registry)
  const results = await Promise.all(policy.map(async ({ name, origin, target, nodeId }) => {
    const result = await evidence(join(task.directory, name), selection).catch(error => {
      if (error.code === 'ENOENT') throw new Error('missing test acceptance for ' + name)
      throw error
    })
    if (result.origin !== origin || result.target !== target || result.client.nodeId !== nodeId) throw new Error('unexpected acceptance environment or device for ' + name)
    return result
  }))
  assertAcceptance(selection, policy.map(x => x.origin), results)
  const verified = { ...results[0], ...selection }
  if (flags.stage === 'admission') {
    prepareProductionCatalog(verified, catalog)
    return
  }
  const previous = await task.read<{ runId: number; at: string; revision: string; actor: string; digest: string; confirmationId: string }>('decision')
  const actor = flags.actor ?? process.env.ICODE_DEPLOY_ACTOR_ID
  if (!flags.confirm || !actor || !/^[1-9]\d*$/.test(actor)) throw new Error('explicit confirmation and numeric operator required')
  const digest = hash({ selection, policy, results })
  const decision = previous ?? { runId: Date.now(), at: new Date().toISOString(), revision: catalog.revision, actor, digest }
  if (decision.digest !== digest || decision.actor !== actor) throw new Error('approval evidence or actor changed')
  const confirmation = confirmVerifiedDeployment({ ...verified, actorId: actor, confirmedAt: decision.at }, { ...catalog, revision: decision.revision }, decision.runId)
  if (previous && previous.confirmationId !== confirmation.id) throw new Error('original production confirmation changed')
  if (!previous) await task.save('decision', { ...decision, confirmationId: confirmation.id })
  await materializeConfirmation(task.directory, registry, confirmation)
  await task.save('evidence', { source: 'private-deployment', policy, results, decision, confirmationId: confirmation.id })
  await atomicWrite(join(task.directory, 'confirmation.request.json'), JSON.stringify(confirmation), 0o600)
  return confirmation.id
}

type Step = <T>(name: string, work: () => Promise<T>) => Promise<T>
async function resolveSiteReleases(site: Site, dir: string, selection: Selection): Promise<ReleaseManifest[]> {
  if (!site.artifacts.feeds?.length) return selection.releases
  const feeds = await createPluginFeeds(site.artifacts.feeds, join(dir, 'feed-cache'), {
    purpose: 'dev',
    registry: site.artifacts.registry,
  })
  const baseCatalog = {
    schemaVersion: 2 as const,
    revision: hash(selection.releases),
    releases: Object.fromEntries(selection.releases.map(release => [release.componentId, { [release.version]: release }])),
    platform: {},
    bootstrap: {},
    features: {},
    combinations: {},
  }
  const merged = await feeds.merge(baseCatalog)
  const feedReleases = latestComponentReleases(
    eligibleCatalogReleases(merged, 'test').filter(feeds.contains),
    compareReleaseVersions,
  )
  const combined = [...selection.releases, ...feedReleases]
  const catalog = dynamicPluginCatalogFromReleases(combined)
  const { defaultComponents, disabledComponents } = resolveEnvironmentPlugins(site.plugins, catalog)
  const disabled = new Set(disabledComponents)
  const selected = [
    ...selection.releases,
    ...feedReleases.filter(release => !disabled.has(release.componentId)),
  ].sort((a, b) => a.componentId.localeCompare(b.componentId))
  for (const id of defaultComponents) {
    if (!selected.some(release => release.componentId === id)) {
      throw new Error(`default plugin has no archived component: ${id}`)
    }
  }
  validateReleaseSet(selected)
  return selected
}

async function testSite(task: Journal, site: Site, selection: Selection, stage: string | undefined, control: Control, step: Step) {
  const dir = task.directory, origin = new URL(site.access.url).origin
  const baseBinding = { origin, target: site.server.ssh, selection: hash(selection), config: hash({ ...site, device: undefined }) }
  const prior = await task.read<typeof baseBinding & { siteSelectionId?: string }>('binding')
  if (prior && !isDeepStrictEqual({ origin: prior.origin, target: prior.target, selection: prior.selection, config: prior.config }, baseBinding)) {
    throw new Error('task configuration changed')
  }
  const env = join(dir, 'environment.yaml'), file = join(dir, 'releases.json')
  let siteSelectionId = prior?.siteSelectionId ?? selection.selectionId
  if (!stage || stage === 'server' || stage === 'plan') {
    if (!prior) {
      const siteReleases = await resolveSiteReleases(site, dir, selection)
      siteSelectionId = verifiedSiteReleases(siteReleases, selection)
      await atomicWrite(file, JSON.stringify(siteReleases), 0o600)
      await atomicWrite(file + '.products.json', JSON.stringify(selection.products), 0o600)
      await atomicWrite(env, await deploymentYaml(site, dir, file), 0o600)
      await task.save('binding', { ...baseBinding, ...(siteSelectionId !== selection.selectionId ? { siteSelectionId } : {}) })
    }
    await step('plan', () => deployYaml('plan', env, join(dir, 'plan')))
    if (stage === 'plan') return
  } else if (!prior) throw new Error('plan this environment first')
  if (!stage || stage === 'server' || stage === 'verify') {
    const action = stage === 'verify' ? 'verify' : 'apply'
    await task.save('server-state', { action, status: 'started' })
    await step(action, async () => {
      const result = await deployYaml(action, env, join(dir, action))
      if (!result.ready || !result.publicIngressReady || result.selectionId !== siteSelectionId) throw new Error('server verification failed')
      await deployMonitoring({ target: site.server.ssh, environment: serverInstallationProfile(site.environment, site.purpose), grafana: true, verifyOnly: action !== 'apply', dryRun: false })
      await task.save('server-state', { action, status: 'verified' })
      return result
    })
    if (stage) return
  }
  if (stage !== 'check') {
    const device = site.device
    if (!device?.nodeId || (await task.read<{ status: string }>('server-state'))?.status !== 'verified') throw new Error('dedicated device and verified server required')
    const { previewId } = await json<{ previewId: string }>(join(dir, 'prepared/tasks', siteSelectionId, 'selection.json'))
    const validation = join(dir, 'validation.json')
    const command = (action: string) => ({ executable: process.execPath, args: [fileURLToPath(new URL('./validation-device.ts', import.meta.url)), action, validation] })
    await task.save('validation', {
      ...control,
      device,
      testClient: { origin, nodeId: device.nodeId },
      ...(site.artifacts.feeds?.length ? { testFeeds: site.artifacts.feeds } : {}),
      clientRestartCommand: command('restart'),
      businessCommand: command('business'),
    })
    const run = (args: string[], password?: string) => execFileSync(process.execPath, [control.controlCli, ...args, '--json'], {
      stdio: 'pipe', env: { ...process.env, ICODE_TEAMS_CONTROL_CONFIG: control.controlConfig, ...(password ? { ICODE_TEAMS_CONTROL_PASSWORD: password } : {}) },
    })
    run(['contexts', 'list'])
    run(['contexts', 'set', control.context, '--server', origin, '--environment', 'test'])
    run(['auth', 'login', '--context', control.context, '--username', site.account.admin.username], site.account.admin.password)
    if (stage !== 'business') await step('client', async () => {
      await validateEnvironment('client', file, validation, previewId, join(dir, 'client'))
      await verifyNodeMetrics({ target: site.server.ssh, profile: serverInstallationProfile(site.environment, site.purpose), nodeId: device.nodeId, components: ['client-core', 'client-daemon'] })
    })
    if (stage === 'client') return
    const client = await json<Acceptance['client']>(join(dir, 'client/result.json'))
    if (client.status !== 'verified' || client.nodeId !== device.nodeId || client.deploymentId !== previewId) throw new Error('dedicated client verification required')
    await step('business', () => validateEnvironment('business', file, validation, previewId, join(dir, 'business')))
  }
  await step('check', async () => assertAcceptance(selection, [origin], [await evidence(dir, selection)]))
}

type Control = { controlCli: string; controlConfig: string; context: string }
type Summary = { task: string; server?: string; client?: string; confirmationId?: string; steps: Record<string, string> }

export async function delivery(argv: string[]) {
  const flags = options(argv), { action, stage, root } = flags
  const dir = join(root, 'tasks', flags.task)
  if (action === 'status') return json<Summary>(join(dir, 'summary.json'))
  const config = await inventory(root)
  const zones = targets(config.zones, flags.zone ?? 'all')
  if (action !== 'test' || stage && !['server', 'plan'].includes(stage)) await lstat(dir)
  const task = await mainTaskJournal(dir)
  const unlock = await acquireFileLock(join(root, 'tasks/.deployment.lock'))
  const telemetry = setupTelemetry({ serviceName: 'verified-delivery' })
  try {
    const summary: Summary = await task.read<Summary>('summary') ?? { task: flags.task, steps: {} }
    console.log('task', flags.task)
    const track = (name: string): Step => async (phase, work) => {
      const key = name + '/' + phase
      summary.steps[key] = 'running'
      await task.save('summary', summary)
      try {
        const result = await work()
        summary.steps[key] = 'passed'
        console.log(key, 'passed')
        return result
      } catch (error) {
        summary.steps[key] = 'failed'
        throw error
      } finally { await task.save('summary', summary) }
    }
    const names = stage === 'admission' ? [] : zones.map(zone => zone + (action === 'test' ? '-test' : '-prod'))
    for (const name of names) if (Object.hasOwn(config.blocked, name)) throw new Error(name + ' blocked, check config/environments.yaml')
    const sites = await Promise.all(names.map(async name => {
      const site = await siteConfig(root, name, config.registry)
      if (action === 'test' && (!stage || ['client', 'business'].includes(stage)) && !site.device?.nodeId) throw new Error('missing acceptance device for ' + name)
      const control = { controlCli: config.controlCli, context: name, controlConfig: join(root, 'secrets', name + '-control.json') }
      return { name, site, control, step: track(name), sub: await mainTaskJournal(join(dir, name)) }
    }))
    const registry = { registry: config.registry, token: parseEnv(await privateFile(join(root, 'secrets/registry.env'))).REGISTRY_TOKEN,
      cache: join(root, 'cache'), observe: telemetry.observe }
    if (action === 'test') {
      if (await task.read('decision')) throw new Error('approved test evidence is immutable')
      const { selection } = await track('release')('select', () => select(task, flags, registry))
      summary.server = selection.products.server!.version
      summary.client = selection.products.client!.version
      for (const { site, sub, control, step } of sites) await testSite(sub, site, selection, stage, control, step)
    } else {
      if (action === 'prod' && (!stage || stage === 'admission')) {
        const policy = await Promise.all(config.zones.map(async zone => {
          const name = zone + '-test', site = await siteConfig(root, name, config.registry)
          if (!site.device?.nodeId) throw new Error('missing acceptance device for ' + name)
          return { name, origin: new URL(site.access.url).origin, target: site.server.ssh, nodeId: site.device.nodeId }
        }))
        const id = await track('release')(stage ?? 'promote', () => promote(task, flags, registry, policy))
        if (!id) return summary
        summary.confirmationId = id
        await task.save('summary', summary)
      }
      const id = summary.confirmationId
      if (!id || (await json<{ id: string }>(join(dir, 'confirmation.request.json'))).id !== id
        || (await task.read<{ confirmationId: string }>('evidence'))?.confirmationId !== id) throw new Error('approved task required')
      const phases = action === 'push' ? ['verify', 'push'] : stage ? [stage] : ['sync', 'plan', 'apply']
      for (const phase of phases) for (const { site, name, sub, control, step } of sites) {
        const archive = site.archive!
        const url = new URL('releases/' + id + '/confirmation.json', archive.url.replace(/\/?$/, '/')).href
        await step(phase, async () => {
          if (phase === 'sync') {
            await sub.save('archive', { ...archive, ssh: site.server.ssh })
            const sync = await syncProductionArchive(dir, join(sub.directory, 'archive.json'))
            if (sync.confirmationUrl !== url) throw new Error('archive destination differs')
          } else if (phase === 'push') {
            const file = join(sub.directory, 'production.yaml')
            await atomicWrite(file, await deploymentYaml(site, sub.directory), 0o600)
            await sub.save('clients', { ...control, server: site.access.url, nodeIds: site.nodeIds })
            const push = await pushConfirmedProductionClients(url, join(sub.directory, 'clients.json'), join(dir, name + '-clients'), 600_000, file)
            if (!push.ready) throw new Error('client rollout failed')
          } else {
            const file = join(sub.directory, 'production.yaml')
            await atomicWrite(file, await deploymentYaml(site, sub.directory), 0o600)
            const result = await deployProduction(file, url, sub.directory, phase as 'plan' | 'apply' | 'verify')
            if (result.confirmationId !== id || phase !== 'plan' && !result.ready) throw new Error('production verification failed')
            if (phase !== 'plan') await deployMonitoring({ target: site.server.ssh, environment: serverInstallationProfile(site.environment, site.purpose), grafana: true, verifyOnly: phase !== 'apply', dryRun: false })
          }
        })
      }
    }
    return summary
  } finally { try { await telemetry.shutdown() } finally { await unlock() } }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    console.log(JSON.stringify(await delivery(process.argv.slice(2)), null, 2))
  } catch (error) {
    const message = error instanceof Error && error.name === 'Error' && !('stderr' in error) && !('stdout' in error)
      && /^[a-zA-Z0-9 _.,/:|[\]()-]{1,220}$/.test(error.message) && !error.message.includes('://')
      ? error.message : 'deployment failed, inspect the private task records'
    console.error('Error:', message)
    process.exitCode = 1
  }
}
