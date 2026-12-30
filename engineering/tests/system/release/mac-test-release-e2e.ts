// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { downloadNpmTarball } from '../../../release/src/npm-artifacts.js'
import { extractTarSafely } from '../../../../framework/shared/archive/safe-tar.js'

function testControlOrigin(): string {
  const value = process.env.ICODE_TEST_CONTROL_ORIGIN?.trim()
  if (!value) throw new Error('ICODE_TEST_CONTROL_ORIGIN is required')
  const parsed = new URL(value)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('ICODE_TEST_CONTROL_ORIGIN must be an HTTPS origin')
  }
  return parsed.origin
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

interface Options {
  command: 'bootstrap' | 'preflight' | 'baseline' | 'release' | 'upgrade' | 'withdraw' | 'rollback' | 'cleanup' | 'run'
  controlCli: string
  context: string
  clientRoot: string
  clientId: string
  releaseRef?: string
  testIteration?: number
  clientComponent: string
  serverComponent: string
  accountClientComponent: string
  accountServerComponent: string
  baselineClientVersion?: string
  baselineServerVersion?: string
  targetClientVersion?: string
  targetServerVersion?: string
  baselineAccountClientVersion?: string
  baselineAccountServerVersion?: string
  targetAccountClientVersion?: string
  targetAccountServerVersion?: string
  evidenceFile: string
  confirmMutations: boolean
  includePlatformUpgrade: boolean
  runId?: string
}

interface InstalledComponent {
  id: string
  version: string
  desiredVersion?: string
  health?: string
  installation?: { version: string; digest?: string; artifactSha256?: string; enabled?: boolean }
}

interface InstalledHostPair {
  control: { version: string; sha256?: string }
  business: { version: string; sha256?: string }
}

interface ClientState {
  id: string
  hostname?: string
  platform: string
  health?: string
  lifecycle?: string
  components: InstalledComponent[]
}

interface Release {
  componentId: string
  version: string
  sha256: string
  npmArtifact?: { registry: string; name: string; version: string; integrity: string; tarball: string }
  source?: { ref: string; commit: string }
}

interface Evidence {
  schemaVersion: 1
  startedAt: string
  updatedAt: string
  sourceCommit?: string
  actionsRunId?: number
  cli: { path: string; version?: string; context: string }
  run?: { id: string; owner: 'mac-test-release-e2e'; status: 'running' | 'cleaning' | 'completed' | 'failed'; checkpoints: Array<{ name: string; status: 'completed' | 'failed'; at: string; error?: string }> }
  client: { id: string; root: string; hostname?: string; instance?: string; ports?: number[]; createdByRun?: boolean; ownerRunId?: string; uninstalled?: boolean }
  account?: { userId: string; username: string; ownerRunId?: string }
  ownedDeployments?: Array<{ purpose: string; previewId: string; planId?: string; terminal?: boolean }>
  components: { client: string; server: string; accountClient: string; accountServer: string; clientCore: 'client-core'; controlHost: 'control-host'; businessHost: 'business-host' }
  catalogRevisions: string[]
  baseline?: { client: InstalledComponent | null; server: InstalledComponent | null; accountClient: InstalledComponent | null; accountServer: InstalledComponent | null; hosts: InstalledHostPair }
  cleanupBaseline?: { server: InstalledComponent; accountServer: InstalledComponent; hosts: InstalledHostPair }
  target?: { client: Release; server: Release; accountClient: Release; accountServer: Release; clientCore: Release; controlHost: Release; businessHost: Release }
  upgrade?: { previewId: string; planId?: string; phases: Array<{ nodeId: string; phase: string }>; probeTraceId: string; operationId: string; telemetryRecords: number; evidenceRecords: number; relatedProblems: number; probe: Json }
  withdrawal?: { revision: string; retained: Array<{ componentId: string; version: string; integrity: string }> }
  rollback?: { previewId: string; planId?: string; phases: Array<{ nodeId: string; phase: string }>; probeTraceId: string; operationId: string; telemetryRecords: number; evidenceRecords: number; relatedProblems: number; probe: Json }
  cleanup?: { clientRevoked: boolean; accountRetained: boolean; sessionLoggedOut: boolean; serverIdentityRestored: boolean; businessServerRestored?: boolean; hostPairRestored: boolean; clientUninstalled?: boolean }
}

const terminal = new Set(['completed', 'rolled-back', 'failed', 'superseded', 'revoked'])
const failed = new Set(['rolled-back', 'failed', 'superseded', 'revoked'])

export function parseArgs(argv: string[]): Options {
  const command = argv.shift() as Options['command'] | undefined
  if (!command || !['bootstrap', 'preflight', 'baseline', 'release', 'upgrade', 'withdraw', 'rollback', 'cleanup', 'run'].includes(command)) throw new Error('usage: mac-test-release-e2e <bootstrap|preflight|baseline|release|upgrade|withdraw|rollback|cleanup|run> [options]')
  const values = new Map<string, string>()
  let confirmMutations = false
  let includePlatformUpgrade = false
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index]
    if (name === '--confirm-test-mutations') { confirmMutations = true; continue }
    if (name === '--include-platform-upgrade') { includePlatformUpgrade = true; continue }
    if (!name.startsWith('--') || !argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`invalid option: ${name}`)
    if (values.has(name)) throw new Error(`duplicate option: ${name}`)
    values.set(name, argv[++index])
  }
  const required = (name: string) => {
    const value = values.get(name)
    if (!value) throw new Error(`${name} is required`)
    return value
  }
  const optionalVersion = (name: string) => {
    const value = values.get(name)
    if (value && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)) throw new Error(`${name} must be an exact version`)
    return value
  }
  const testIteration = values.has('--test-iteration') ? Number(values.get('--test-iteration')) : undefined
  if (testIteration !== undefined && (!Number.isSafeInteger(testIteration) || testIteration < 1)) throw new Error('--test-iteration must be a positive integer')
  if (command === 'run' && (values.has('--client-root') || values.has('--client-id'))) throw new Error('run creates a fresh isolated client; --client-root and --client-id are not accepted')
  if (command === 'run') {
    required('--release-ref')
    required('--test-iteration')
    required('--baseline-client-version')
    required('--baseline-server-version')
  }
  if (command !== 'run' && (!values.get('--client-root') || !values.get('--client-id'))) throw new Error('--client-root and --client-id are required for staged commands')
  return {
    command,
    controlCli: resolve(required('--control-cli')),
    context: required('--context'),
    clientRoot: values.has('--client-root') ? resolve(required('--client-root')) : '',
    clientId: values.get('--client-id') ?? '',
    releaseRef: values.get('--release-ref'),
    testIteration,
    clientComponent: values.get('--client-component') ?? 'team-collaboration',
    serverComponent: values.get('--server-component') ?? 'team-collaboration-server',
    accountClientComponent: values.get('--account-client-component') ?? 'account-access',
    accountServerComponent: values.get('--account-server-component') ?? 'account-access-server',
    baselineClientVersion: optionalVersion('--baseline-client-version'),
    baselineServerVersion: optionalVersion('--baseline-server-version'),
    targetClientVersion: optionalVersion('--target-client-version'),
    targetServerVersion: optionalVersion('--target-server-version'),
    baselineAccountClientVersion: optionalVersion('--baseline-account-client-version'),
    baselineAccountServerVersion: optionalVersion('--baseline-account-server-version'),
    targetAccountClientVersion: optionalVersion('--target-account-client-version'),
    targetAccountServerVersion: optionalVersion('--target-account-server-version'),
    evidenceFile: resolve(required('--evidence-file')),
    confirmMutations,
    includePlatformUpgrade,
  }
}

