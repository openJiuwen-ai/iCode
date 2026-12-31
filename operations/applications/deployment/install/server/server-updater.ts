// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getHeapStatistics } from 'node:v8'
import { Context, type Logger } from '@deepseek-ai/cordis'
import { context as otelContext } from '@opentelemetry/api'
import { deploymentResources } from '../../src/deployment-resources.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import type { HostDeploymentState } from '../../contracts/host-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkedArtifactDownloadUrl } from '../../../../../engineering/release/src/artifact-archive.js'
import { requestJson } from '../../../../../framework/shared/http/http.js'
import { installLogger } from '../../../../../observability/telemetry/src/logger.js'
import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import { incomingContext, setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { composeEnvironment } from './env-file.js'
export { replaceEnv } from './env-file.js'

let processLogger: Logger | undefined
let pollNumber = 0
let lastPollLog = 0
let lastPollPhase = ''
type DiagnosticPhase = 'recover' | 'query' | 'idle' | 'validate' | 'prepare' | 'download-business' | 'download-control' | 'verify-business' | 'verify-control'
  | 'parse-business' | 'parse-control' | 'materialize-business' | 'materialize-control' | 'digest' | 'ready' | 'execute' | 'restore' | 'report'
type Diagnostic = (phase: DiagnosticPhase, identity?: string, preparation?: string) => void
const safeIdentity = (value: string) => sha256(Buffer.from(value)).slice(0, 12)
const memorySample = () => {
  const memory = process.memoryUsage()
  return { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, external: memory.external, arrayBuffers: memory.arrayBuffers,
    heapLimit: getHeapStatistics().heap_size_limit }
}
function diagnosticError(error: unknown) {
  const raw = (error as NodeJS.ErrnoException | null)?.code
  return { name: error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Unknown',
    code: typeof raw === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(raw) ? raw : 'UNKNOWN' }
}

const run = (command: string, args: string[], env = process.env) => new Promise<void>((resolveRun, reject) => {
  const child = spawn(command, args, { stdio: processLogger ? ['ignore', 'pipe', 'pipe'] : 'inherit', env })
  child.stdout?.on('data', chunk => processLogger!.info('child.stdout', { command, output: String(chunk) }))
  child.stderr?.on('data', chunk => processLogger!.warn('child.stderr', { command, output: String(chunk) }))
  child.once('error', reject)
  child.once('exit', code => code === 0 ? resolveRun() : reject(new Error(`${command} exited ${code}`)))
})

async function waitHealthy(url: string): Promise<void> {
  const deadline = Date.now() + 60_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) return } catch (error) { lastError = error }
    await new Promise(resolveWait => setTimeout(resolveWait, 1_000))
  }
  throw new Error(`health check timed out: ${url}${lastError === undefined ? '' : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`}`)
}

async function downloadHost(release: ReleaseManifest, expectedId: 'control-host' | 'business-host', target: string, observe: ObserveService, diagnostic?: () => void, parsed?: () => void, materialize?: () => void): Promise<void> {
  if (release.componentId !== expectedId || release.hostApi !== 'server-host-v1' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(release.version) || !/^[a-f0-9]{64}$/.test(release.sha256)) throw new Error(`invalid ${expectedId} release`)
  const resources = deploymentResources(observe, 'host')
  let failure: 'download-failed' | 'verify-failed' | 'unpack-failed' = 'download-failed'
  try {
    resources?.beginRead()
    const response = await fetch(checkedArtifactDownloadUrl(release.artifact))
    if (!response.ok) throw new Error(`${expectedId} download failed: ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    resources?.read(bytes.length)
    resources?.sample()
    failure = 'verify-failed'
    diagnostic?.()
    if (sha256(bytes) !== release.sha256) throw new Error(`${expectedId} sha256 mismatch`)
    parsed?.()
    const artifact = JSON.parse(bytes.toString('utf8')) as { componentId?: unknown; version?: unknown; files?: unknown }
    if (artifact.componentId !== expectedId || artifact.version !== release.version || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error(`invalid ${expectedId} artifact`)
    resources?.sample()
    failure = 'unpack-failed'
    materialize?.()
    await rm(target, { recursive: true, force: true })
    for (const [name, encoded] of Object.entries(artifact.files)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(name) || name.includes('..') || name.includes('//') || typeof encoded !== 'string') throw new Error(`invalid ${expectedId} artifact file`)
      const decoded = Buffer.from(encoded, 'base64')
      if (decoded.toString('base64') !== encoded) throw new Error(`invalid ${expectedId} artifact file encoding`)
      const output = join(target, name)
      await mkdir(dirname(output), { recursive: true })
      await writeFile(output, decoded, { mode: 0o644 })
      resources?.wrote(decoded.length)
    }
  } catch (error) {
    resources?.finish(failure)
    throw error
  }
  resources?.finish()
}

