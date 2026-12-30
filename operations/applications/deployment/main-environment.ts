// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertProductReleases } from '../../../engineering/release/contracts/product-release.js'
import { mainReleasePolicy, selectEnvironmentReleases } from './src/environment-release-selection.js'
import { ControlCommandReader } from './src/control-reader.js'
import { checkedServerReleases, serverReleaseSelectionId } from '../../../engineering/release/src/server-release-selection.js'
import { mainTaskJournal } from './src/main-task-journal.js'
import { mainEnvironmentTargets, mainEnvironmentRetirements } from './src/main-targets.js'
import type { EnvironmentPlugins } from './contracts/environment-plugins.js'
import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'
import { assertServerDeploymentRelease } from '../../../engineering/release/src/server-deployment.js'
import { assertServerInstallationSet, assertServerRuntimeSet } from '../../../engineering/release/src/server-runtime.js'
import { rolloutMainClientComponents } from './src/main-client-rollout.js'
import { type MainAcceptance, assertMainExecution, verifyOrReuseMainAcceptance } from './src/main-acceptance.js'
export { assertMainExecution } from './src/main-acceptance.js'
import { probeAccountGroups } from './acceptance/account-groups.js'
import { isDeepStrictEqual } from 'node:util'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { loadInstallation, parseClientEnvironment } from '../../../framework/client/installation/src/management/installation.js'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute } from 'node:path'
import { lstat, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dump, load, JSON_SCHEMA } from 'js-yaml'
import { parseBusinessYaml } from './install/business/yaml-config.js'
import { deployYaml } from './install/business/deploy.js'
import { checkedMainCandidate, assertStableMainVersions } from '../../../engineering/release/src/main-candidate.js'
import type { ComponentState } from '../../../framework/shared/component-contracts/component-state.js'
import type { StoredDeploymentExecution } from './contracts/deployment-records.js'
import { sha256 } from '../../../engineering/release/src/releases.js'
import { upgradeMainClientComponents, type MainClientState } from './src/main-client-upgrade.js'
import { pluginRetirementTargets, assertRetiredInstallation } from './src/plugin-retirement.js'