function safeCommand(command: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync(command, args, { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(' ')} failed with exit ${result.status}: ${result.stderr.trim() || result.stdout.trim()}`)
  return result.stdout
}

async function unusedLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolveListen, reject) => server.listen(0, '127.0.0.1', resolveListen).once('error', reject))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('failed to allocate an isolated client port')
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
  return address.port
}

async function installFreshClient(options: Options): Promise<Options> {
  assertMutation(options)
  if (process.platform !== 'darwin') throw new Error('the full release E2E currently requires macOS')
  const runId = randomUUID()
  const suffix = runId.replaceAll('-', '').slice(0, 16)
  const instance = `release-e2e-${suffix}`
  const clientRoot = resolve(homedir(), `.icode-teams-test-${instance}`)
  if (existsSync(options.evidenceFile)) throw new Error('full run requires a new evidence file')
  const evidenceRelative = relative(clientRoot, options.evidenceFile)
  if (!evidenceRelative.startsWith('..') && !isAbsolute(evidenceRelative)) throw new Error('evidence file must be outside the disposable client root')
  if (existsSync(clientRoot)) throw new Error(`fresh client root already exists: ${clientRoot}`)
  const ports = [await unusedLoopbackPort(), await unusedLoopbackPort(), await unusedLoopbackPort()]
  if (new Set(ports).size !== ports.length) throw new Error('isolated client port allocation returned duplicates')
  const temporary = mkdtempSync(resolve(tmpdir(), 'icode-release-e2e-installer-'))
  const installer = resolve(temporary, 'install.sh')
  const controlOrigin = testControlOrigin()
  try {
    const response = await fetch(`${controlOrigin}/install.sh`, { signal: AbortSignal.timeout(30_000), redirect: 'error' })
    if (!response.ok) throw new Error(`test installer download failed with HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length < 1_000 || bytes.length > 2 * 1024 * 1024) throw new Error('test installer has an invalid size')
    writeFileSync(installer, bytes, { mode: 0o700, flag: 'wx' })
    safeCommand('sh', [installer, '--profile', 'test', '--server', controlOrigin, '--instance', instance, '--root', clientRoot], {
      ICODE_CORE_PORT: String(ports[0]), ICODE_DAEMON_PORT: String(ports[1]), ICODE_UI_PORT: String(ports[2]),
    })
  } catch (primary) {
    try {
      if (existsSync(clientRoot)) safeCommand('sh', [resolve('framework/client/installation/src/uninstall.sh'), '--profile', 'test', '--instance', instance, '--root', clientRoot, '--purge'])
      if (existsSync(clientRoot) && readdirSync(clientRoot).length === 0) rmdirSync(clientRoot)
    } catch (cleanup) { throw new AggregateError([primary, cleanup], 'isolated client installation failed and exact partial-install cleanup also failed') }
    throw primary
  } finally { rmSync(temporary, { recursive: true, force: true }) }
  const environment = readEnvironment(clientRoot)
  const clientId = environment.ICODE_PENDING_NODE_ID
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(clientId ?? '')
    || environment.ICODE_NODE_ID || environment.ICODE_INSTALL_INSTANCE !== instance || environment.ICODE_PROFILE !== 'test'
    || [environment.ICODE_CORE_PORT, environment.ICODE_DAEMON_PORT, environment.ICODE_UI_PORT].join(',') !== ports.join(',')) throw new Error('fresh installer did not create the expected isolated pending identity')
  return { ...options, clientRoot, clientId, runId }
}

function cli<T>(options: Options, args: string[]): T {
  const output = safeCommand(options.controlCli, [...args, '--context', options.context, '--json'])
  try { return JSON.parse(output) as T } catch { throw new Error(`Control CLI returned invalid JSON for ${args.join(' ')}`) }
}

function readEnvironment(root: string): Record<string, string> {
  const text = readFileSync(resolve(root, 'state/client.env'), 'utf8')
  const values: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue
    const split = line.indexOf('=')
    if (split > 0) values[line.slice(0, split)] = line.slice(split + 1)
  }
  return values
}

function controlCliVersion(executable: string): string {
  let directory = resolve(realpathSync(executable), '..')
  for (;;) {
    const manifest = resolve(directory, 'package.json')
    if (existsSync(manifest)) {
      const value = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; version?: string }
      if (value.name === '@icode-teams/component-control-cli' && value.version && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.version)) return value.version
    }
    const parent = resolve(directory, '..')
    if (parent === directory) break
    directory = parent
  }
  throw new Error('Control CLI is not inside an installed @icode-teams/component-control-cli package')
}

function loadEvidence(options: Options): Evidence {
  try {
    const value = JSON.parse(readFileSync(options.evidenceFile, 'utf8')) as Evidence
    if (value.schemaVersion !== 1 || value.client.id !== options.clientId || value.client.root !== options.clientRoot
      || options.runId !== undefined && (value.run?.id !== options.runId || value.client.ownerRunId !== options.runId)
      || value.cli.path !== options.controlCli || value.cli.context !== options.context
      || value.components.client !== options.clientComponent || value.components.server !== options.serverComponent
      || value.components.accountClient !== options.accountClientComponent || value.components.accountServer !== options.accountServerComponent
      || value.components.clientCore !== 'client-core' || value.components.controlHost !== 'control-host' || value.components.businessHost !== 'business-host') throw new Error('evidence identity does not match this run')
    if (value.run) {
      if (value.run.owner !== 'mac-test-release-e2e' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.run.id)
        || value.client.ownerRunId !== value.run.id || value.account && value.account.ownerRunId !== value.run.id) throw new Error('evidence resource ownership is invalid')
      options.runId ??= value.run.id
    } else if (value.ownedDeployments?.length || value.client.ownerRunId || value.account?.ownerRunId) throw new Error('owned resources require an evidence run identity')
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const now = new Date().toISOString()
    const environment = readEnvironment(options.clientRoot)
    const ports = [environment.ICODE_CORE_PORT, environment.ICODE_DAEMON_PORT, environment.ICODE_UI_PORT].map(Number)
    return { schemaVersion: 1, startedAt: now, updatedAt: now, cli: { path: options.controlCli, context: options.context },
      ...(options.runId ? { run: { id: options.runId, owner: 'mac-test-release-e2e' as const, status: 'running' as const, checkpoints: [{ name: 'client-installed', status: 'completed' as const, at: now }] } } : {}),
      client: { id: options.clientId, root: options.clientRoot, ...(options.command === 'run' ? { instance: environment.ICODE_INSTALL_INSTANCE, ports, createdByRun: true, ownerRunId: options.runId } : {}) }, ownedDeployments: [], components: { client: options.clientComponent, server: options.serverComponent,
        accountClient: options.accountClientComponent, accountServer: options.accountServerComponent, clientCore: 'client-core', controlHost: 'control-host', businessHost: 'business-host' }, catalogRevisions: [] }
  }
}

function runCheckpoint(options: Options, evidence: Evidence, name: string, status: 'completed' | 'failed' = 'completed', error?: unknown): void {
  if (!evidence.run) return
  if (options.runId && evidence.run.id !== options.runId) throw new Error('run checkpoint ownership mismatch')
  const existing = evidence.run.checkpoints.find(item => item.name === name)
  const value = { name, status, at: new Date().toISOString(), ...(error ? { error: (error instanceof Error ? error.message : String(error)).slice(0, 2048) } : {}) }
  if (existing) Object.assign(existing, value)
  else evidence.run.checkpoints.push(value)
  saveEvidence(options, evidence)
}

export function recordOwnedDeployment(evidence: Pick<Evidence, 'run' | 'ownedDeployments'>, purpose: string, previewId: string, planId?: string, terminal = false): void {
  if (!evidence.run) throw new Error('deployment ownership requires the active full-run identity')
  evidence.ownedDeployments ??= []
  const existing = evidence.ownedDeployments.find(item => item.previewId === previewId)
  if ((existing && existing.purpose !== purpose) || (existing?.planId && planId && existing.planId !== planId)) throw new Error('deployment preview ownership changed')
  if (existing) Object.assign(existing, { ...(planId ? { planId } : {}), terminal })
  else evidence.ownedDeployments.push({ purpose, previewId, ...(planId ? { planId } : {}), terminal })
}

function ownDeployment(options: Options, evidence: Evidence, purpose: string, previewId: string, planId?: string, terminal = false): void {
  if (!evidence.run || !options.runId || evidence.run.id !== options.runId) throw new Error('deployment ownership requires the active full-run identity')
  recordOwnedDeployment(evidence, purpose, previewId, planId, terminal)
  saveEvidence(options, evidence)
}