async function preparedTreeDigest(root: string): Promise<string> {
  const entries: Array<[string, string]> = []
  const visit = async (directory: string, prefix = '') => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path, name)
      else if (entry.isFile() && (await lstat(path)).isFile()) entries.push([name, sha256(await readFile(path))])
      else throw new Error('prepared Host tree contains an unsupported entry')
    }
  }
  await visit(root)
  return sha256(Buffer.from(JSON.stringify(entries.sort((left, right) => left[0].localeCompare(right[0])))))
}

async function updateOnceWork(observe: ObserveService, env = process.env, execute = run, health = waitHealthy, diagnostic?: Diagnostic): Promise<boolean> {
  const controlUrl = env.ICODE_CONTROL_URL ?? 'http://127.0.0.1:45830'
  const token = env.ICODE_HOST_TOKEN
  const stackEnv = env.ICODE_STACK_ENV
  const composeFile = env.ICODE_COMPOSE_FILE
  const deploymentRoot = env.ICODE_DEPLOYMENT_ROOT
  if (!stackEnv) throw new Error('ICODE_STACK_ENV is required')
  if (!token || !composeFile || !deploymentRoot) throw new Error('ICODE_HOST_TOKEN, ICODE_COMPOSE_FILE and ICODE_DEPLOYMENT_ROOT are required')
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const root = resolve(deploymentRoot)
  const stateDirectory = join(root, 'host-update-operations')
  diagnostic?.('recover')
  await mkdir(stateDirectory, { recursive: true })
  const applying = [] as Array<{ deployment: HostDeploymentState }>
  for (const name of await readdir(stateDirectory)) {
    if (!/^[A-Za-z0-9.-]{1,128}\.json$/.test(name)) continue
    const record = JSON.parse(await readFile(join(stateDirectory, name), 'utf8')) as { phase?: unknown; deployment?: HostDeploymentState }
    if (typeof record.phase === 'string' && !['completed', 'failed', 'rolled-back', 'cancelled'].includes(record.phase)
      && record.deployment?.contractVersion !== 3) throw new Error(`unfinished legacy Host updater operation requires explicit recovery before contract v3: ${name}`)
    if (record.phase === 'applying') {
      if (!record.deployment || `${record.deployment.id}.json` !== name) throw new Error('incomplete saved Host updater operation')
      applying.push({ deployment: record.deployment })
    }
  }
  if (applying.length > 1) throw new Error('multiple applying Host updater operations')
  diagnostic?.('query')
  const deployment = applying[0]?.deployment ?? await requestJson<HostDeploymentState | null>(`${controlUrl}/api/host/deployment`, { headers: { ...headers, 'x-icode-host-updater-contract': '4' } })
  if (!deployment) { diagnostic?.('idle'); return false }
  const stackEnvironment = composeEnvironment(await readFile(stackEnv, 'utf8'), env)
  diagnostic?.('validate')
  if (!deployment.coordinated || !/^[a-f0-9]{64}$/.test(deployment.coordinated.planId) || !/^[a-f0-9]{64}$/.test(deployment.coordinated.preparationId)
    || !['prepare', 'execute', 'cancel'].includes(deployment.coordinated.action)) throw new Error('Host update requires a frozen coordinated preparation')
  if (deployment.contractVersion !== 3 || !Array.isArray(deployment.components) || !deployment.components.length
    || new Set(deployment.components.map(item => item.componentId)).size !== deployment.components.length) throw new Error('unsupported or incomplete component-scoped Host deployment')
  for (const component of deployment.components) {
    if (!['control-host', 'business-host'].includes(component.componentId)) throw new Error('invalid participating Host component')
    for (const release of [component.from, component.to]) if (release.componentId !== component.componentId || release.hostApi !== 'server-host-v1'
      || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(release.version) || !/^[a-f0-9]{64}$/.test(release.sha256)
      || !release.source?.commit || !/^[a-f0-9]{40}$/.test(release.source.commit)) throw new Error(`invalid ${component.componentId} Host identity`)
  }
  if (!/^[A-Za-z0-9.-]{1,128}$/.test(deployment.id)) throw new Error('invalid host deployment ID')
  const identity = safeIdentity(deployment.id)
  diagnostic?.('validate', identity, safeIdentity(deployment.coordinated.preparationId))
  const stateFile = join(stateDirectory, `${deployment.id}.json`)
  const receiptComponents = (target: 'from' | 'to') => deployment.components.map(component => ({ componentId: component.componentId,
    version: component[target].version, sha256: component[target].sha256 }))
  const report = async (status: HostDeploymentState['status'], error?: string) => requestJson(`${controlUrl}/api/host/deployment`, { method: 'POST', headers,
    body: JSON.stringify({ id: deployment.id, status, planId: deployment.coordinated!.planId, preparationId: deployment.coordinated!.preparationId,
      components: receiptComponents(status === 'failed' || status === 'rolled-back' || status === 'cancelled' ? 'from' : 'to'),
      ...(error ? { error } : {}) }) })
  type PreviousComponent = { target: string; identity: string }
  const saved = await readFile(stateFile, 'utf8').then(value => JSON.parse(value) as { phase: string; previous: Record<string, PreviousComponent>; intent: string; deployment?: HostDeploymentState; preparedDigests?: Record<string, string>; error?: string }, error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  const intent = sha256(Buffer.from(JSON.stringify({ planId: deployment.coordinated.planId, preparationId: deployment.coordinated.preparationId,
    components: deployment.components.map(item => ({ componentId: item.componentId, from: item.from.sha256, to: item.to.sha256 })) })))
  if (saved && (!['preparing', 'ready', 'applying', 'completed', 'failed', 'rolled-back', 'cancelled'].includes(saved.phase)
    || !saved.previous || typeof saved.previous !== 'object' || !/^[a-f0-9]{64}$/.test(saved.intent))) throw new Error('invalid saved Host updater operation')
  if (saved?.phase === 'applying' && (!saved.deployment || saved.deployment.id !== deployment.id)) throw new Error('incomplete saved Host updater operation')
  if (saved && saved.intent !== intent) throw new Error('host deployment intent changed')
  if (saved?.phase === 'completed' || saved?.phase === 'failed' || saved?.phase === 'rolled-back' || saved?.phase === 'cancelled') {
    diagnostic?.('report', identity)
    await report(saved.phase, saved.error)
    return true
  }
  const componentRoot = (id: 'control-host' | 'business-host') => join(root, 'components', id)
  const identityText = (release: ReleaseManifest) => `ICODE_COMPONENT_VERSION=${release.version}\nICODE_COMPONENT_SHA256=${release.sha256}\n`
  const previous: Record<string, PreviousComponent> = saved?.previous ?? {}
  if (!saved) for (const component of deployment.components) {
    const directory = componentRoot(component.componentId)
    const target = await readlink(join(directory, 'current'))
    const identity = await readFile(join(directory, 'identity.env'), 'utf8')
    if (!/^releases\/[a-f0-9]{64}$/.test(target) || identity !== identityText(component.from)) throw new Error(`installed ${component.componentId} differs from locked pre-state`)
    previous[component.componentId] = { target, identity }
  }
  const compose = ['compose', '--env-file', stackEnv, '-f', composeFile]
  const preparedDigests = saved?.preparedDigests ?? {}
  const saveState = async (phase: string, error?: string) => {
    const temp = `${stateFile}.tmp`
    await writeFile(temp, JSON.stringify({ phase, previous, intent, deployment, preparedDigests, ...(error ? { error } : {}) }), { mode: 0o600, flush: true })
    await rename(temp, stateFile)
  }
  const role = (componentId: 'control-host' | 'business-host') => componentId === 'control-host' ? 'control' : 'business'
  const verifyRunning = async (component: HostDeploymentState['components'][number], target: 'from' | 'to') => {
    const release = component[target]
    const service = role(component.componentId)
    await health(component.componentId === 'control-host' ? `${controlUrl}/health` : env.ICODE_BUSINESS_HEALTH_URL ?? 'http://127.0.0.1:45840/health')
    await execute('docker', [...compose, 'exec', '-T', service, 'sh', '-c', 'test "$ICODE_COMPONENT_VERSION" = "$1" && test "$ICODE_COMPONENT_SHA256" = "$2"', 'sh', release.version, release.sha256], stackEnvironment)
  }
  const restore = async () => {
    diagnostic?.('restore', identity)
    for (const component of [...deployment.components].reverse()) {
      const directory = componentRoot(component.componentId)
      const link = join(directory, '.current')
      const identityFile = join(directory, '.identity.env')
      await writeFile(identityFile, previous[component.componentId]!.identity, { mode: 0o600 })
      await rm(link, { force: true }); await symlink(previous[component.componentId]!.target, link)
      await rename(link, join(directory, 'current')); await rename(identityFile, join(directory, 'identity.env'))
      await execute('docker', [...compose, 'up', '-d', '--no-deps', role(component.componentId)], stackEnvironment)
      await verifyRunning(component, 'from')
    }
  }
  if (saved?.phase === 'applying') {
    diagnostic?.('recover', identity)
    await restore()
    await saveState('rolled-back', 'Host updater interrupted; participating components restored')
    await report('rolled-back', 'Host updater interrupted; participating components restored')
    return true
  }
  if (deployment.coordinated.action === 'cancel') {
    diagnostic?.('report', identity)
    for (const component of deployment.components) await rm(join(componentRoot(component.componentId), `.upload-${deployment.id}`), { recursive: true, force: true })
    await saveState('cancelled')
    await report('cancelled')
    return true
  }
  if (saved?.phase !== 'ready') {
    diagnostic?.('prepare', identity)
    if (deployment.coordinated.action !== 'prepare') throw new Error('Host execution has no completed preparation')
      await saveState('preparing')
    try {
      for (const component of deployment.components) {
        const directory = componentRoot(component.componentId)
        const staging = join(directory, `.upload-${deployment.id}`)
        const candidate = join(directory, 'releases', component.to.sha256)
        await mkdir(join(directory, 'releases'), { recursive: true })
        const exists = await lstat(candidate).then(info => info.isDirectory(), error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error })
        if (!exists) {
          await rm(staging, { recursive: true, force: true })
          diagnostic?.(component.componentId === 'control-host' ? 'download-control' : 'download-business', identity)
          await downloadHost(component.to, component.componentId, staging, observe,
            () => diagnostic?.(component.componentId === 'control-host' ? 'verify-control' : 'verify-business', identity),
            () => diagnostic?.(component.componentId === 'control-host' ? 'parse-control' : 'parse-business', identity),
            () => diagnostic?.(component.componentId === 'control-host' ? 'materialize-control' : 'materialize-business', identity))
          await rename(staging, candidate)
        }
        diagnostic?.('digest', identity)
        preparedDigests[component.componentId] = await preparedTreeDigest(candidate)
      }
      await saveState('ready')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      for (const component of deployment.components) await rm(join(componentRoot(component.componentId), `.upload-${deployment.id}`), { recursive: true, force: true })
      await saveState('failed', message)
      await report('failed', message)
      throw error
    }
    diagnostic?.('ready', identity)
    await report('ready')
    return true
  }
  for (const component of deployment.components) {
    const directory = componentRoot(component.componentId)
    if (await readFile(join(directory, 'identity.env'), 'utf8') !== previous[component.componentId]!.identity
      || await readlink(join(directory, 'current')) !== previous[component.componentId]!.target) throw new Error(`Host baseline changed after preparation: ${component.componentId}`)
  }
  if (deployment.coordinated.action !== 'execute') { diagnostic?.('ready', identity); await report('ready'); return false }
  diagnostic?.('digest', identity)
  try {
    for (const component of deployment.components) {
      const candidate = join(componentRoot(component.componentId), 'releases', component.to.sha256)
      if (!preparedDigests[component.componentId] || await preparedTreeDigest(candidate) !== preparedDigests[component.componentId]) throw new Error(`prepared Host tree changed before activation: ${component.componentId}`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await saveState('failed', message); await report('failed', message); throw error
  }
  await report('applying')
  await saveState('applying')
  diagnostic?.('execute', identity)
  try {
    for (const component of deployment.components) {
      const directory = componentRoot(component.componentId)
      const link = join(directory, '.current')
      const identityFile = join(directory, '.identity.env')
      await writeFile(identityFile, identityText(component.to), { mode: 0o600 })
      await rm(link, { force: true }); await symlink(join('releases', component.to.sha256), link)
      await rename(link, join(directory, 'current')); await rename(identityFile, join(directory, 'identity.env'))
      await execute('docker', [...compose, 'up', '-d', '--no-deps', role(component.componentId)], stackEnvironment)
      await verifyRunning(component, 'to')
    }
    await saveState('completed')
  } catch (error) {
    try {
      await restore()
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'server host update failed and rollback did not recover')
    }
    const message = error instanceof Error ? error.message : String(error)
    await saveState('failed', message)
    await report('failed', message)
    throw error
  } finally { for (const component of deployment.components) await rm(join(componentRoot(component.componentId), `.upload-${deployment.id}`), { recursive: true, force: true }) }
  await report('completed')
  return true
}

export async function updateOnce(env = process.env, execute = run, health = waitHealthy, evidence: { journalDirectory?: string } = {}): Promise<boolean> {
  const deploymentRoot = env.ICODE_DEPLOYMENT_ROOT
  if (!deploymentRoot) throw new Error('ICODE_DEPLOYMENT_ROOT is required')
  const poll = ++pollNumber
  const started = performance.now()
  let phase: DiagnosticPhase = 'recover'
  let identity: string | undefined
  let preparation: string | undefined
  const detailed = env.ICODE_UPDATER_DIAGNOSTICS === 'detailed'
  const diagnostic: Diagnostic = (next, id, preparationId) => {
    phase = next
    if (id) identity = id
    if (preparationId) preparation = preparationId
    if (detailed && processLogger) processLogger.info('updater.diagnostic.stage', { poll, phase, operation: identity, preparation, elapsedMs: Math.round(performance.now() - started), ...memorySample() })
  }
  const journal = operationJournal(evidence.journalDirectory ?? join(resolve(deploymentRoot), 'logs/server-updater-operations'))
  const telemetry = setupTelemetry({ serviceName: 'server-updater', record: record => journal.record(record) })
  try {
    const updated = await otelContext.with(incomingContext({ traceparent: env.ICODE_INSTALL_TRACEPARENT }), () => telemetry.observe.run('server.host.update', { componentId: 'server-updater' }, async operation => {
      const updated = await updateOnceWork(telemetry.observe, env, execute, health, diagnostic)
      operation.event('server.host.update.completed', { updated })
      operation.result({ updated })
      return updated
    }))
    const now = Date.now()
    if (processLogger && (detailed || phase !== lastPollPhase || now - lastPollLog >= 60_000)) {
      processLogger.info('updater.diagnostic.poll', { poll, phase, operation: identity, preparation, updated, elapsedMs: Math.round(performance.now() - started), ...memorySample() })
      lastPollLog = now; lastPollPhase = phase
    }
    return updated
  } catch (error) {
    processLogger?.error('updater.diagnostic.failure', { poll, phase, operation: identity, preparation, elapsedMs: Math.round(performance.now() - started), ...diagnosticError(error), ...memorySample() })
    throw error
  } finally {
    await telemetry.shutdown()
    const state = await journal.close()
    if (state.failure) processLogger?.error('updater.diagnostic.journal', { poll, phase, ...state.failure, ...memorySample() })
  }
}

async function main(): Promise<void> {
  const stackEnv = process.env.ICODE_STACK_ENV
  const once = process.argv.includes('--once')
  if (once) { await updateOnce(); return }
  if (!stackEnv) throw new Error('ICODE_STACK_ENV is required')
  const context = new Context()
  const logs = installLogger(context, join(dirname(stackEnv), 'logs'), 'server-updater', { secrets: [process.env.ICODE_HOST_TOKEN ?? ''] })
  processLogger = context.logger('server-updater')
  const loaded = await readFile(fileURLToPath(import.meta.url))
  processLogger.info('updater.diagnostic.start', { pid: process.pid, node: process.version, platform: process.platform, arch: process.arch,
    bundleSha256: sha256(loaded), bundleBytes: loaded.length, diagnostics: process.env.ICODE_UPDATER_DIAGNOSTICS === 'detailed' ? 'detailed' : 'normal', ...memorySample() })
  do {
    try { await updateOnce() } catch (error) { processLogger.error('server-update.failed', error) }
    if (!once) await new Promise(resolveWait => setTimeout(resolveWait, Number(process.env.ICODE_UPDATE_POLL_MS ?? 5_000)))
  } while (!once)
  await context.fiber.dispose()
  await logs.flush()
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) await main()