export async function upgradeMainClient(candidateFile: string, configFile: string, output: string, deploymentId: string) {
  const candidate = checkedMainCandidate(await privateJson(candidateFile))
  assertStableMainVersions(candidate)
  const input = await privateJson(configFile) as { root: string; controlCli: string; controlConfig: string; context: string; username: string; password: string }
  const credentials = input as unknown as Record<string, unknown>
  if (!input || !['context', 'controlCli', 'controlConfig', 'password', 'root', 'username'].every(key => typeof credentials[key] === 'string' && credentials[key])
    || !/^[a-f0-9]{64}$/.test(deploymentId)) throw new Error('explicit main client credentials, binding and server deployment ID required')
  const installation = await loadInstallation(input.root, 'test')
  if (installation.binding.instance !== 'main') throw new Error('client upgrade requires instance=main')
  const environment = parseClientEnvironment(await readFile(join(input.root, 'state/client.env'), 'utf8'))
  if (!environment.ICODE_NODE_ID) throw new Error('dedicated main client has no registered device identity')
  const cli = candidate.components.find(item => item.release.componentId === 'control-cli')?.release
  if (!cli || sha256(await readFile(input.controlCli)) !== cli.sha256) throw new Error('main client upgrade requires the candidate Control CLI')
  const control = new ControlCommandReader(input)
  const identity = await control.request<{ purpose: string; channel: string; origin: string }>('/api/instance')
  if (identity.purpose !== 'main' || identity.channel !== 'test'
    || new URL(environment.ICODE_SERVER_URL!).origin !== new URL(identity.origin).origin) throw new Error('client upgrade is connected to another environment')
  const admission = (await control.command<{ validationNodeIds: string[] }>(['deployments', 'main-admission'])).value
  if (!admission.validationNodeIds.includes(environment.ICODE_NODE_ID)) throw new Error('dedicated client is outside fixed MAIN validation membership')
  const record = await control.request<{ execution: StoredDeploymentExecution }>(`/api/deployments/${deploymentId}/record`)
  const overview = await control.request<{ components: ComponentState[]; deploymentCapabilities?: { requestIdentity?: boolean } }>('/api/server-overview?view=current')
  if (!overview.deploymentCapabilities?.requestIdentity) throw new Error('Control requires durable preview request identities before MAIN client deployment; upgrade Control through its existing Host lifecycle')
  if (!record.execution) throw new Error('main server deployment execution is missing')
  assertMainExecution(candidate, record.execution, overview.components)
  let node = (await control.request<MainClientState[]>('/api/nodes')).find(item => item.id === environment.ICODE_NODE_ID)
  if (!node) throw new Error('dedicated main client is not registered with this Control')
  const journal = await mainTaskJournal(output)
  const unlock = await acquireFileLock(join(output, '.task.lock'))
  try {
  const policy = await control.request<EnvironmentPlugins>('/api/deployments/plugin-policy')
  const retirements = mainEnvironmentRetirements(candidate, policy)
  if (retirements.retirements?.some(item => item.host === 'core')) {
    if (!environment.ICODE_LOCAL_CREDENTIAL) throw new Error('dedicated retirement requires its bound local credential')
    const local = async (path: string, method = 'GET') => {
      const response = await fetch(`http://127.0.0.1:${installation.ports.core}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}` } })
      if (!response.ok) throw new Error(`dedicated client retirement request failed (${response.status})`)
      return await response.json() as { components: ComponentState[]; updates?: { items?: Array<{ phase: string }>; execution?: { status: string } } }
    }
    const state = await local('/api/local-state')
    const targets = pluginRetirementTargets(retirements, state.components, 'core')
    if (targets.length && (state.updates?.execution?.status === 'applying' || state.updates?.items?.some(item => ['preparing', 'ready', 'applying'].includes(item.phase)))) throw new Error('dedicated plugin retirement waits for the existing local update')
    const retired = []
    for (const before of targets) {
      await local(`/api/extensions/${encodeURIComponent(before.id)}/disable`, 'POST')
      const after = await local('/api/local-state')
      assertRetiredInstallation(before, after.components.find(item => item.id === before.id))
      retired.push({ componentId: before.id, installation: before.installation, status: 'disabled', data: 'retained' })
    }
    await journal.save('retirements', { candidateId: candidate.id, clientNodeId: node.id, retired })
    const deadline = Date.now() + 60_000
    while (targets.length) {
      node = (await control.request<MainClientState[]>('/api/nodes')).find(item => item.id === environment.ICODE_NODE_ID)
      if (!node) throw new Error('dedicated client disappeared while reporting retirement')
      if (!pluginRetirementTargets(retirements, node.components, 'core').length) break
      if (Date.now() >= deadline) throw new Error('dedicated client retirement is not yet reported to Control')
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }
  const requiredTargets = await mainEnvironmentTargets(candidate, policy, 'client', node.components)
  return await upgradeMainClientComponents({ candidate, node, control, requiredTargets, ...journal })
  } finally { await unlock() }
}