function saveEvidence(options: Options, evidence: Evidence): void {
  evidence.updatedAt = new Date().toISOString()
  const temporary = `${options.evidenceFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, options.evidenceFile)
  } catch (error) {
    try { unlinkSync(temporary) } catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanup }
    throw error
  }
}

function releaseCatalog(options: Options): { revision: string; releases: Release[]; canWithdraw: boolean } {
  const value = cli<{ revision: string; releases: Release[]; canWithdraw: boolean }>(options, ['releases', 'list'])
  if (!/^[a-f0-9]{64}$/.test(value.revision) || !Array.isArray(value.releases)) throw new Error('invalid release catalog response')
  return value
}

function findRelease(catalog: { releases: Release[] }, componentId: string, version: string): Release {
  const matches = catalog.releases.filter(item => item.componentId === componentId && item.version === version)
  if (matches.length !== 1 || !matches[0].npmArtifact?.integrity) throw new Error(`catalog does not contain one complete ${componentId}@${version}`)
  return matches[0]
}

export function serverComponents(value: unknown): InstalledComponent[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('server overview is not an object')
  const components = (value as { components?: unknown }).components
  if (!Array.isArray(components)) throw new Error('server overview does not expose current components')
  return components.filter((item): item is InstalledComponent => Boolean(item && typeof item === 'object'
    && typeof (item as { id?: unknown }).id === 'string' && typeof (item as { version?: unknown }).version === 'string'))
}

function serverHostPair(value: unknown): InstalledHostPair {
  let found: InstalledHostPair | undefined
  const visit = (item: unknown) => {
    if (Array.isArray(item)) return item.forEach(visit)
    if (!item || typeof item !== 'object') return
    const record = item as Record<string, unknown>
    if (record.id === 'server-hosts' && record.hosts && typeof record.hosts === 'object') {
      const hosts = record.hosts as { control?: { version?: unknown; sha256?: unknown }; business?: { version?: unknown; sha256?: unknown } }
      if (typeof hosts.control?.version === 'string' && typeof hosts.business?.version === 'string') found = {
        control: { version: hosts.control.version, ...(typeof hosts.control.sha256 === 'string' ? { sha256: hosts.control.sha256 } : {}) },
        business: { version: hosts.business.version, ...(typeof hosts.business.sha256 === 'string' ? { sha256: hosts.business.sha256 } : {}) },
      }
    }
    Object.values(record).forEach(visit)
  }
  visit(value)
  if (!found) throw new Error('server overview does not expose the installed Control and Business Host pair')
  return found
}

export function assertArchivedInstallations(components: InstalledComponent[], catalog: { releases: Release[] }): void {
  const releases = new Map(catalog.releases.map(item => [`${item.componentId}@${item.version}`, item]))
  const checked = new Set<string>()
  for (const component of components) {
    if (!component.installation) continue
    const identity = `${component.id}@${component.version}`
    if (checked.has(identity)) continue
    checked.add(identity)
    const release = releases.get(identity)
    if (!release || !component.installation.artifactSha256 || component.installation.version !== component.version
      || component.installation.artifactSha256 !== release.sha256) throw new Error(`server installation is not backed by an exact archived release: ${identity}`)
  }
}

function preflightServerArchive(options: Options, evidence: Evidence): void {
  const catalog = releaseCatalog(options)
  assertArchivedInstallations(serverComponents(cli<Json>(options, ['server', 'overview'])), catalog)
  if (!evidence.catalogRevisions.includes(catalog.revision)) evidence.catalogRevisions.push(catalog.revision)
  saveEvidence(options, evidence)
}

function changedComponent(host: { components?: Array<{ change?: boolean; release?: Release; baseline?: InstalledComponent | null }> }, id: string) {
  return host.components?.find(item => item.change && item.release?.componentId === id)
}

function assertMutation(options: Options): void {
  if (!options.confirmMutations) throw new Error('state-changing commands require --confirm-test-mutations')
}

interface AccountSecret { userId: string; username: string; password: string }
type AccountCredentials = Pick<AccountSecret, 'username' | 'password'>


export function saveRegistrationCredentials(options: Options, evidence: Evidence, credentials: AccountCredentials): void {
  assertMutation(options)
  writeFileSync(`${options.evidenceFile}.account-secret.json`, JSON.stringify({ schema: 1, clientId: options.clientId,
    clientRoot: options.clientRoot, ownerRunId: evidence.run?.id ?? null, ...credentials }), { mode: 0o600, flag: 'wx' })
}

export function loadRegistrationCredentials(options: Options, evidence: Evidence): AccountSecret | undefined {
  const file = `${options.evidenceFile}.account-secret.json`
  let metadata: ReturnType<typeof lstatSync>
  try { metadata = lstatSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) throw new Error('registration credentials require a private regular file')
  const value = JSON.parse(readFileSync(file, 'utf8'))
  if (value.schema !== 1 || value.clientId !== options.clientId || value.clientRoot !== options.clientRoot
    || value.ownerRunId !== (evidence.run?.id ?? null) || typeof value.username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(value.username)
    || typeof value.password !== 'string' || value.password.length < 12 || value.password.length > 256
    || evidence.account && evidence.account.username !== value.username) throw new Error('registration credentials ownership mismatch')
  return { userId: evidence.account?.userId ?? '', username: value.username, password: value.password }
}

export function assertRegistrationCleanupReady(account: Evidence['account'], secret?: AccountSecret): void {
  if (secret && !account) throw new Error('registration outcome is unresolved; retain the isolated client and private credentials for exact recovery')
}

export async function accountCall(options: Options, input: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
  const environment = readEnvironment(options.clientRoot)
  const port = Number(environment.ICODE_CORE_PORT)
  const credential = environment.ICODE_LOCAL_CREDENTIAL
  if (!Number.isSafeInteger(port) || !credential) throw new Error('client root has incomplete local account configuration')
  const response = await fetch(`http://127.0.0.1:${port}/api/bundles/account-access/call`, { method: 'POST', signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(input) })
  const body = await response.json() as Record<string, any>
  return { status: response.status, body }
}

async function recoverRegisteredAccount(options: Options, evidence: Evidence, username: string): Promise<boolean> {
  const status = await accountCall(options, { action: 'status' })
  const account = status.body.result?.account as { userId?: unknown; username?: unknown } | undefined
  if (status.status !== 200 || typeof account?.userId !== 'string' || account.username !== username) return false
  evidence.account = { userId: account.userId, username, ...(options.runId ? { ownerRunId: options.runId } : {}) }
  saveEvidence(options, evidence)
  return true
}

export async function bootstrapAccount(options: Options, evidence: Evidence, credentials?: AccountCredentials): Promise<AccountSecret> {
  assertMutation(options)
  const environment = readEnvironment(options.clientRoot)
  if (environment.ICODE_PROFILE !== 'test' || environment.ICODE_PENDING_NODE_ID !== options.clientId || environment.ICODE_NODE_ID) throw new Error('bootstrap requires one fresh pending test client identity')
  const username = credentials?.username ?? `release-e2e-${evidence.run?.id.replaceAll('-', '').slice(0, 12) ?? Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  const password = credentials?.password ?? randomBytes(32).toString('base64url')
  saveRegistrationCredentials(options, evidence, { username, password })
  let registered: Awaited<ReturnType<typeof accountCall>>
  try { registered = await accountCall(options, { action: 'register', username, password }) } catch (primary) {
    try { await recoverRegisteredAccount(options, evidence, username) }
    catch (recovery) { throw new AggregateError([primary, recovery], 'temporary account registration failed and local identity recovery also failed') }
    throw primary
  }
  const result = registered.body.result as { account?: { userId?: string; username?: string }; device?: { nodeId?: string; bound?: boolean } } | undefined
  if (registered.status !== 200 || !result?.account?.userId || result.account.username !== username) {
    await recoverRegisteredAccount(options, evidence, username)
    throw new Error(`temporary account registration failed (${registered.status})`)
  }
  evidence.account = { userId: result.account.userId, username, ...(evidence.run ? { ownerRunId: evidence.run.id } : {}) }
  saveEvidence(options, evidence)
  if (result.device?.nodeId !== options.clientId || result.device.bound !== true) throw new Error(`temporary account registration did not bind the pending client (${registered.status})`)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const current = readEnvironment(options.clientRoot)
    if (current.ICODE_NODE_ID === options.clientId && !current.ICODE_PENDING_NODE_ID) break
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  const committed = readEnvironment(options.clientRoot)
  if (committed.ICODE_NODE_ID !== options.clientId || committed.ICODE_PENDING_NODE_ID) throw new Error('temporary account registration did not atomically commit the client identity')
  return { userId: result.account.userId, username, password }
}

function waitForReadyClient(options: Options): ClientState {
  const deadline = Date.now() + 60_000
  let selected: ClientState | undefined
  while (Date.now() < deadline) {
    const matches = cli<ClientState[]>(options, ['clients', 'list']).filter(item => item.id === options.clientId)
    if (matches.length > 1) throw new Error('selected client is duplicated')
    selected = matches[0]
    if (selected?.platform === 'darwin' && selected.lifecycle === 'active' && selected.health === 'healthy') return selected
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  }
  if (!selected) throw new Error('selected client is missing after waiting for registration visibility')
  throw new Error(`selected client did not become an active healthy macOS client (platform=${selected.platform}, lifecycle=${selected.lifecycle}, health=${selected.health})`)
}

function preflight(options: Options, evidence: Evidence): { client: ClientState; server: InstalledComponent[]; catalog: ReturnType<typeof releaseCatalog> } {
  const environment = readEnvironment(options.clientRoot)
  if (environment.ICODE_PROFILE !== 'test') throw new Error('client root is not bound to the test profile')
  if (!environment.ICODE_INSTALL_INSTANCE) throw new Error('client root is not a named macOS installation instance')
  if (environment.ICODE_NODE_ID !== options.clientId) throw new Error('client root node identity does not match --client-id')
  if (new URL(environment.ICODE_SERVER_URL).origin !== testControlOrigin()) throw new Error('client root is not bound to the documented test Control origin')
  evidence.cli.version = controlCliVersion(options.controlCli)
  const client = waitForReadyClient(options)
  if (client.components.some(item => item.desiredVersion)) throw new Error('selected client already has a pending desired version')
  const deployments = cli<{ executions: Array<{ plan: { id: string; hosts: Array<{ nodeId: string }> }; hosts: Array<{ nodeId: string; phase: string }> }> }>(options, ['deployments', 'list'])
  const conflicts = deployments.executions.filter(execution => execution.hosts.some(host => !terminal.has(host.phase))
    && execution.plan.hosts.some(host => host.nodeId === options.clientId || host.nodeId === 'server'))
  if (conflicts.length) throw new Error(`client or shared server has a non-terminal deployment: ${conflicts.map(item => item.plan.id).join(', ')}`)
  const overview = cli<Json>(options, ['server', 'overview'])
  const server = serverComponents(overview)
  const hosts = serverHostPair(overview)
  const catalog = releaseCatalog(options)
  if (!evidence.catalogRevisions.includes(catalog.revision)) evidence.catalogRevisions.push(catalog.revision)
  evidence.client.hostname = client.hostname
  evidence.baseline ??= {
    client: client.components.find(item => item.id === options.clientComponent) ?? null,
    server: server.find(item => item.id === options.serverComponent) ?? null,
    accountClient: client.components.find(item => item.id === options.accountClientComponent) ?? null,
    accountServer: server.find(item => item.id === options.accountServerComponent) ?? null,
    hosts,
  }
  saveEvidence(options, evidence)
  return { client, server, catalog }
}

function release(options: Options, evidence: Evidence): void {
  assertMutation(options)
  if (!options.releaseRef || !options.testIteration) throw new Error('release requires --release-ref and --test-iteration')
  const commit = safeCommand('git', ['rev-parse', `${options.releaseRef}^{commit}`]).trim()
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('release ref did not resolve to a commit')
  const business = [options.clientComponent, options.serverComponent, options.accountClientComponent, options.accountServerComponent]
  const platform = ['client-core', 'control-host', 'business-host']
  const expected = [...business, ...(options.includePlatformUpgrade ? platform : [])]
  const output = safeCommand('npm', ['run', 'package:release', '--', '--ref', options.releaseRef, '--channel', 'test', '--scope', expected.join(','), '--test-iteration', String(options.testIteration)])
  const run = output.match(/https:\/\/github\.com\/[^\s]+\/actions\/runs\/(\d+)/)?.[1]
  const source = output.match(/请求源提交:\s*([a-f0-9]{40})/)?.[1] ?? output.match(/源提交:\s*([a-f0-9]{40})/)?.[1]
  if (!run || source !== commit) throw new Error('release output did not prove the expected source commit and Actions run')
  evidence.sourceCommit = commit
  evidence.actionsRunId = Number(run)
  const catalog = releaseCatalog(options)
  if (!evidence.catalogRevisions.includes(catalog.revision)) evidence.catalogRevisions.push(catalog.revision)
  const sourceReleases = catalog.releases.filter(item => item.source?.commit === commit && item.version.endsWith(`-test.${options.testIteration}`))
  const unexpected = sourceReleases.filter(item => !expected.includes(item.componentId))
  if (unexpected.length || !sourceReleases.length) throw new Error(`release source commit produced an empty or unexpected component set: ${sourceReleases.map(item => item.componentId).join(', ')}`)
  const clients = cli<ClientState[]>(options, ['clients', 'list'])
  const selected = clients.find(item => item.id === options.clientId)
  const overview = cli<Json>(options, ['server', 'overview'])
  const installedServer = serverComponents(overview)
  const installedHosts = serverHostPair(overview)
  const target = (id: string, baseline?: string) => sourceReleases.find(item => item.componentId === id) ?? (baseline && findRelease(catalog, id, baseline))
  const client = target(options.clientComponent, selected?.components.find(item => item.id === options.clientComponent)?.version)
  const server = target(options.serverComponent, installedServer.find(item => item.id === options.serverComponent)?.version)
  const accountClient = target(options.accountClientComponent, selected?.components.find(item => item.id === options.accountClientComponent)?.version)
  const accountServer = target(options.accountServerComponent, installedServer.find(item => item.id === options.accountServerComponent)?.version)
  const clientCore = target('client-core', selected?.components.find(item => item.id === 'client-core')?.version)
  const controlHost = target('control-host', installedHosts.control.version)
  const businessHost = target('business-host', installedHosts.business.version)
  if (!client || !server || !accountClient || !accountServer || !clientCore || !controlHost || !businessHost) throw new Error('release target does not contain complete new or reused component identities')
  evidence.target = { client, server, accountClient, accountServer, clientCore, controlHost, businessHost }
  saveEvidence(options, evidence)
}

function exactTargets(clientVersion: string, serverVersion: string, options: Options): string {
  return `${options.clientComponent}@${clientVersion},${options.serverComponent}@${serverVersion}`
}

function upgradeTargets(clientVersion: string, serverVersion: string, accountClientVersion: string, accountServerVersion: string, clientCoreVersion: string, controlHostVersion: string, businessHostVersion: string, options: Options): string {
  return `${exactTargets(clientVersion, serverVersion, options)},${options.accountClientComponent}@${accountClientVersion},${options.accountServerComponent}@${accountServerVersion},client-core@${clientCoreVersion},control-host@${controlHostVersion},business-host@${businessHostVersion}`
}

function executeDeployment(options: Options, evidence: Evidence, purpose: string, clientVersion: string, serverVersion: string, required: 'client' | 'both' = 'both', identity?: [string, string], hosts?: [string, string], clientCoreVersion?: string) {
  const targets = [exactTargets(clientVersion, serverVersion, options), ...(identity ? [`${options.accountClientComponent}@${identity[0]},${options.accountServerComponent}@${identity[1]}`] : []),
    ...(clientCoreVersion ? [`client-core@${clientCoreVersion}`] : []), ...(hosts ? [`control-host@${hosts[0]},business-host@${hosts[1]}`] : [])].join(',')
  const preview = cli<{ id: string; catalogRevision: string; plan?: { id: string; hosts: Array<{ nodeId: string; components?: Array<{ change?: boolean; release?: Release }> }> } }>(options,
    ['deployments', 'preview', '--clients', options.clientId, '--scope', 'all', '--targets', targets, ...(clientCoreVersion ? ['--auto-confirm-core'] : [])])
  const plan = preview.plan
  if (!plan) throw new Error('deployment preview has no frozen plan')
  const clientHost = plan.hosts.find(host => host.nodeId === options.clientId)
  const serverHost = plan.hosts.find(host => host.nodeId === 'server')
  const currentClient = cli<ClientState[]>(options, ['clients', 'list']).find(item => item.id === options.clientId)
  const currentServer = serverComponents(cli<Json>(options, ['server', 'overview']))
  const needsClient = currentClient?.components.find(item => item.id === options.clientComponent)?.version !== clientVersion
  const needsServer = currentServer.find(item => item.id === options.serverComponent)?.version !== serverVersion
  if (needsClient && (!clientHost || !changedComponent(clientHost, options.clientComponent))) throw new Error('deployment preview did not freeze the requested client component change')
  if (required === 'both' && needsServer && (!serverHost || !changedComponent(serverHost, options.serverComponent))) throw new Error('deployment preview did not freeze the requested server component change')
  if (identity && ((currentClient?.components.find(item => item.id === options.accountClientComponent)?.version !== identity[0] && (!clientHost || !changedComponent(clientHost, options.accountClientComponent)))
    || (currentServer.find(item => item.id === options.accountServerComponent)?.version !== identity[1] && (!serverHost || !changedComponent(serverHost, options.accountServerComponent))))) throw new Error('deployment preview did not freeze every required identity component change')
  if (clientCoreVersion && currentClient?.components.find(item => item.id === 'client-core')?.version !== clientCoreVersion
    && (!clientHost || !changedComponent(clientHost, 'client-core'))) throw new Error('deployment preview did not freeze the required Core change')
  if (hosts) {
    const currentHosts = serverHostPair(cli<Json>(options, ['server', 'overview']))
    if ((currentHosts.control.version !== hosts[0] && (!serverHost || !changedComponent(serverHost, 'control-host')))
      || (currentHosts.business.version !== hosts[1] && (!serverHost || !changedComponent(serverHost, 'business-host')))) throw new Error('deployment preview did not freeze every explicitly requested Host component')
  }
  ownDeployment(options, evidence, purpose, preview.id, plan.id)
  cli<Json>(options, ['deployments', 'start', '--id', preview.id])
  const result = cli<{ plan: { id: string }; hosts: Array<{ nodeId: string; phase: string }> }>(options, ['deployments', 'wait', '--id', preview.id, '--timeout', '900'])
  if (result.hosts.some(host => failed.has(host.phase)) || result.hosts.some(host => host.phase !== 'completed')) throw new Error('deployment did not complete on every host')
  ownDeployment(options, evidence, purpose, preview.id, result.plan.id, true)
  return { previewId: preview.id, planId: result.plan.id, phases: result.hosts.map(({ nodeId, phase }) => ({ nodeId, phase })) }
}

function establishBaseline(options: Options, evidence: Evidence): void {
  assertMutation(options)
  if (!options.baselineClientVersion || !options.baselineServerVersion) throw new Error('baseline requires --baseline-client-version and --baseline-server-version')
  const catalog = releaseCatalog(options)
  findRelease(catalog, options.clientComponent, options.baselineClientVersion)
  findRelease(catalog, options.serverComponent, options.baselineServerVersion)
  executeDeployment(options, evidence, 'baseline', options.baselineClientVersion, options.baselineServerVersion, 'client')
  verifyFinalState(options, options.baselineClientVersion, options.baselineServerVersion)
  const clients = cli<ClientState[]>(options, ['clients', 'list'])
  const overview = cli<Json>(options, ['server', 'overview'])
  const server = serverComponents(overview)
  evidence.baseline = {
    client: clients.find(item => item.id === options.clientId)?.components.find(item => item.id === options.clientComponent) ?? null,
    server: server.find(item => item.id === options.serverComponent) ?? null,
    accountClient: clients.find(item => item.id === options.clientId)?.components.find(item => item.id === options.accountClientComponent) ?? null,
    accountServer: server.find(item => item.id === options.accountServerComponent) ?? null,
    hosts: serverHostPair(overview),
  }
  if (!evidence.baseline.client || !evidence.baseline.server || !evidence.baseline.accountClient || !evidence.baseline.accountServer) throw new Error('baseline deployment did not establish all probe and identity component baselines')
  saveEvidence(options, evidence)
}

export async function probe(options: Options, expectedClient: string, expectedServer: string, expectedAccount?: Evidence['account']): Promise<{ traceId: string; value: Json }> {
  const status = await accountCall(options, { action: 'status' })
  const account = status.body.result?.account as { userId?: unknown; username?: unknown } | undefined
  if (status.status !== 200 || !account || typeof account.userId !== 'string' || !account.userId
    || typeof account.username !== 'string' || !account.username
    || expectedAccount && (account.userId !== expectedAccount.userId || account.username !== expectedAccount.username)) throw new Error('probe account identity does not match the current run')
  const refreshed = await accountCall(options, { action: 'refresh' })
  const result = refreshed.body.result
  if (refreshed.status !== 200 || result?.account?.userId !== account.userId || result?.account?.username !== account.username
    || result?.device?.nodeId !== options.clientId || result?.device?.bound !== true) throw new Error('probe account refresh did not preserve the account and bound device')
  const environment = readEnvironment(options.clientRoot)
  const port = Number(environment.ICODE_CORE_PORT)
  const credential = environment.ICODE_LOCAL_CREDENTIAL
  if (!Number.isSafeInteger(port) || !credential) throw new Error('client root has incomplete local probe configuration')
  const inventoryResponse = await fetch(`http://127.0.0.1:${port}/api/components`, {
    headers: { authorization: `Bearer ${credential}`, connection: 'close' }, signal: AbortSignal.timeout(30_000),
  })
  if (!inventoryResponse.ok) throw new Error(`client probe inventory failed with HTTP ${inventoryResponse.status}`)
  const inventory = await inventoryResponse.json() as { components: Array<{ id: string; version: string; health: string }> }
  if (!inventory.components.some(item => item.id === options.clientComponent && item.version === expectedClient && item.health === 'healthy')) {
    throw new Error('business probe did not find the expected healthy client version')
  }
  const traceId = randomBytes(16).toString('hex')
  const response = await fetch(`http://127.0.0.1:${port}/api/bundles/${options.clientComponent}/call`, { method: 'POST', signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', connection: 'close', traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01` },
    body: JSON.stringify({ action: 'status' }) })
  if (!response.ok) throw new Error(`business probe failed with HTTP ${response.status}`)
  const value = await response.json() as { result?: { available?: boolean; version?: string; userId?: string } }
  if (value.result?.available !== true || value.result.version !== expectedServer || value.result.userId !== account.userId) throw new Error('business probe did not execute the expected authenticated server version')
  return { traceId, value: value as Json }
}