export async function rolloutMainClients(candidateFile: string, configFile: string, output: string) {
  const candidate = checkedMainCandidate(await privateJson(candidateFile))
  assertStableMainVersions(candidate)
  const input = await privateJson(configFile) as { root: string; controlCli: string; controlConfig: string; context: string }
  const installation = await loadInstallation(input.root, 'test')
  if (installation.binding.instance !== 'main') throw new Error('MAIN rollout requires the bound dedicated main installation')
  const environment = parseClientEnvironment(await readFile(join(input.root, 'state/client.env'), 'utf8'))
  if (!environment.ICODE_NODE_ID || !environment.ICODE_SERVER_URL) throw new Error('MAIN rollout requires the dedicated client identity and Control origin')
  const cli = candidate.components.find(item => item.release.componentId === 'control-cli')?.release
  if (!cli || sha256(await readFile(input.controlCli)) !== cli.sha256) throw new Error('MAIN rollout requires the candidate Control CLI')
  try { await mkdir(output, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const directory = await lstat(output)
  if (!directory.isDirectory() || directory.mode & 0o077) throw new Error('private rollout directory required')
  return rolloutMainClientComponents({ candidate, expectedOrigin: new URL(environment.ICODE_SERVER_URL).origin, validationNodeId: environment.ICODE_NODE_ID, control: new ControlCommandReader(input), journal: {
    async read<T>(name: string): Promise<T | undefined> {
      try { return await privateJson(join(output, `${name}.json`)) as T }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined }
    },
    async save(name, value) {
      const pending = join(output, `${name}.${randomUUID()}.tmp`)
      await writeFile(pending, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      await rename(pending, join(output, `${name}.json`))
    },
  } })
}

async function privateJson(file: string): Promise<unknown> {
  const info = await lstat(file)
  if (!info.isFile() || info.mode & 0o077) throw new Error('private regular input file required')
  return JSON.parse(await readFile(file, 'utf8'))
}

export async function prepareArchivedEnvironment(releasesFile: string, privateYaml: string, output: string) {
  const releases = checkedServerReleases(await privateJson(releasesFile))
  const privateInfo = await lstat(privateYaml)
  if (!privateInfo.isFile() || privateInfo.mode & 0o077) throw new Error('private YAML required')
  const original = load(await readFile(privateYaml, 'utf8'), { schema: JSON_SCHEMA }) as Record<string, unknown>
  const { candidateFile: _candidate, bootstrap, ...configuration } = original
  const config = parseBusinessYaml(dump({ ...configuration, ...(releases.some(item => item.componentId === 'server-install') ? { bootstrap } : {}), releasesFile }))
  if (config.purpose !== 'main' || config.instance !== 'main') throw new Error('MAIN requires its own environment configuration')
  for (const release of releases) execFileSync('git', ['merge-base', '--is-ancestor', release.source!.commit, 'origin/main'], { timeout: 30_000 })
  config.plugins = mainReleasePolicy(releases, config.plugins)
  const selected = await selectEnvironmentReleases(releases, config.plugins, true)
  const products = assertProductReleases(await privateJson(`${releasesFile}.products.json`), selected)
  const selectionFile = `${output}.releases.json`
  const { domains: _domains, ...input } = parseBusinessYaml(dump({ ...config, domains: undefined }))
  const content = dump({ ...input, releasesFile: selectionFile }), pending = `${output}.${randomUUID()}.tmp`, selectionPending = `${selectionFile}.${randomUUID()}.tmp`
  const unlock = await acquireFileLock(`${output}.lock`)
  try {
    try { if (await readFile(selectionFile, 'utf8') !== JSON.stringify(selected)) throw new Error('frozen MAIN release selection differs') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await writeFile(selectionPending, JSON.stringify(selected), { mode: 0o600, flag: 'wx', flush: true }); await rename(selectionPending, selectionFile) }
    const productsFile = `${selectionFile}.products.json`, productsContent = JSON.stringify(products)
    try { if (await readFile(productsFile, 'utf8') !== productsContent) throw new Error('frozen MAIN application versions differ') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await writeFile(selectionPending, productsContent, { mode: 0o600, flag: 'wx', flush: true }); await rename(selectionPending, productsFile) }
    try { if (await readFile(output, 'utf8') !== content) throw new Error('prepared MAIN configuration differs') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await writeFile(pending, content, { mode: 0o600, flag: 'wx', flush: true }); await rename(pending, output) }
  } finally { try { await rm(pending, { force: true }); await rm(selectionPending, { force: true }) } finally { await unlock() } }
  return { selectionId: serverReleaseSelectionId(selected), output }
}

export async function prepareMainEnvironment(candidateFile: string, privateYaml: string, output: string) {
  const selected = await privateJson(candidateFile)
  if (Array.isArray(selected)) return prepareArchivedEnvironment(candidateFile, privateYaml, output)
  const c = checkedMainCandidate(selected)
  assertStableMainVersions(c)
  const catalog = c.combination.scope === 'catalog'
  if (catalog) {
    assertServerRuntimeSet(c.components.map(item => item.release))
    assertServerDeploymentRelease(c.components.find(item => item.release.componentId === 'server-deployment')?.release!)
  } else assertServerInstallationSet(c.components.map(item => item.release))
  const info = await lstat(privateYaml)
  if (!info.isFile() || info.mode & 0o077) throw new Error('private YAML required')
  const install = c.components.find(item => item.release.componentId === 'server-install')?.release
  if (!catalog && !install) throw new Error('main candidate has no server installation')
  const source = await readFile(privateYaml, 'utf8')
  const original = load(source, { schema: JSON_SCHEMA }) as Record<string, unknown>
  const { bootstrap: _bootstrap, ...componentInput } = original
  const config = parseBusinessYaml(catalog ? dump(componentInput) : source, { ...process.env, MAIN_CANDIDATE_FILE: candidateFile, ...(install ? { MAIN_SERVER_INSTALL_VERSION: install.version } : {}) })
  if (config.purpose !== 'main' || config.instance !== 'main' || !config.mainValidationNodeIds?.length) throw new Error('main deployment requires its own instance input')
  config.plugins = mainReleasePolicy(c.components.map(item => item.release), config.plugins)
  execFileSync('git', ['merge-base', '--is-ancestor', c.sourceCommit, 'origin/main'], { timeout: 30_000 })
  const { domains: _internalDomains, ...prepared } = parseBusinessYaml(dump({ ...config, domains: undefined }))
  const content = dump({ ...prepared, candidateFile, ...(catalog ? {} : { bootstrap: { version: install!.version } }) })
  const unlock = await acquireFileLock(`${output}.lock`)
  const pending = `${output}.${randomUUID()}.tmp`
  try {
    try {
      const prior = await lstat(output)
      if (!prior.isFile() || prior.mode & 0o077 || await readFile(output, 'utf8') !== content) throw new Error('prepared MAIN input differs from the original task')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await writeFile(pending, content, { flag: 'wx', mode: 0o600, flush: true })
      await rename(pending, output)
    }
  } finally { try { await rm(pending, { force: true }) } finally { await unlock() } }
  return { candidateId: c.id, sourceCommit: c.sourceCommit, output }
}

export async function probeMainClient(candidateFile: string, configFile: string, output: string, deploymentId: string) {
  const candidate = checkedMainCandidate(await privateJson(candidateFile))
  const input = await privateJson(configFile) as { root: string; controlCli: string; controlConfig: string; context: string; username: string; password: string }
  const credentials = input as unknown as Record<string, unknown>
  if (!input || !['context', 'controlCli', 'controlConfig', 'password', 'root', 'username'].every(key => typeof credentials[key] === 'string' && credentials[key])
    || !/^[a-f0-9]{64}$/.test(deploymentId)) throw new Error('explicit main client credentials, binding and deployment ID required')
  const installation = await loadInstallation(input.root, 'test')
  if (installation.binding.instance !== 'main') throw new Error('client probe requires instance=main')
  const environment = parseClientEnvironment(await readFile(join(input.root, 'state/client.env'), 'utf8'))
  const client = new ControlCommandReader(input)
  const identity = await client.request<{ purpose: string; origin: string }>('/api/instance')
  if (new URL(environment.ICODE_SERVER_URL!).origin !== new URL(identity.origin).origin || !environment.ICODE_LOCAL_CREDENTIAL) throw new Error('client and Control origins differ')
  if (identity.purpose !== 'main') throw new Error('client probe is connected to another environment')
  const record = await client.request<{ execution: StoredDeploymentExecution }>(`/api/deployments/${deploymentId}/record`)
  const overview = await client.request<{ components: ComponentState[] }>('/api/server-overview?view=current')
  if (!record.execution) throw new Error('client probe deployment execution is missing')
  assertMainExecution(candidate, record.execution, overview.components)
  const journal = await mainTaskJournal(`${output}.journal`)
  const unlock = await acquireFileLock(join(`${output}.journal`, '.task.lock'))
  try {
  const binding = { candidateId: candidate.id, deploymentId, clientNodeId: environment.ICODE_NODE_ID, origin: identity.origin, username: input.username }
  const previous = await journal.read<typeof binding>('binding')
  if (previous && !isDeepStrictEqual(previous, binding)) throw new Error('probe journal belongs to another candidate, deployment, client or account')
  if (!previous) await journal.save('binding', binding)
  const operations: Array<{ operationId: string; componentId: string; name: string }> = []
  const call = async (component: string, body: unknown, expected: { componentId: string; name: string }) => {
    const key = `operation-${operations.length}`
    const original = await journal.read<{ operationId: string; traceId: string; spanId: string; componentId: string; name: string; result?: unknown }>(key)
    if (original) {
      if (original.componentId !== expected.componentId || original.name !== expected.name) throw new Error('probe operation membership changed')
      if (!Object.hasOwn(original, 'result')) throw new Error(`original probe outcome is unknown; inspect operation ${original.operationId}; automatic resubmission is forbidden`)
      operations.push({ operationId: original.operationId, ...expected })
      return original.result
    }
    const operationId = randomUUID(), traceId = randomBytes(16).toString('hex'), spanId = randomBytes(8).toString('hex')
    await journal.save(key, { operationId, traceId, spanId, ...expected })
    const response = await fetch(`http://127.0.0.1:${installation.ports.core}/api/bundles/${component}/call`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${environment.ICODE_LOCAL_CREDENTIAL}`, 'content-type': 'application/json', traceparent: `00-${traceId}-${spanId}-01`, 'x-icode-operation-id': operationId }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`main client ${component} probe failed (${response.status})`)
    const value = await response.json() as { result?: unknown; error?: unknown }
    if (value.error || value.result === undefined) throw new Error(`main client ${component} probe has no business result`)
    await journal.save(key, { operationId, traceId, spanId, ...expected, result: value.result })
    operations.push({ operationId, ...expected })
    return value.result
  }
  const clientNodeId = await probeAccountGroups(call, input)
  const deadline = Date.now() + 60_000
  while (true) {
    const nodes = await client.request<Array<{ id: string; health: string }>>('/api/nodes')
    if (nodes.some(node => node.id === clientNodeId && node.health === 'healthy')) break
    if (Date.now() >= deadline) throw new Error('main client has not reported healthy after login')
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  const result = { controlCli: input.controlCli, controlConfig: input.controlConfig, context: input.context, deploymentId, clientNodeId, businessOperations: operations }
  await writeFile(`${output}.tmp`, JSON.stringify(result, null, 2), { mode: 0o600, flush: true })
  await rename(`${output}.tmp`, output)
  return { deploymentId, clientNodeId, output }
  } finally { await unlock() }
}

export async function acceptMainEnvironment(candidateFile: string, configFile: string, output: string) {
  const candidate = checkedMainCandidate(await privateJson(candidateFile))
  const input = await privateJson(configFile) as { controlCli: string; controlConfig: string; context: string; deploymentId: string; clientNodeId: string; businessOperations: Array<{ operationId: string; componentId: string; name: string }> }
  const client = new ControlCommandReader(input)
  const { deploymentId, clientNodeId, businessOperations } = input
  const verified = await verifyOrReuseMainAcceptance(candidate, { deploymentId, clientNodeId, businessOperations }, client)
  const result = (await client.command<MainAcceptance>(['deployments', 'main-accept', '--deployment-id', deploymentId, '--client', clientNodeId, '--operations', JSON.stringify(businessOperations)])).value
  if (result.candidateId !== candidate.id || result.deploymentId !== deploymentId || result.planId !== verified.planId || result.client.nodeId !== clientNodeId) throw new Error('Control acceptance identity differs')
  await writeFile(`${output}.tmp`, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flush: true })
  await rename(`${output}.tmp`, output)
  return { candidateId: candidate.id, status: result.status, output }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [action, candidateFile, input, output, ...extra] = process.argv.slice(2)
  if (!candidateFile || !input || !output || !['prepare', 'upgrade-client', 'rollout-clients', 'probe', 'accept', 'plan', 'apply', 'verify'].includes(action!) || (['probe', 'upgrade-client'].includes(action!) ? extra.length !== 2 || extra[0] !== '--deployment-id' : extra.length !== 0)) throw new Error('usage: main-environment prepare|upgrade-client|rollout-clients|probe|accept|plan|apply|verify CANDIDATE PRIVATE_INPUT OUTPUT [--deployment-id ID]')
  if (['plan', 'apply', 'verify'].includes(action!)) {
    const selected = await privateJson(candidateFile)
    const config = parseBusinessYaml(await readFile(input, 'utf8'))
    if (Array.isArray(selected)) {
      if (config.purpose !== 'main' || config.releasesFile !== `${input}.releases.json`) throw new Error('deployment YAML references another archive selection')
      const releases = checkedServerReleases(selected)
      if (action === 'apply') for (const release of releases) execFileSync('git', ['merge-base', '--is-ancestor', release.source!.commit, 'origin/main'], { timeout: 30_000 })
    } else {
      const candidate = checkedMainCandidate(selected)
      if (config.purpose !== 'main' || !config.candidateFile || checkedMainCandidate(await privateJson(config.candidateFile)).id !== candidate.id) throw new Error('deployment YAML references another main candidate')
    }
  }

  if (action === 'rollout-clients') {
    const result = await rolloutMainClients(candidateFile, input, output)
    console.log(JSON.stringify(result))
    if (!['no-targets', 'prepared', 'completed', 'superseded'].includes(result.status)) process.exitCode = 4
  } else console.log(JSON.stringify(action === 'prepare' ? await prepareMainEnvironment(candidateFile, input, output)
    : action === 'upgrade-client' ? await upgradeMainClient(candidateFile, input, output, extra[1]!)
    : action === 'probe' ? await probeMainClient(candidateFile, input, output, extra[1]!)
    : action === 'accept' ? await acceptMainEnvironment(candidateFile, input, output)
      : await deployYaml(action as 'plan' | 'apply' | 'verify', input, output)))
}