function correlatedEvidence(options: Options, traceId: string) {
  const deadline = Date.now() + 30_000
  let telemetry: Array<{ operationId?: string; componentId?: string }> = []
  while (Date.now() < deadline) {
    telemetry = cli<Array<{ operationId?: string; componentId?: string }>>(options, ['telemetry', 'list', '--trace-id', traceId])
    if (telemetry.some(item => item.componentId === options.clientComponent) && telemetry.some(item => item.componentId === options.serverComponent)) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  }
  const operationIds = [...new Set(telemetry.map(item => item.operationId).filter((item): item is string => Boolean(item)))]
  if (operationIds.length !== 1) throw new Error('business probe telemetry did not correlate both components to one operation')
  const operations = cli<{ items: Json[]; total: number; truncated: boolean }>(options, ['evidence', 'operations-query', '--operation-id', operationIds[0]])
  if (operations.truncated) throw new Error('business probe operation evidence is truncated')
  if (!operations.items.length) throw new Error('business probe has no operation evidence')
  const problems = cli<{ items: Json[]; total: number; truncated: boolean }>(options, ['evidence', 'problems'])
  if (problems.truncated) throw new Error('business probe problem evidence is truncated; absence is not proven')
  const needles = [traceId, operationIds[0]]
  const related = problems.items.filter(problem => needles.some(needle => JSON.stringify(problem).includes(needle)))
  if (related.length) throw new Error('business probe produced an aggregated problem')
  return { operationId: operationIds[0], telemetryRecords: telemetry.length, evidenceRecords: operations.total, relatedProblems: related.length }
}

function verifyFinalState(options: Options, expectedClient: string, expectedServer: string, identity?: [string, string]): void {
  const clients = cli<ClientState[]>(options, ['clients', 'list'])
  const selected = clients.find(item => item.id === options.clientId)
  const client = selected?.components.find(item => item.id === options.clientComponent)
  const serverComponentsNow = serverComponents(cli<Json>(options, ['server', 'overview']))
  const server = serverComponentsNow.find(item => item.id === options.serverComponent)
  if (client?.version !== expectedClient || client.installation?.version !== expectedClient || client.health !== 'healthy') throw new Error('client did not report the expected healthy installed version')
  if (server?.version !== expectedServer || server.health !== 'healthy') throw new Error('server did not report the expected healthy installed version')
  if (identity) {
    const accountClient = selected?.components.find(item => item.id === options.accountClientComponent)
    const accountServer = serverComponentsNow.find(item => item.id === options.accountServerComponent)
    if (accountClient?.version !== identity[0] || accountClient.installation?.version !== identity[0] || accountClient.health !== 'healthy') throw new Error('client identity component did not report the expected healthy installed version')
    if (accountServer?.version !== identity[1] || accountServer.health !== 'healthy') throw new Error('server identity component did not report the expected healthy installed version')
  }
}

function targetVersions(options: Options, evidence: Evidence): [string, string] {
  const client = options.targetClientVersion ?? evidence.target?.client.version
  const server = options.targetServerVersion ?? evidence.target?.server.version
  if (!client || !server) throw new Error('target versions are missing; run release or pass exact target versions')
  return [client, server]
}

function targetIdentityVersions(options: Options, evidence: Evidence): [string, string] {
  const client = options.targetAccountClientVersion ?? evidence.target?.accountClient.version
  const server = options.targetAccountServerVersion ?? evidence.target?.accountServer.version
  if (!client || !server) throw new Error('target identity versions are missing; run release or pass exact target account versions')
  return [client, server]
}

function targetHostVersions(evidence: Evidence): [string, string] {
  const control = evidence.target?.controlHost.version
  const business = evidence.target?.businessHost.version
  if (!control || !business) throw new Error('target Host versions are missing; run release before upgrade')
  return [control, business]
}

function targetClientCoreVersion(evidence: Evidence): string {
  const version = evidence.target?.clientCore.version
  if (!version) throw new Error('target Core version is missing; run release before upgrade')
  return version
}

function baselineVersions(options: Options, evidence: Evidence): [string, string] {
  const client = options.baselineClientVersion ?? evidence.baseline?.client?.version
  const server = options.baselineServerVersion ?? evidence.baseline?.server?.version
  if (!client || !server) throw new Error('rollback requires exact baseline versions; establish the probe pair baseline or pass both baseline versions')
  return [client, server]
}

function baselineIdentityServerVersion(options: Options, evidence: Evidence): string {
  const version = options.baselineAccountServerVersion ?? evidence.cleanupBaseline?.accountServer.version ?? evidence.baseline?.accountServer?.version
  if (!version) throw new Error('identity cleanup requires the exact account server baseline version')
  return version
}

function restoreIdentityServer(options: Options, evidence: Evidence): void {
  restoreServerComponent(options, evidence, options.accountServerComponent, baselineIdentityServerVersion(options, evidence), 'restore-identity-server')
}

function restoreServerComponent(options: Options, evidence: Evidence, componentId: string, version: string, purpose: string): void {
  const current = serverComponents(cli<Json>(options, ['server', 'overview'])).find(item => item.id === componentId)
  if (current?.version === version && current.health === 'healthy') return
  findRelease(releaseCatalog(options), componentId, version)
  const preview = cli<{ id: string; plan?: { id: string; hosts: Array<{ nodeId: string; components?: Array<{ change?: boolean; release?: Release }> }> } }>(options,
    ['deployments', 'preview', '--scope', 'server', '--targets', `${componentId}@${version}`])
  const server = preview.plan?.hosts.find(host => host.nodeId === 'server')
  if (!preview.plan || !server || !changedComponent(server, componentId)) throw new Error('baseline preview did not freeze the requested server change')
  ownDeployment(options, evidence, purpose, preview.id, preview.plan.id)
  cli<Json>(options, ['deployments', 'start', '--id', preview.id])
  const result = cli<{ hosts: Array<{ nodeId: string; phase: string }> }>(options, ['deployments', 'wait', '--id', preview.id, '--timeout', '900'])
  if (result.hosts.some(host => host.phase !== 'completed')) throw new Error('identity server baseline restoration did not complete')
  ownDeployment(options, evidence, purpose, preview.id, preview.plan.id, true)
  const installed = serverComponents(cli<Json>(options, ['server', 'overview'])).find(item => item.id === componentId)
  if (installed?.version !== version || installed.health !== 'healthy') throw new Error('identity server did not restart healthy on its baseline version')
}

function restoreHostPair(options: Options, evidence: Evidence): void {
  const baseline = evidence.cleanupBaseline?.hosts ?? evidence.baseline?.hosts
  if (!baseline) throw new Error('Host cleanup requires an exact restoration baseline')
  const current = serverHostPair(cli<Json>(options, ['server', 'overview']))
  if (current.control.version === baseline.control.version && current.business.version === baseline.business.version
    && (!baseline.control.sha256 || current.control.sha256 === baseline.control.sha256)
    && (!baseline.business.sha256 || current.business.sha256 === baseline.business.sha256)) return
  findRelease(releaseCatalog(options), 'control-host', baseline.control.version)
  findRelease(releaseCatalog(options), 'business-host', baseline.business.version)
  const preview = cli<{ id: string; plan?: { id: string; hosts: Array<{ nodeId: string; components?: Array<{ change?: boolean; release?: Release }> }> } }>(options,
    ['deployments', 'preview', '--scope', 'server', '--targets', `control-host@${baseline.control.version},business-host@${baseline.business.version}`])
  const server = preview.plan?.hosts.find(host => host.nodeId === 'server')
  if (!preview.plan || !server || !changedComponent(server, 'control-host') || !changedComponent(server, 'business-host')) throw new Error('Host baseline preview did not freeze the complete Control and Business pair')
  ownDeployment(options, evidence, 'restore-host-pair', preview.id, preview.plan.id)
  cli<Json>(options, ['deployments', 'start', '--id', preview.id])
  const result = cli<{ hosts: Array<{ phase: string }> }>(options, ['deployments', 'wait', '--id', preview.id, '--timeout', '900'])
  if (result.hosts.some(host => host.phase !== 'completed')) throw new Error('Control and Business Host baseline restoration did not complete')
  ownDeployment(options, evidence, 'restore-host-pair', preview.id, preview.plan.id, true)
  const restored = serverHostPair(cli<Json>(options, ['server', 'overview']))
  if (restored.control.version !== baseline.control.version || restored.business.version !== baseline.business.version
    || baseline.control.sha256 && restored.control.sha256 !== baseline.control.sha256
    || baseline.business.sha256 && restored.business.sha256 !== baseline.business.sha256) throw new Error('Control and Business Hosts did not restore the exact pre-run baseline')
}

export function cleanupRestorationBaseline(evidence: Pick<Evidence, 'baseline' | 'cleanupBaseline' | 'upgrade'>): Evidence['cleanupBaseline'] | undefined {
  if (evidence.cleanupBaseline) return evidence.cleanupBaseline
  if (!evidence.upgrade || !evidence.baseline?.accountServer || !evidence.baseline.server) return undefined
  return { server: evidence.baseline.server, accountServer: evidence.baseline.accountServer, hosts: evidence.baseline.hosts }
}

function captureCleanupBaseline(options: Options, evidence: Evidence): void {
  if (evidence.cleanupBaseline) return
  const completedRunBaseline = cleanupRestorationBaseline(evidence)
  const overview = completedRunBaseline ? undefined : cli<Json>(options, ['server', 'overview'])
  const accountServer = completedRunBaseline?.accountServer ?? serverComponents(overview!).find(item => item.id === options.accountServerComponent)
  const server = completedRunBaseline?.server ?? serverComponents(overview!).find(item => item.id === options.serverComponent)
  if (!server?.installation?.artifactSha256 || server.installation.version !== server.version || server.health !== 'healthy') throw new Error('business cleanup requires a verified healthy server restoration baseline')
  if (!accountServer?.installation?.artifactSha256 || accountServer.installation.version !== accountServer.version || accountServer.health !== 'healthy') throw new Error('identity cleanup requires a verified healthy account server restoration baseline')
  const hosts = completedRunBaseline?.hosts ?? serverHostPair(overview!)
  const catalog = releaseCatalog(options)
  const accountRelease = findRelease(catalog, options.accountServerComponent, accountServer.version)
  const serverRelease = findRelease(catalog, options.serverComponent, server.version)
  const controlRelease = findRelease(catalog, 'control-host', hosts.control.version)
  const businessRelease = findRelease(catalog, 'business-host', hosts.business.version)
  if (serverRelease.sha256 !== server.installation.artifactSha256 || accountRelease.sha256 !== accountServer.installation.artifactSha256
    || hosts.control.sha256 !== controlRelease.sha256 || hosts.business.sha256 !== businessRelease.sha256) throw new Error('cleanup restoration baseline differs from the archived release identities')
  evidence.cleanupBaseline = { server, accountServer, hosts }
  if (!evidence.catalogRevisions.includes(catalog.revision)) evidence.catalogRevisions.push(catalog.revision)
  saveEvidence(options, evidence)
}

function preserveRunCleanupBaseline(options: Options, evidence: Evidence): void {
  if (evidence.cleanupBaseline) return
  if (!evidence.baseline?.accountServer || !evidence.baseline.server) throw new Error('full release E2E cleanup requires the exact pre-run business and identity baselines')
  evidence.cleanupBaseline = { server: evidence.baseline.server, accountServer: evidence.baseline.accountServer, hosts: evidence.baseline.hosts }
  saveEvidence(options, evidence)
}

type ListedExecution = { requestId?: string; plan: { id: string; hosts: Array<{ nodeId: string }> }; hosts: Array<{ nodeId: string; phase: string }> }
export function ownedRunningDeployments(evidence: Pick<Evidence, 'run' | 'ownedDeployments'>, executions: ListedExecution[], clientId: string): ListedExecution[] {
  if (!evidence.run) throw new Error('deployment cleanup requires an exact run identity')
  const resourceNodes = new Set([clientId, 'server'])
  const running = executions.filter(execution => execution.hosts.some(host => resourceNodes.has(host.nodeId) && !terminal.has(host.phase)))
  const owned = new Set((evidence.ownedDeployments ?? []).flatMap(item => [item.previewId, item.planId].filter((id): id is string => Boolean(id))))
  const foreign = running.filter(execution => !owned.has(execution.requestId ?? '') && !owned.has(execution.plan.id))
  if (foreign.length) throw new Error(`refusing to settle deployments not owned by run ${evidence.run.id}: ${foreign.map(item => item.plan.id).join(', ')}`)
  return running
}

function settleOwnedDeployments(options: Options, evidence: Evidence): void {
  const deployments = cli<{ executions: Array<{ requestId?: string; plan: { id: string; hosts: Array<{ nodeId: string }> }; hosts: Array<{ nodeId: string; phase: string }> }> }>(options, ['deployments', 'list'])
  const running = ownedRunningDeployments(evidence, deployments.executions, options.clientId)
  for (const execution of running) {
    const result = cli<{ hosts: Array<{ nodeId: string; phase: string }> }>(options, ['deployments', 'wait', '--id', execution.requestId ?? execution.plan.id, '--timeout', '900'])
    if (result.hosts.some(host => [options.clientId, 'server'].includes(host.nodeId) && !terminal.has(host.phase))) throw new Error(`owned deployment did not reach a terminal state: ${execution.plan.id}`)
  }
}

function verifyIdentityState(options: Options, clientVersion: string, serverVersion: string): void {
  const client = cli<ClientState[]>(options, ['clients', 'list']).find(item => item.id === options.clientId)?.components.find(item => item.id === options.accountClientComponent)
  const server = serverComponents(cli<Json>(options, ['server', 'overview'])).find(item => item.id === options.accountServerComponent)
  if (client?.version !== clientVersion || client.installation?.version !== clientVersion || client.health !== 'healthy'
    || server?.version !== serverVersion || server.health !== 'healthy') throw new Error('identity components did not reach the required healthy versions')
}

function uninstallFreshClient(options: Options, evidence: Evidence): void {
  if (!evidence.run || evidence.client.ownerRunId !== evidence.run.id || !evidence.client.createdByRun || !evidence.client.instance
    || evidence.client.root !== options.clientRoot || evidence.client.id !== options.clientId) throw new Error('refusing to uninstall a client not owned by this run')
  if (evidence.client.uninstalled && !existsSync(options.clientRoot)) return
  const environment = readEnvironment(options.clientRoot)
  if (environment.ICODE_INSTALL_INSTANCE !== evidence.client.instance || environment.ICODE_PROFILE !== 'test') throw new Error('client installation ownership changed before uninstall')
  const expectedPrefix = resolve(homedir(), '.icode-teams-test-release-e2e-')
  if (!options.clientRoot.startsWith(expectedPrefix)) throw new Error('refusing an unexpected disposable client root')
  safeCommand('sh', [resolve('framework/client/installation/src/uninstall.sh'), '--profile', 'test', '--instance', evidence.client.instance, '--root', options.clientRoot, '--purge'])
  if (existsSync(options.clientRoot)) {
    const remaining = readdirSync(options.clientRoot)
    if (remaining.length) throw new Error(`client uninstaller retained unexpected data: ${remaining.join(', ')}`)
    rmdirSync(options.clientRoot)
  }
  evidence.client.uninstalled = true
}

async function upgrade(options: Options, evidence: Evidence): Promise<void> {
  assertMutation(options)
  const [client, server] = targetVersions(options, evidence)
  const identity = targetIdentityVersions(options, evidence)
  const clientCore = targetClientCoreVersion(evidence)
  const hosts = targetHostVersions(evidence)
  const execution = executeDeployment(options, evidence, 'upgrade', client, server, 'both', identity,
    options.includePlatformUpgrade ? hosts : undefined, options.includePlatformUpgrade ? clientCore : undefined)
  verifyFinalState(options, client, server, identity)
  if (options.includePlatformUpgrade) {
    const installedCore = cli<ClientState[]>(options, ['clients', 'list']).find(item => item.id === options.clientId)?.components.find(item => item.id === 'client-core')
    if (installedCore?.version !== clientCore || installedCore.installation?.version !== clientCore || installedCore.health !== 'healthy') throw new Error('client Core did not report the expected healthy installed version')
    const installedHosts = serverHostPair(cli<Json>(options, ['server', 'overview']))
    if (installedHosts.control.version !== hosts[0] || installedHosts.business.version !== hosts[1]) throw new Error('Control and Business Hosts did not reach the target versions')
  }
  const checked = await probe(options, client, server, evidence.account)
  evidence.upgrade = { ...execution, probeTraceId: checked.traceId, ...correlatedEvidence(options, checked.traceId), probe: checked.value }
  saveEvidence(options, evidence)
}

function containsDigest(root: string, expected: string): boolean {
  for (const entry of readdirSync(root)) {
    const path = resolve(root, entry)
    if (statSync(path).isDirectory()) {
      if (containsDigest(path, expected)) return true
    } else if (createHash('sha256').update(readFileSync(path)).digest('hex') === expected) return true
  }
  return false
}

export function assertWithdrawnPreviewRejection(result: { status: number | null; stderr: string }, releases: Array<{ componentId: string; version: string }>): void {
  if (result.status === 0) throw new Error('withdrawn versions remained eligible for a new deployment preview')
  if (result.status !== 1) throw new Error('withdrawal preview did not finish with a CLI error response')
  const output = JSON.parse(result.stderr) as { error?: unknown }
  if (!releases.some(item => output.error === `eligible deployment release missing: ${item.componentId}`)) {
    throw new Error(`withdrawal preview failed for an unexpected reason: ${String(output.error)}`)
  }
}

async function withdraw(options: Options, evidence: Evidence): Promise<void> {
  assertMutation(options)
  const [clientVersion, serverVersion] = targetVersions(options, evidence)
  const [accountClientVersion, accountServerVersion] = targetIdentityVersions(options, evidence)
  const clientCoreVersion = targetClientCoreVersion(evidence)
  const [controlHostVersion, businessHostVersion] = targetHostVersions(evidence)
  const before = releaseCatalog(options)
  const selected = [findRelease(before, options.clientComponent, clientVersion), findRelease(before, options.serverComponent, serverVersion),
    findRelease(before, options.accountClientComponent, accountClientVersion), findRelease(before, options.accountServerComponent, accountServerVersion),
    ...(options.includePlatformUpgrade ? [findRelease(before, 'client-core', clientCoreVersion), findRelease(before, 'control-host', controlHostVersion), findRelease(before, 'business-host', businessHostVersion)] : [])]
  const releases = selected.filter(item => item.source?.commit === evidence.sourceCommit && item.version.endsWith(`-test.${options.testIteration}`))
  if (!releases.length) throw new Error('withdrawal found no releases owned by this E2E publication')
  const targets = releases.map(item => `${item.componentId}@${item.version}`).join(',')
  cli<Json>(options, ['releases', 'withdraw', '--catalog-revision', before.revision, '--targets', targets, '--reason', `mac-test-release-e2e ${evidence.actionsRunId ?? evidence.startedAt}`])
  const after = releaseCatalog(options)
  if (after.revision === before.revision) throw new Error('withdrawal did not advance the catalog revision')
  for (const item of releases) {
    const metadata = JSON.parse(safeCommand('npm', ['view', `${item.npmArtifact!.name}@${item.version}`, '--json', '--registry', item.npmArtifact!.registry])) as { dist?: { integrity?: string } }
    if (metadata.dist?.integrity !== item.npmArtifact!.integrity) throw new Error(`withdrawal did not retain immutable npm bytes for ${item.componentId}`)
    const extracted = mkdtempSync(resolve(tmpdir(), 'icode-withdrawn-package-'))
    try {
      const file = resolve(extracted, 'retained.tgz')
      await downloadNpmTarball({ registry: item.npmArtifact!.registry, cache: resolve(tmpdir(), 'icode-release-e2e-npm-cache') }, item.npmArtifact!, file)
      await extractTarSafely({ file, cwd: extracted, label: 'retained npm package', allowedPrefixes: ['package'] })
      if (!containsDigest(resolve(extracted, 'package/payload'), item.sha256)) throw new Error(`retained npm package does not contain the frozen artifact bytes for ${item.componentId}`)
    } finally { rmSync(extracted, { recursive: true, force: true }) }
  }
  const rejected = spawnSync(options.controlCli, ['deployments', 'preview', '--clients', options.clientId, '--scope', 'all', '--targets', targets, '--context', options.context, '--json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (rejected.error) throw rejected.error
  assertWithdrawnPreviewRejection(rejected, releases)
  if (evidence.upgrade) {
    const deployments = cli<{ executions: Array<{ plan: { id: string; hosts: Array<{ components?: Array<{ release?: Release }> }> } }> }>(options, ['deployments', 'list'])
    const frozen = deployments.executions.find(item => item.plan.id === evidence.upgrade!.planId)
    const identities = frozen?.plan.hosts.flatMap(host => host.components ?? []).map(item => `${item.release?.componentId}@${item.release?.version}:${item.release?.sha256}`)
    for (const item of releases) if (!identities?.includes(`${item.componentId}@${item.version}:${item.sha256}`)) throw new Error('withdrawal changed or removed the frozen deployment identity')
  }
  evidence.withdrawal = { revision: after.revision, retained: releases.map(item => ({ componentId: item.componentId, version: item.version, integrity: item.npmArtifact!.integrity })) }
  if (!evidence.catalogRevisions.includes(after.revision)) evidence.catalogRevisions.push(after.revision)
  saveEvidence(options, evidence)
}

async function rollback(options: Options, evidence: Evidence): Promise<void> {
  assertMutation(options)
  const [client, server] = baselineVersions(options, evidence)
  const execution = executeDeployment(options, evidence, 'rollback', client, server)
  verifyFinalState(options, client, server)
  const checked = await probe(options, client, server, evidence.account)
  evidence.rollback = { ...execution, probeTraceId: checked.traceId, ...correlatedEvidence(options, checked.traceId), probe: checked.value }
  saveEvidence(options, evidence)
}

async function cleanup(options: Options, evidence: Evidence): Promise<void> {
  assertMutation(options)
  if (!evidence.run || evidence.run.owner !== 'mac-test-release-e2e' || evidence.client.ownerRunId !== evidence.run.id
    || !evidence.account || evidence.account.ownerRunId !== evidence.run.id) throw new Error('cleanup requires resources owned by one exact E2E run')
  evidence.run.status = 'cleaning'
  runCheckpoint(options, evidence, 'cleanup-started')
  settleOwnedDeployments(options, evidence)
  captureCleanupBaseline(options, evidence)
  const visibleBeforeRevoke = cli<ClientState[]>(options, ['clients', 'list']).find(item => item.id === options.clientId)
  if (!evidence.cleanup?.sessionLoggedOut) {
    const loggedOut = await accountCall(options, { action: 'logout' })
    if (loggedOut.status !== 200 || loggedOut.body.result?.account !== null) throw new Error('temporary session logout was not confirmed')
  }
  if (visibleBeforeRevoke?.lifecycle === 'active') cli<Json>(options, ['clients', 'revoke', '--id', options.clientId])
  const revoked = cli<ClientState[]>(options, ['clients', 'list']).find(item => item.id === options.clientId)
  if (revoked?.lifecycle === 'active') throw new Error('Control retained the exact client as active after revocation')
  runCheckpoint(options, evidence, 'device-revoked')
  const status = await accountCall(options, { action: 'status' })
  if (status.status !== 200 || status.body.result?.account !== null) throw new Error('local account session remained active after logout')
  const verificationFailures: Error[] = []
  evidence.cleanup = { clientRevoked: true, accountRetained: true, sessionLoggedOut: true,
    serverIdentityRestored: false, hostPairRestored: false, clientUninstalled: false }
  runCheckpoint(options, evidence, 'session-logged-out-account-retained')
  saveEvidence(options, evidence)
  if (!evidence.cleanupBaseline?.server) throw new Error('business cleanup restoration baseline is missing')
  restoreServerComponent(options, evidence, options.serverComponent, evidence.cleanupBaseline.server.version, 'restore-business-server')
  evidence.cleanup.businessServerRestored = true
  runCheckpoint(options, evidence, 'business-server-restored')
  restoreIdentityServer(options, evidence)
  evidence.cleanup.serverIdentityRestored = true
  runCheckpoint(options, evidence, 'identity-restored')
  saveEvidence(options, evidence)
  restoreHostPair(options, evidence)
  evidence.cleanup.hostPairRestored = true
  runCheckpoint(options, evidence, 'hosts-restored')
  saveEvidence(options, evidence)
  if (evidence.target && !evidence.withdrawal) {
    try {
      await withdraw(options, evidence)
      runCheckpoint(options, evidence, 'releases-withdrawn-during-cleanup')
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      verificationFailures.push(failure)
      runCheckpoint(options, evidence, 'release-withdrawal-verification', 'failed', failure.message)
    }
  }
  uninstallFreshClient(options, evidence)
  evidence.cleanup.clientUninstalled = true
  runCheckpoint(options, evidence, 'client-uninstalled')
  saveEvidence(options, evidence)
  if (verificationFailures.length) throw new AggregateError(verificationFailures, verificationFailures.map(error => error.message).join('; '))
}

export function evidenceSummary(evidence: Evidence): Json {
  return {
    evidenceFileSha256: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'), sourceCommit: evidence.sourceCommit ?? null,
    run: evidence.run ? { id: evidence.run.id, status: evidence.run.status, checkpoints: evidence.run.checkpoints.map(item => ({ name: item.name, status: item.status, at: item.at })) } : null,
    actionsRunId: evidence.actionsRunId ?? null, clientId: evidence.client.id, catalogRevisions: evidence.catalogRevisions,
    account: evidence.account ? { userId: evidence.account.userId, username: evidence.account.username } : null,
    target: evidence.target ? { client: `${evidence.target.client.componentId}@${evidence.target.client.version}`, server: `${evidence.target.server.componentId}@${evidence.target.server.version}`,
      accountClient: `${evidence.target.accountClient.componentId}@${evidence.target.accountClient.version}`, accountServer: `${evidence.target.accountServer.componentId}@${evidence.target.accountServer.version}`,
      clientCore: `${evidence.target.clientCore.componentId}@${evidence.target.clientCore.version}`,
      controlHost: `${evidence.target.controlHost.componentId}@${evidence.target.controlHost.version}`, businessHost: `${evidence.target.businessHost.componentId}@${evidence.target.businessHost.version}` } : null,
    upgrade: evidence.upgrade ? { previewId: evidence.upgrade.previewId, planId: evidence.upgrade.planId ?? null, phases: evidence.upgrade.phases, probeTraceId: evidence.upgrade.probeTraceId,
      operationId: evidence.upgrade.operationId, telemetryRecords: evidence.upgrade.telemetryRecords, evidenceRecords: evidence.upgrade.evidenceRecords, relatedProblems: evidence.upgrade.relatedProblems } : null,
    withdrawal: evidence.withdrawal ?? null,
    rollback: evidence.rollback ? { previewId: evidence.rollback.previewId, planId: evidence.rollback.planId ?? null, phases: evidence.rollback.phases, probeTraceId: evidence.rollback.probeTraceId,
      operationId: evidence.rollback.operationId, telemetryRecords: evidence.rollback.telemetryRecords, evidenceRecords: evidence.rollback.evidenceRecords, relatedProblems: evidence.rollback.relatedProblems } : null,
    cleanup: evidence.cleanup ?? null,
  }
}

async function main() {
  let options = parseArgs(process.argv.slice(2))
  if (options.command === 'run') options = await installFreshClient(options)
  const evidence = loadEvidence(options)
  let secret = loadRegistrationCredentials(options, evidence)
  let cleaned = false
  try {
    if (options.command === 'bootstrap' || options.command === 'run') {
      preflightServerArchive(options, evidence)
      const credentials = { username: `release-e2e-${evidence.run?.id.replaceAll('-', '').slice(0, 12) ?? Date.now().toString(36)}-${randomBytes(4).toString('hex')}`, password: randomBytes(32).toString('base64url') }
      secret = { ...credentials, userId: '' }
      secret = await bootstrapAccount(options, evidence, credentials)
      if (options.command === 'run') runCheckpoint(options, evidence, 'account-claimed')
    }
    if (options.command === 'cleanup' && !evidence.account && secret) {
      await recoverRegisteredAccount(options, evidence, secret.username)
      assertRegistrationCleanupReady(evidence.account, secret)
    }
    if (options.command !== 'cleanup') preflight(options, evidence)
    if (options.command === 'run') preserveRunCleanupBaseline(options, evidence)
    if (options.command === 'baseline') establishBaseline(options, evidence)
    if (options.command === 'run' && (!evidence.baseline?.client || !evidence.baseline.server)) establishBaseline(options, evidence)
    if (options.command === 'run') runCheckpoint(options, evidence, 'baseline-captured')
    if (options.command === 'run') { release(options, evidence); runCheckpoint(options, evidence, 'release-published') }
    if (options.command === 'release') release(options, evidence)
    if (options.command === 'upgrade' || options.command === 'run') { await upgrade(options, evidence); if (options.command === 'run') runCheckpoint(options, evidence, 'upgrade-completed') }
    if (options.command === 'withdraw' || options.command === 'run') { await withdraw(options, evidence); if (options.command === 'run') runCheckpoint(options, evidence, 'withdrawal-completed') }
    if (options.command === 'rollback' || options.command === 'run') { await rollback(options, evidence); if (options.command === 'run') runCheckpoint(options, evidence, 'rollback-completed') }
    if (options.command === 'cleanup' || options.command === 'run') { cleaned = true; await cleanup(options, evidence) }
    if (options.command === 'run' && evidence.run) { evidence.run.status = 'completed'; runCheckpoint(options, evidence, 'run-completed') }
  } catch (primary) {
    let checkpointError: unknown
    if (evidence.run) {
      evidence.run.status = 'failed'
      try { runCheckpoint(options, evidence, 'primary-failed', 'failed', primary) }
      catch (error) { checkpointError = error }
    }
    if (options.command === 'run' && !cleaned) {
      try {
        if (!evidence.account && secret) await recoverRegisteredAccount(options, evidence, secret.username)
        assertRegistrationCleanupReady(evidence.account, secret)
        if (evidence.account) await cleanup(options, evidence)
        else { uninstallFreshClient(options, evidence); saveEvidence(options, evidence) }
        if (evidence.run) {
          evidence.run.status = 'failed'
          runCheckpoint(options, evidence, 'cleanup-completed-after-failure')
        }
      } catch (cleanupError) {
        let cleanupCheckpointError: unknown
        if (evidence.run) {
          evidence.run.status = 'failed'
          try { runCheckpoint(options, evidence, 'cleanup-failed', 'failed', cleanupError) }
          catch (error) { cleanupCheckpointError = error }
        }
        throw new AggregateError([primary, ...(checkpointError ? [checkpointError] : []), cleanupError, ...(cleanupCheckpointError ? [cleanupCheckpointError] : [])], 'release E2E failed and exact cleanup also failed')
      }
    }
    if (checkpointError) throw new AggregateError([primary, checkpointError], 'release E2E failed and failure evidence could not be committed')
    throw primary
  }
  process.stdout.write(`${JSON.stringify(evidenceSummary(evidence), null, 2)}\n`)
}

if (process.argv[1]?.endsWith('mac-test-release-e2e.ts')) await main()
