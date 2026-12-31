// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import type { CliRegistry } from '../../../framework/shared/cli/cli-registry.js'
import type { CliValues } from '../../../framework/shared/cli/cli.js'
import type { Session } from '../../../business/foundation/account-access/contracts/session.js'
import type { ClientLogDownloadUrl, OperationState } from '../../../operations/applications/contracts/operations.js'
import { isControlPushEligibleNode, type AttachedEndpointSummary, type NodeState } from '../../../operations/devices/contracts/device.js'
import { requestJson, HttpResponseError } from '../../../framework/shared/http/http.js'
import { checkedControlServer, readControlConfig, writeControlConfig, type ControlCliConfig } from './config.js'
import { ControlApiClient, selectedContext } from './client.js'
import { releaseMetadataSha256 } from '../../../engineering/release/src/release-combination.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import { isMainInstallationHold } from '../../../operations/applications/deployment/contracts/admin-deployment.js'
import { productMember, type ProductRelease } from '../../../engineering/release/contracts/product-release.js'

const text = (values: CliValues, name: string) => String(values[name] ?? '')
const csv = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean)
const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) })
const query = (path: string, values: CliValues, names: Array<string | [string, string]>) => {
  const result = new URL(path, 'http://control.local')
  for (const entry of names) {
    const [option, parameter] = typeof entry === 'string' ? [entry, entry] : entry
    if (values[option] !== undefined && text(values, option)) result.searchParams.set(parameter, text(values, option))
  }
  return result.pathname + result.search
}

const terminalPhases = new Set(['completed', 'rolled-back', 'failed', 'superseded', 'revoked'])
const failedPhases = new Set(['rolled-back', 'failed', 'superseded', 'revoked'])
const gunzipAsync = promisify(gunzip)

async function downloadVerifiedClientLogs(download: ClientLogDownloadUrl, signal?: AbortSignal): Promise<Buffer> {
  const response = await fetch(download.downloadUrl, { method: 'GET', redirect: 'error', signal })
  if (!response.ok) throw new Error(`client log download failed with HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const actualSha256 = createHash('sha256').update(bytes).digest('hex')
  if (actualSha256 !== download.sha256) {
    throw new Error(`client log sha256 mismatch: expected ${download.sha256}, got ${actualSha256}`)
  }
  return bytes
}

function matchesNodeUser(node: Pick<NodeState, 'accountUserId' | 'accountUsername'>, userQuery: string): boolean {
  const normalized = userQuery.trim()
  if (!normalized) return false
  return node.accountUserId === normalized
    || Boolean(node.accountUsername && node.accountUsername.toLowerCase() === normalized.toLowerCase())
}

function sanitizeLogFileSegment(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return cleaned || fallback
}

const CLIENT_LOG_DOWNLOAD_TIMEOUT_MS = 60_000
const USER_LOG_PULL_CONCURRENCY = 4

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length) return
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      await worker(items[index]!, index)
    }
  })
  await Promise.all(workers)
}

async function writeVerifiedClientLogFile(
  download: ClientLogDownloadUrl,
  outPath: string,
  decompress: boolean,
  signal?: AbortSignal,
): Promise<{
  operationId: string
  nodeId: string
  endpointId?: string
  out: string
  decompressed: boolean
  bytesWritten: number
  sizeBytes: number
  sha256: string
  sources?: string
  truncated?: boolean
}> {
  const gzipped = await downloadVerifiedClientLogs(download, signal)
  const output = decompress ? await gunzipAsync(gzipped) : gzipped
  await mkdir(dirname(outPath), { recursive: true })
  const temporary = `${outPath}.tmp-${process.pid}-${randomUUID()}`
  let renamed = false
  try {
    await writeFile(temporary, output, { mode: 0o600, flush: true })
    await rename(temporary, outPath)
    renamed = true
  } finally {
    if (!renamed) await rm(temporary, { force: true })
  }
  return {
    operationId: download.operationId,
    nodeId: download.nodeId,
    ...(download.endpointId !== undefined ? { endpointId: download.endpointId } : {}),
    out: outPath,
    decompressed: decompress,
    bytesWritten: output.length,
    sizeBytes: download.sizeBytes,
    sha256: download.sha256,
    ...(download.sources !== undefined ? { sources: download.sources } : {}),
    ...(download.truncated !== undefined ? { truncated: download.truncated } : {}),
  }
}

async function resolveClientLogDownloadOutput(
  download: ClientLogDownloadUrl,
  values: CliValues,
  signal?: AbortSignal,
): Promise<{ exitCode?: number; value: unknown }> {
  const out = text(values, 'out')
  const toStdout = Boolean(values.stdout)
  const urlOnly = Boolean(values['url-only'])
  const decompress = Boolean(values.decompress)
  if (urlOnly && (out || toStdout)) throw new Error('--url-only cannot be combined with --out or --stdout')
  if (out && toStdout) throw new Error('--out and --stdout are mutually exclusive')
  if (urlOnly || (!out && !toStdout)) return { value: download }
  if (toStdout) {
    const gzipped = await downloadVerifiedClientLogs(download, signal)
    const plain = (await gunzipAsync(gzipped)).toString('utf8')
    return { value: plain }
  }
  return { value: await writeVerifiedClientLogFile(download, out, decompress, signal) }
}

export async function registerControlCommands(registry: CliRegistry, configPath?: string): Promise<void> {
  const config = await readControlConfig(configPath)
  const api = (values: CliValues) => { const selected = selectedContext(config, text(values, 'context') || undefined); return new ControlApiClient(config, selected.name, selected.context, configPath) }
  const contextOption = { name: 'context', type: 'string' as const, required: false, description: 'Named Control context' }
  const command = (path: string[], description: string, execute: (values: CliValues, client: ControlApiClient) => Promise<{ exitCode?: number; value: unknown }>, options: Array<typeof contextOption | { name: string; type: 'string' | 'integer' | 'boolean'; required: boolean; description: string }> = []) => registry.register({
    definition: { path, description, options: [contextOption, ...options] }, async execute(values) { const result = await execute(values, api(values)); return { exitCode: result.exitCode ?? 0, value: result.value } },
  })

  registry.register({ definition: { path: ['contexts', 'list'], description: 'List configured Control contexts' }, async execute() {
    return { exitCode: 0, value: { current: config.current ?? null, contexts: Object.entries(config.contexts).map(([name, value]) => ({ name, server: value.server, environment: value.environment, current: name === config.current, authenticated: Boolean(value.refreshToken) })) } }
  } })
  registry.register({ definition: { path: ['contexts', 'set'], description: 'Create or update a Control context', arguments: [{ name: 'name', type: 'string', required: true, description: 'Context name' }], options: [
    { name: 'server', type: 'string', required: true, description: 'Control HTTPS origin' }, { name: 'environment', type: 'string', required: true, description: 'Environment label' },
  ] }, async execute(values) {
    const name = text(values, 'name'), environment = text(values, 'environment')
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(environment)) throw new Error('invalid context name or environment')
    const server = checkedControlServer(text(values, 'server')), existing = config.contexts[name]
    config.contexts[name] = existing?.server === server ? { ...existing, server, environment } : { server, environment }
    config.current ??= name; await writeControlConfig(config, configPath)
    return { exitCode: 0, value: { name, server: config.contexts[name].server, environment, current: config.current === name } }
  } })
  registry.register({ definition: { path: ['contexts', 'use'], description: 'Select the default Control context', arguments: [{ name: 'name', type: 'string', required: true, description: 'Context name' }] }, async execute(values) {
    const name = text(values, 'name'); if (!config.contexts[name]) throw new Error('Control context not found')
    config.current = name; await writeControlConfig(config, configPath); return { exitCode: 0, value: { current: name } }
  } })

  command(['auth', 'login'], 'Log in with the existing Control administrator', async (values, client) => {
    const password = process.env.ICODE_TEAMS_CONTROL_PASSWORD
    if (!password) throw new Error('ICODE_TEAMS_CONTROL_PASSWORD is required')
    const session = await requestJson<Session>(new URL('/api/auth/login', client.context.server).href, post({ username: text(values, 'username'), password }))
    Object.assign(client.context, { accessToken: session.accessToken, refreshToken: session.refreshToken }); await writeControlConfig(config, configPath)
    return { value: { context: client.contextName, userId: session.userId } }
  }, [{ name: 'username', type: 'string', required: true, description: 'Administrator username' }])

  command(['tokens', 'list'], 'List active automation tokens', async (_values, client) => ({ value: await client.request('/api/automation-tokens') }))
  command(['tokens', 'create'], 'Create an automation token', async (values, client) => {
    const permissions = values.permissions !== undefined ? csv(text(values, 'permissions')) : undefined
    const environments = values.environments !== undefined ? csv(text(values, 'environments')) : undefined
    const groupIds = values.groups !== undefined ? csv(text(values, 'groups')) : undefined
    const expiresAt = values['expires-at'] !== undefined ? text(values, 'expires-at') : undefined
    const scope = (permissions || environments || groupIds)
      ? {
          ...(permissions ? { permissions } : {}),
          ...(environments ? { environments } : {}),
          ...(groupIds ? { groupIds } : {}),
        }
      : undefined
    return {
      value: await client.request('/api/automation-tokens', post({
        name: text(values, 'name'),
        ...(scope ? { scope } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      })),
    }
  }, [
    { name: 'name', type: 'string', required: true, description: 'Token name' },
    { name: 'permissions', type: 'string', required: false, description: 'Comma-separated permissions (e.g. fleet:read,deployments:write)' },
    { name: 'environments', type: 'string', required: false, description: 'Comma-separated environments (test,prod)' },
    { name: 'groups', type: 'string', required: false, description: 'Comma-separated allowed group IDs' },
    { name: 'expires-at', type: 'string', required: false, description: 'Token expiration (ISO-8601 UTC timestamp)' },
  ])
  command(['tokens', 'delete'], 'Delete an automation token', async (values, client) => ({ value: await client.request(`/api/automation-tokens/${encodeURIComponent(text(values, 'id'))}`, { method: 'DELETE' }) }), [
    { name: 'id', type: 'string', required: true, description: 'Token ID' },
  ])

  command(['clients', 'list'], 'List clients (optionally filtered by bound account user)', async (values, client) => {
    const nodes = await client.request<NodeState[]>('/api/nodes')
    const user = text(values, 'user').trim()
    return { value: user ? nodes.filter(node => matchesNodeUser(node, user)) : nodes }
  }, [
    { name: 'user', type: 'string', required: false, description: 'Filter clients by bound account username or user ID' },
  ])

  for (const [path, endpoint, description] of [
    [['groups', 'list'], '/api/groups', 'List client groups'],
    [['agents', 'list'], '/api/agents', 'List agent inventory'],
    [['releases', 'list'], '/api/releases/catalog', 'List published releases'], [['components', 'list'], '/api/release-components', 'List release components'],
    [['server', 'tools'], '/api/server-tools', 'Show the tools actually installed on the service'],
    [['server', 'health'], '/health', 'Read Control process health, observation storage, archive and runtime metrics'],
    [['server', 'diagnostics'], '/api/server-diagnostics', 'Read Business Host runtime diagnostics, DB pool pressure and telemetry health'],
    [['operations', 'list'], '/api/operations', 'List remote operations'], [['operations', 'batches'], '/api/operation-batches', 'List remote operation batches'],
    [['evidence', 'operations'], '/api/evidence/operations', 'List operation evidence'],
  ] as const) command([...path], description, async (_values, client) => ({ value: await client.request(endpoint) }))

  command(['server', 'logs'], 'Query retained server logs across Control and Business Host', async (values, client) => ({
    value: await client.request(query('/api/server-logs/query', values, [
      'since', 'until', 'level', 'process',
      ['component-id', 'componentId'], ['trace-id', 'traceId'], ['operation-id', 'operationId'],
      'q', ['after-seq', 'afterSeq'], ['before-seq', 'beforeSeq'], 'limit',
    ])),
  }), [
    { name: 'since', type: 'string', required: false, description: 'Window start (ISO-8601)' },
    { name: 'until', type: 'string', required: false, description: 'Window end (ISO-8601)' },
    { name: 'level', type: 'string', required: false, description: 'debug, info, warn or error' },
    { name: 'process', type: 'string', required: false, description: 'control or service' },
    { name: 'component-id', type: 'string', required: false, description: 'Component ID filter' },
    { name: 'trace-id', type: 'string', required: false, description: '32-hex Trace ID filter' },
    { name: 'operation-id', type: 'string', required: false, description: 'Operation ID filter' },
    { name: 'q', type: 'string', required: false, description: 'Full-text message search' },
    { name: 'after-seq', type: 'string', required: false, description: 'Return logs after sequence number' },
    { name: 'before-seq', type: 'string', required: false, description: 'Return logs before sequence number' },
    { name: 'limit', type: 'string', required: false, description: 'Maximum log entries (1-500)' },
  ])

  command(['evidence', 'problems'], 'List aggregated problems', async (values, client) => ({
    value: await client.request(query('/api/evidence/problems', values, [
      ['node-id', 'nodeId'], ['node-ids', 'nodeIds'], ['component-id', 'componentId'], 'since', 'until',
    ])),
  }), [
    { name: 'node-id', type: 'string', required: false, description: 'Single node ID filter' },
    { name: 'node-ids', type: 'string', required: false, description: 'Comma-separated node IDs' },
    { name: 'component-id', type: 'string', required: false, description: 'Component ID filter' },
    { name: 'since', type: 'string', required: false, description: 'Window start (ISO-8601)' },
    { name: 'until', type: 'string', required: false, description: 'Window end (ISO-8601)' },
  ])

  command(['evidence', 'problem-report'], 'Build a time-windowed problem diagnosis report', async (values, client) => ({
    value: await client.request(query('/api/evidence/problem-report', values, [
      'since', 'until', ['node-id', 'nodeId'], ['component-id', 'componentId'],
    ])),
  }), [
    { name: 'since', type: 'string', required: true, description: 'Window start (ISO-8601)' },
    { name: 'until', type: 'string', required: true, description: 'Window end (ISO-8601)' },
    { name: 'node-id', type: 'string', required: false, description: 'Single node ID filter' },
    { name: 'component-id', type: 'string', required: false, description: 'Component ID filter' },
  ])

  command(['server', 'overview'], 'Show server overview', async (values, client) => {
    if (values.view !== undefined && !['current', 'platform', 'deployment'].includes(text(values, 'view'))) throw new Error('server overview view must be current, platform or deployment')
    return { value: await client.request(query('/api/server-overview', values, ['view'])) }
  }, [{ name: 'view', type: 'string', required: false, description: 'current, platform, or MAIN administrative deployment inspection; omit for the published catalog overview' }])

  command(['deployments', 'list'], 'List deployment summaries by page', async (values, client) => ({ value: await client.request(query('/api/deployments', values, ['page'])) }), [{ name: 'page', type: 'integer', required: false, description: 'Page number (20 records per kind)' }])

  command(['deployments', 'status'], 'Read one deployment status', async (values, client) => ({ value: await client.request(`/api/deployments/${encodeURIComponent(text(values, 'id'))}/status`) }), [{ name: 'id', type: 'string', required: true, description: 'Deployment request or plan ID' }])
  command(['deployments', 'show'], 'Read one full deployment record', async (values, client) => ({ value: await client.request(`/api/deployments/${encodeURIComponent(text(values, 'id'))}/record`) }), [{ name: 'id', type: 'string', required: true, description: 'Deployment request or plan ID' }])

  command(['releases', 'platforms'], 'List published client platform releases', async (_values, client) => ({ value: await client.request('/api/platform-releases') }))
  command(['releases', 'products'], 'Read immutable client or server product versions', async (values, client) => ({ value: await client.request(query('/api/releases/products', values, ['role', 'version'])) }), [
    { name: 'role', type: 'string', required: false, description: 'client or server' }, { name: 'version', type: 'string', required: false, description: 'Exact product version' },
  ])
  command(['releases', 'product-activate-server'], 'Record the installed server product after its original deployment', async (values, client) => ({ value: await client.request('/api/releases/products/activate', post({ version: text(values, 'version'), deploymentId: text(values, 'deployment-id') })) }), [
    { name: 'version', type: 'string', required: true, description: 'Exact published server product version' }, { name: 'deployment-id', type: 'string', required: true, description: 'Original server deployment ID' },
  ])
  command(['deployments', 'product-client-preview'], 'Freeze an exact client product version for selected devices', async (values, client) => {
    const result = await client.request<{ products: ProductRelease[] }>(query('/api/releases/products?role=client', values, ['version']))
    const product = result.products[0]
    if (!product || result.products.length !== 1) throw new Error('exact client product version is unavailable or ambiguous')
    return { value: await client.request('/api/deployments/client-update-preview', post({ nodeIds: csv(text(values, 'clients')),
      targets: product.members.filter(member => productMember('client', member)).map(({ componentId, version }) => ({ componentId, version })),
      productReleaseId: product.id, requestKey: text(values, 'request-key'), requestExpiresAt: text(values, 'request-expires-at') })) }
  }, [{ name: 'version', type: 'string', required: true, description: 'Exact published client product version' }, { name: 'clients', type: 'string', required: true, description: 'Exact comma-separated device IDs' },
    { name: 'request-key', type: 'string', required: true, description: 'Immutable request identity' }, { name: 'request-expires-at', type: 'string', required: true, description: 'Authorization expiry' }])
  command(['deployments', 'product-server-preview'], 'Freeze an exact server product version using the existing server deployment transaction', async (values, client) => {
    const result = await client.request<{ products: ProductRelease[] }>(query('/api/releases/products?role=server', values, ['version']))
    const product = result.products[0]
    if (!product || result.products.length !== 1) throw new Error('exact server product version is unavailable or ambiguous')
    return { value: await client.request('/api/deployments/preview', post({ scope: 'server', nodeIds: [],
      targets: product.members.filter(member => productMember('server', member)).map(({ componentId, version }) => ({ componentId, version })),
      requestKey: text(values, 'request-key'), requestExpiresAt: text(values, 'request-expires-at') })) }
  }, [{ name: 'version', type: 'string', required: true, description: 'Exact published server product version' },
    { name: 'request-key', type: 'string', required: true, description: 'Immutable request identity' }, { name: 'request-expires-at', type: 'string', required: true, description: 'Authorization expiry' }])

  command(['config', 'list'], 'Read configuration application reports', async (_values, client) => ({ value: await client.request('/api/config-desired') }))
  command(['config', 'apply'], 'Apply plugin runtime configuration from a private file', async (values, client) => {
    const input = JSON.parse(await readFile(text(values, 'file'), 'utf8'))
    const scope = text(values, 'scope') || 'server'
    if (!['client', 'server'].includes(scope)) throw new Error('invalid runtime configuration scope')
    const result = await client.request<{ report?: { error?: string }; desired: { componentId: string; revision: number } }>(`/api/config-desired/${scope}/${encodeURIComponent(text(values, 'component'))}`, { method: 'PUT', body: JSON.stringify({ values: input }) })
    if (result.report?.error) throw new Error('plugin configuration application failed; inspect configuration reports')
    return { value: { componentId: result.desired.componentId, revision: result.desired.revision, applied: scope === 'server', ...(scope === 'client' ? { pending: true } : {}) } }
  }, [{ name: 'scope', type: 'string', required: false, description: 'client or server; default server' }, { name: 'component', type: 'string', required: true, description: 'Runtime component ID' }, { name: 'file', type: 'string', required: true, description: 'Private JSON runtime values file' }])
  command(['components', 'disable'], 'Disable a server feature and preserve its data', async (values, client) => ({ value: await client.request(`/api/config-desired/server/${encodeURIComponent(text(values, 'component'))}/disable`, post({})) }), [{ name: 'component', type: 'string', required: true, description: 'Server feature component ID' }])

  command(['releases', 'features'], 'List feature release combinations', async (_values, client) => ({ value: await client.request('/api/feature-releases') }))
  command(['telemetry', 'list'], 'Query Control telemetry', async (values, client) => {
    const useStructured = Boolean(text(values, 'since') || text(values, 'until') || text(values, 'status') || text(values, 'limit') || text(values, 'node-ids'))
    if (!useStructured) {
      return { value: await client.request(query('/api/telemetry', values,
        [['node-id', 'nodeId'], ['component-id', 'componentId'], 'version', ['extension-type', 'extensionType'], 'action', ['trace-id', 'traceId']])) }
    }
    return { value: await client.request(query('/api/telemetry/query', values,
      [['node-id', 'nodeId'], ['node-ids', 'nodeIds'], ['component-id', 'componentId'], 'version', ['extension-type', 'extensionType'], 'action', ['trace-id', 'traceId'], 'since', 'until', 'status', 'limit'])) }
  }, [
    ...['node-id', 'node-ids', 'component-id', 'version', 'extension-type', 'action', 'trace-id'].map(name => ({ name, type: 'string' as const, required: false, description: `${name} filter` })),
    { name: 'since', type: 'string', required: false, description: 'Window start (ISO-8601)' },
    { name: 'until', type: 'string', required: false, description: 'Window end (ISO-8601)' },
    { name: 'status', type: 'string', required: false, description: 'Record status filter: ok or error' },
    { name: 'limit', type: 'string', required: false, description: 'Maximum records to return (1-1000)' },
  ])
  command(['telemetry', 'aggregate'], 'Aggregate Control telemetry into fixed time buckets', async (values, client) => ({
    value: await client.request(query('/api/telemetry/aggregate', values, [
      ['node-id', 'nodeId'], ['component-id', 'componentId'], 'version', ['extension-type', 'extensionType'], 'action', ['trace-id', 'traceId'],
      'since', 'until', ['bucket-ms', 'bucketMs'], 'denominator',
    ])),
  }), [
    ...['node-id', 'component-id', 'version', 'extension-type', 'action', 'trace-id'].map(name => ({ name, type: 'string' as const, required: false, description: `${name} filter` })),
    { name: 'since', type: 'string', required: true, description: 'Window start (ISO-8601)' },
    { name: 'until', type: 'string', required: true, description: 'Window end (ISO-8601)' },
    { name: 'bucket-ms', type: 'string', required: false, description: 'Bucket width in milliseconds (10000-86400000)' },
    { name: 'denominator', type: 'string', required: false, description: 'records (default) or spans (RED span-only with exemplarTraceId)' },
  ])
  command(['business', 'commits'], 'Read committed business operations and evidence', async (values, client) => ({ value: await client.request(`/api/agent/operations?source=committed&componentId=${encodeURIComponent(text(values, 'component-id'))}`) }), [
    { name: 'component-id', type: 'string', required: true, description: 'team-groups-server or account-access-server' },
  ])
  command(['evidence', 'operations-query'], 'Query operation evidence', async (values, client) => ({ value: await client.request(query('/api/evidence/operations', values, [['node-id', 'nodeId'], ['operation-id', 'operationId'], 'status'])) }), [
    { name: 'node-id', type: 'string', required: false, description: 'Client ID filter' },
    { name: 'operation-id', type: 'string', required: false, description: 'Operation ID filter' },
    { name: 'status', type: 'string', required: false, description: 'completed, failed or recovered' },
  ])

  command(['clients', 'revoke'], 'Revoke a client', async (values, client) => ({ value: await client.request(`/api/nodes/${encodeURIComponent(text(values, 'id'))}/revoke`, post({})) }), [
    { name: 'id', type: 'string', required: true, description: 'Client ID' },
  ])
  command(['operations', 'run'], 'Create a best-effort remote operation batch', async (values, client) => {
    const clients = text(values, 'clients'), group = text(values, 'group')
    if (Boolean(clients) === Boolean(group)) throw new Error('specify exactly one of --clients or --group')
    const value = await client.request<{ rejected: unknown[] }>('/api/operation-batches', post({ requestId: text(values, 'request-id') || randomUUID(),
      selection: clients ? { nodeIds: csv(clients) } : { groupId: group }, kind: text(values, 'kind') }))
    return { exitCode: value.rejected.length ? 3 : 0, value }
  }, [
    { name: 'kind', type: 'string', required: true, description: 'Operation kind' }, { name: 'clients', type: 'string', required: false, description: 'Comma-separated client IDs' },
    { name: 'group', type: 'string', required: false, description: 'Group ID' }, { name: 'request-id', type: 'string', required: false, description: 'Idempotency request ID' },
  ])

  command(['plugins', 'policy'], 'Read the trusted environment plugin choices', async (_values, client) => ({ value: await client.request('/api/deployments/plugin-policy') }))

  command(['deployments', 'client-update-preview'], 'Freeze client packages for preparation at the next heartbeat', async (values, client) => {
    const targets = csv(text(values, 'targets')).map(value => { const match = /^([a-z][a-z0-9-]*)@(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/.exec(value); if (!match) throw new Error('targets require component@version'); return { componentId: match[1]!, version: match[2]! } })
    const retirementsFile = text(values, 'test-retirements')
    return { value: await client.request('/api/deployments/client-update-preview', post({ nodeIds: csv(text(values, 'clients')), targets,
      ...(retirementsFile ? { testRetirements: JSON.parse(await readFile(retirementsFile, 'utf8')) } : {}),
      requestKey: text(values, 'request-key'), requestExpiresAt: text(values, 'request-expires-at'), ...(text(values, 'product-release-id') ? { productReleaseId: text(values, 'product-release-id') } : {}), ...(values.validation === true ? { validation: true } : {}) })) }
  }, [{ name: 'clients', type: 'string', required: true, description: 'Exact comma-separated client IDs' }, { name: 'targets', type: 'string', required: true, description: 'Exact comma-separated component@version targets' },
    { name: 'product-release-id', type: 'string', required: false, description: 'Frozen client application release identity' },
    { name: 'test-retirements', type: 'string', required: false, description: 'Frozen TEST client retirement declarations as a JSON file' },
    { name: 'validation', type: 'boolean', required: false, description: 'Select the explicitly authorized validation client' }, { name: 'request-key', type: 'string', required: true, description: 'Immutable 64-hex request identity' },
    { name: 'request-expires-at', type: 'string', required: true, description: 'Last permitted creation and authorization time, within one day' }])
  command(['deployments', 'client-update-recover'], 'Retry an explicitly diagnosed download failure using the original request and packages', async (values, client) => ({
    value: await client.request('/api/deployments/client-update-recover', post({ id: text(values, 'id'), nodeId: text(values, 'client'), targetId: text(values, 'target-id'), reason: text(values, 'reason') })),
  }), [{ name: 'id', type: 'string', required: true, description: 'Original update request ID' },
    { name: 'client', type: 'string', required: true, description: 'Exact failed device' },
    { name: 'target-id', type: 'string', required: true, description: 'Expected failed target, also the idempotency identity' },
    { name: 'reason', type: 'string', required: true, description: 'Diagnosed recovery reason retained with the original failure' }])
  command(['deployments', 'client-update'], 'Query or authorize the original client package target', async (values, client) => ({
    value: await client.request('/api/deployments/client-update', post({ id: text(values, 'id'), start: values.start === true })),
  }), [{ name: 'id', type: 'string', required: true, description: 'Original client update request ID' }, { name: 'start', type: 'boolean', required: false, description: 'Authorize package preparation; activation occurs at local restart' }])

  command(['deployments', 'client-rollout-preview'], 'Freeze a manual TEST or MAIN batch from exact environment manifests', async (values, client) => {
    const releases = JSON.parse(await readFile(text(values, 'releases'), 'utf8')) as ReleaseManifest[]
    if (!Array.isArray(releases) || !releases.length || releases.length > 256) throw new Error('frozen environment ReleaseManifest[] required')
    return { value: await client.request('/api/deployments/client-rollout-preview', post({ selectionId: createHash('sha256').update(JSON.stringify(releases)).digest('hex'),
      releases: releases.map(release => ({ componentId: release.componentId, version: release.version, sha256: release.sha256, metadataSha256: releaseMetadataSha256(release) })),
      nodeIds: csv(text(values, 'clients')), ...(text(values, 'product-release-id') ? { productReleaseId: text(values, 'product-release-id') } : {}), requestKey: text(values, 'request-key'), requestExpiresAt: text(values, 'request-expires-at') })) }
  }, [{ name: 'releases', type: 'string', required: true, description: 'Original frozen environment ReleaseManifest[] JSON file' },
    { name: 'product-release-id', type: 'string', required: false, description: 'Frozen client application release identity' },
    { name: 'clients', type: 'string', required: true, description: 'Exact comma-separated client IDs' },
    { name: 'request-key', type: 'string', required: true, description: 'Immutable 64-hex request identity; retain for retries' },
    { name: 'request-expires-at', type: 'string', required: true, description: 'Last permitted creation time as ISO timestamp, within one day' }])
  command(['deployments', 'client-rollout'], 'Query or authorize the original TEST or MAIN client package target', async (values, client) => ({
    value: await client.request('/api/deployments/client-rollout', post({ id: text(values, 'id'), start: values.start === true })),
  }), [{ name: 'id', type: 'string', required: true, description: 'Original frozen client rollout ID' },
    { name: 'start', type: 'boolean', required: false, description: 'Authorize package preparation; local restart applies the target' }])

  command(['deployments', 'main-rollout-preview'], 'Freeze or query the original accepted MAIN client batch', async (_values, client) => ({ value: await client.request('/api/deployments/main-rollout-preview', post({})) }))
  command(['deployments', 'main-rollout'], 'Query or start the fixed MAIN batch with independent device requests', async (values, client) => ({ value: await client.request('/api/deployments/main-rollout', post({ candidateId: text(values, 'candidate'), start: values.start === true })) }), [
    { name: 'candidate', type: 'string', required: true, description: 'Exact accepted MAIN candidate ID' },
    { name: 'start', type: 'boolean', required: false, description: 'Authorize the fixed device requests' },
  ])
  command(['deployments', 'main-admission'], 'Read MAIN validation membership and verified acceptance', async (_values, client) => ({ value: await client.request('/api/deployments/main-admission') }))
  command(['deployments', 'main-accept'], 'Verify retained MAIN deployment and business evidence in Control', async (values, client) => ({ value: await client.request('/api/deployments/main-accept', post({
    deploymentId: text(values, 'deployment-id'), clientNodeId: text(values, 'client'), businessOperations: JSON.parse(text(values, 'operations')),
  })) }), [{ name: 'deployment-id', type: 'string', required: true, description: 'Original server deployment ID' }, { name: 'client', type: 'string', required: true, description: 'Fixed validation client ID' }, { name: 'operations', type: 'string', required: true, description: 'Business operation identities as JSON' }])
  command(['deployments', 'main-hold-status'], 'Read the installation hold owner and original active deployment identities', async (_values, client) => ({ value: await client.request('/api/deployments/main-hold') }))
  command(['deployments', 'main-hold'], 'Acquire, release, cancel or reconcile the local server installation hold', async (values, client) => {
    const action = text(values, 'action'), candidateId = text(values, 'candidate')
    const previousHold = { candidateId: text(values, 'previous-candidate'), createdBy: text(values, 'previous-owner'), createdAt: text(values, 'previous-created-at') }
    if (!['acquire', 'release', 'cancel', 'reconcile'].includes(action) || !/^[a-f0-9]{64}$/.test(candidateId)
      || (action === 'reconcile' ? !isMainInstallationHold(previousHold) : ['previous-candidate', 'previous-owner', 'previous-created-at'].some(name => values[name] !== undefined))) throw new Error('invalid main installation hold')
    return { value: await client.request(`/api/deployments/main-hold/${action}`, post({ candidateId, ...(action === 'reconcile' ? { previousHold } : {}) })) }
  }, [{ name: 'action', type: 'string', required: true, description: 'acquire, release, cancel or reconcile' }, { name: 'candidate', type: 'string', required: true, description: 'Exact candidate ID' },
    { name: 'previous-candidate', type: 'string', required: false, description: 'Exact previous hold candidate; required only for reconcile' },
    { name: 'previous-owner', type: 'string', required: false, description: 'Exact previous hold owner; required only for reconcile' },
    { name: 'previous-created-at', type: 'string', required: false, description: 'Exact previous hold timestamp; required only for reconcile' }])
  command(['server', 'identity'], 'Read the actual instance purpose and artifact channel', async (_values, client) => ({ value: { ...await client.request<Record<string, unknown>>('/api/instance'), origin: client.context.server } }))

  command(['deployments', 'preview'], 'Create a frozen deployment preview', async (values, client) => {
    const clients = text(values, 'clients'), group = text(values, 'group'), scope = text(values, 'scope') || 'client', targets = text(values, 'targets')
    if (Boolean(clients) === Boolean(group) && scope !== 'server' && !text(values, 'plugins')) throw new Error('select clients with exactly one of --clients or --group')
    if (values['auto-confirm-core'] && !['test', 'dev', 'main'].includes(client.context.environment)) throw new Error('automatic Core confirmation is available only in the test environment')
    if (text(values, 'components') || text(values, 'enable-components')) {
      const current = await client.request<{ deploymentCapabilities?: { latestTargets?: boolean } }>('/api/server-overview?view=current')
      if (!current.deploymentCapabilities?.latestTargets) throw new Error('Control must be upgraded before using domain selection options')
    }
    const parsedTargets = targets ? csv(targets).map(item => { const split = item.lastIndexOf('@'); if (split < 1) throw new Error('targets must use component@version'); return { componentId: item.slice(0, split), version: item.slice(split + 1) } }) : []
    const selection = clients ? { nodeIds: csv(clients) } : group ? { groupId: group } : { nodeIds: [] }
    return { value: await client.request('/api/deployments/preview', post({ ...selection, ...(text(values, 'request-key') ? { requestKey: text(values, 'request-key'), requestExpiresAt: text(values, 'request-expires-at') } : {}), scope, targets: parsedTargets, ...(text(values, 'plugins') ? { plugins: csv(text(values, 'plugins')), pluginAction: text(values, 'plugin-action') || 'install' } : {}), ...(values['all-latest'] ? { allLatest: true } : {}), ...(text(values, 'enable-components') ? { enableTargets: csv(text(values, 'enable-components')) } : {}), ...(text(values, 'components') ? { latestTargets: csv(text(values, 'components')) } : {}),
      ...(values['auto-confirm-core'] ? { autoConfirmCore: true } : {}) })) }
  }, [
    { name: 'clients', type: 'string', required: false, description: 'Comma-separated client IDs' }, { name: 'group', type: 'string', required: false, description: 'Group ID' },
    { name: 'request-expires-at', type: 'string', required: false, description: 'Immutable ISO creation deadline within one day; required with request-key' },
    { name: 'request-key', type: 'string', required: false, description: 'Immutable 64-character hex request identity; repeats return the original preview' },
    { name: 'plugins', type: 'string', required: false, description: 'Source plugin IDs, expanded with dependencies by Control' }, { name: 'plugin-action', type: 'string', required: false, description: 'install or disable; requires --plugins' },
    { name: 'scope', type: 'string', required: false, description: 'client, server or all' }, { name: 'targets', type: 'string', required: false, description: 'Comma-separated component@version targets' },
    { name: 'enable-components', type: 'string', required: false, description: 'Explicitly reactivate selected server targets' },
    { name: 'components', type: 'string', required: false, description: 'Server component roots for --all-latest, including new features' },
    { name: 'all-latest', type: 'boolean', required: false, description: 'Select latest eligible versions' },
    { name: 'auto-confirm-core', type: 'boolean', required: false, description: 'Test only: authorize the frozen Core replacement without local confirmation' },
  ])
  command(['deployments', 'start'], 'Start a frozen deployment', async (values, client) => {
    const policy = text(values, 'policy') || 'independent'
    if (!['independent', 'manual'].includes(policy)) throw new Error('deployment policy must be independent or manual')
    return { value: await client.request(`/api/deployments/${encodeURIComponent(text(values, 'id'))}/start`, post({ policy })) }
  }, [
    { name: 'id', type: 'string', required: true, description: 'Deployment preview ID' },
    { name: 'policy', type: 'string', required: false, description: 'independent (default) or manual' },
  ])
  for (const action of ['switch', 'withdraw'] as const) command(['deployments', action], `${action} a frozen deployment`, async (values, client) => ({
    value: await client.request(`/api/deployments/${encodeURIComponent(text(values, 'id'))}/${action}`, post({})),
  }), [{ name: 'id', type: 'string', required: true, description: 'Deployment preview ID' }])
  command(['deployments', 'reconcile-error'], 'Resolve a current parent error against an exact confirmed target receipt', async (values, client) => ({
    value: await client.request(`/api/deployments/${encodeURIComponent(text(values, 'id'))}/reconcile-error`, post({
      targetNodeId: text(values, 'target'), preparationId: text(values, 'preparation-id'), reason: text(values, 'reason'),
    })),
  }), [
    { name: 'id', type: 'string', required: true, description: 'Frozen deployment plan ID' },
    { name: 'target', type: 'string', required: true, description: 'Exact deployment target node ID' },
    { name: 'preparation-id', type: 'string', required: true, description: 'Exact target preparation ID' },
    { name: 'reason', type: 'string', required: true, description: 'Auditable reconciliation reason' },
  ])
  command(['deployments', 'reconcile-legacy-client'], 'Reconcile stuck legacy deployment work on a protocol 1 client', async (values, client) => ({
    value: await client.request('/api/deployments/reconcile-legacy-client', post({
      nodeId: text(values, 'client'), reason: text(values, 'reason'),
    })),
  }), [
    { name: 'client', type: 'string', required: true, description: 'Exact protocol 1 client node ID' },
    { name: 'reason', type: 'string', required: true, description: 'Auditable reconciliation reason' },
  ])
  command(['deployments', 'wait'], 'Observe delivery receipts or deployment completion', async (values, client) => {
    type Status = import('../../../operations/applications/deployment/contracts/deployment-history.js').DeploymentStatus
    const id = text(values, 'id'), timeoutMs = Number(values.timeout ?? 600) * 1000, deadline = Date.now() + timeoutMs
    const until = text(values, 'until') || 'completed'
    if (!['received', 'completed'].includes(until)) throw new Error('deployment wait until must be received or completed')
    if (timeoutMs < 0) throw new Error('deployment wait timeout must not be negative')
    let latest: Status = { preview: null, execution: null }, signal: AbortSignal | undefined
    let observation: { transientErrors: number; responseStatus: number; contentType: string; observedAt: string } | undefined
    const decorated = (value: unknown) => observation ? { ...(value as Record<string, unknown>), waitObservation: observation } : value
    const read = <T>(path: string) => {
      signal = timeoutMs > 0 ? AbortSignal.timeout(Math.max(1, deadline - Date.now())) : undefined
      return client.request<T>(path, { signal })
    }
    const record = async () => read<{ preview: unknown; execution: unknown }>(`/api/deployments/${encodeURIComponent(id)}/record`)
    const timedOut = () => ({ exitCode: latest.preview?.error || until === 'completed' && latest.execution?.hosts.some(host => failedPhases.has(host.phase)) ? 1 : 4,
      value: decorated({ timeout: true, deploymentId: id, preview: latest.preview, execution: latest.execution }) })
    for (;;) {
      if (timeoutMs > 0 && Date.now() >= deadline) return timedOut()
      try {
        const status = await read<Status>(`/api/deployments/${encodeURIComponent(id)}/status`)
        if (!status || !Object.hasOwn(status, 'preview') || !Object.hasOwn(status, 'execution')
          || status.preview !== null && (!status.preview || typeof status.preview.id !== 'string')
          || status.execution !== null && (!status.execution || !Array.isArray(status.execution.hosts) || !status.execution.hosts.length
            || !Array.isArray(status.execution.plan?.hosts) || !status.execution.plan.hosts.some(host => host.role === 'server')
            || status.execution.hosts.some(host => typeof host.nodeId !== 'string' || host.receivedAt !== undefined && (typeof host.receivedAt !== 'string' || !Number.isFinite(Date.parse(host.receivedAt))) || !['preparing', 'ready', 'switching', 'restoring', ...terminalPhases].includes(host.phase)))) throw new Error('invalid deployment status response')
        latest = status
        const { preview, execution } = status
        if (preview?.error) return { exitCode: 1, value: decorated({ deploymentId: id, error: preview.error, preview: (await record()).preview }) }
        if (execution && until === 'received') {
          const nodes = await read<Array<{ id: string; health: string }>>('/api/nodes')
          if (!Array.isArray(nodes) || nodes.some(node => typeof node.id !== 'string' || typeof node.health !== 'string')) throw new Error('invalid node status response')
          const delivery = execution.plan.hosts.filter(host => host.role === 'client').map(host => {
            const state = execution.hosts.find(item => item.nodeId === host.nodeId)
            if (!state) throw new Error('deployment status is missing a target device')
            const outcome = host.deliveryRequired === false ? 'not-required' : state.receivedAt ? 'received'
              : terminalPhases.has(state.phase) ? 'not-received'
                : nodes.find(node => node.id === host.nodeId)?.health === 'offline' ? 'pending-offline' : 'pending'
            return { nodeId: state.nodeId, outcome, receivedAt: state.receivedAt, phase: state.phase, error: state.error }
          })
          if (!delivery.length) throw new Error('deployment has no client targets to observe')
          if (delivery.every(item => item.outcome !== 'pending')) return { exitCode: delivery.some(item => item.outcome === 'not-received') ? 1 : 0,
            value: decorated({ deploymentId: id, outcome: delivery.some(item => item.outcome === 'not-received') ? 'partial'
              : delivery.some(item => item.outcome === 'pending-offline') ? 'deferred-offline' : 'received', delivery, execution }) }
        }
        if (execution && until === 'completed' && (execution.hosts.every(host => terminalPhases.has(host.phase)) || execution.hosts.some(host => failedPhases.has(host.phase)))) {
          const full = (await record()).execution
          if (!full || typeof full !== 'object') throw new Error('invalid deployment record response')
          return { exitCode: execution.hosts.some(host => failedPhases.has(host.phase)) ? 1 : 0, value: decorated(full) }
        }
        if (execution && until === 'completed') {
          const server = execution.plan.hosts.find(host => host.role === 'server')!
          if (execution.hosts.find(host => host.nodeId === server.nodeId)?.phase === 'completed') {
            const nodes = await read<Array<{ id: string; health: string }>>('/api/nodes')
            const offline = new Set(nodes.filter(node => node.health === 'offline').map(node => node.id))
            const pending = execution.hosts.filter(host => !terminalPhases.has(host.phase))
            if (pending.length && pending.every(host => offline.has(host.nodeId))) return { value: decorated({ outcome: 'deferred-offline', deploymentId: id,
              deferredNodeIds: pending.map(host => host.nodeId), execution }) }
          }
        }
      } catch (error) {
        const expired = signal?.aborted && error === signal.reason && Date.now() >= deadline
        const switching = error instanceof HttpResponseError && [502, 503, 504].includes(error.responseStatus)
          && ['json', 'non-json'].includes(error.responseBodyKind ?? '')
        if (!switching && !expired) throw error
        if (switching) observation = { transientErrors: (observation?.transientErrors ?? 0) + 1,
          responseStatus: error.responseStatus, contentType: error.responseContentType ?? '', observedAt: new Date().toISOString() }
      }
      if (Date.now() >= deadline) return timedOut()
      await new Promise(resolve => setTimeout(resolve, Math.min(1_000, deadline - Date.now())))
    }
  }, [{ name: 'id', type: 'string', required: true, description: 'Deployment preview or plan ID' }, { name: 'timeout', type: 'integer', required: false, description: 'Timeout seconds' }, { name: 'until', type: 'string', required: false, description: 'received: real per-device acknowledgement; completed (default): actual upgrade result' }])

  command(['clients', 'logs', 'pull'], 'Collect local client or attached remote headless logs to OBS and return or download the archive', async (values, client) => {
    const nodeId = text(values, 'client').trim()
    const endpointId = text(values, 'endpoint').trim()
    const user = text(values, 'user').trim()
    if ((!nodeId && !endpointId && !user) || (Boolean(user) && (Boolean(nodeId) || Boolean(endpointId)))) {
      throw new Error('specify --client, --endpoint (optionally with --client), or --user')
    }
    const wait = !Boolean(values['no-wait'])
    const timeoutSec = values.timeout !== undefined ? Number(values.timeout) : 120
    if (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1) throw new Error('timeout must be a positive integer')
    const ttlSeconds = values.ttl !== undefined ? Number(values.ttl) : undefined
    const out = text(values, 'out').trim()
    const toStdout = Boolean(values.stdout)
    const urlOnly = Boolean(values['url-only'])
    const decompress = Boolean(values.decompress)
    if (urlOnly && (out || toStdout)) throw new Error('--url-only cannot be combined with --out or --stdout')
    if (out && toStdout) throw new Error('--out and --stdout are mutually exclusive')
    if (user && toStdout) throw new Error('--stdout cannot be combined with --user; use --out <dir> or --url-only')

    if (!user) {
      let created: OperationState
      if (nodeId && !endpointId) {
        created = await client.request<OperationState>('/api/operations', post({ nodeId, kind: 'collect-logs' }))
      } else {
        const nodes = await client.request<NodeState[]>('/api/nodes')
        const matches: Array<{ host: NodeState; attached: AttachedEndpointSummary }> = []
        for (const candidate of nodes) {
          if (candidate.lifecycle === 'revoked' || candidate.lifecycle === 'uninstalled' || !isControlPushEligibleNode(candidate)) continue
          if (nodeId && candidate.id !== nodeId) continue
          const found = candidate.attachedEndpoints?.find(item => item.endpointId === endpointId)
          if (found) matches.push({ host: candidate, attached: found })
        }
        if (matches.length === 0) {
          throw new Error(nodeId
            ? `attached remote endpoint ${endpointId} not found on host ${nodeId}`
            : `attached remote endpoint not found: ${endpointId}`)
        }
        if (matches.length > 1) {
          const hostIds = matches.map(item => item.host.id).join(', ')
          throw new Error(`attached remote endpoint ${endpointId} matches multiple hosts (${hostIds}); specify --client <nodeId> alongside --endpoint`)
        }
        const { host, attached } = matches[0]!
        if (host.health === 'offline') throw new Error(`host client ${host.id} for remote endpoint ${endpointId} is offline`)
        if (!attached.connected) throw new Error(`remote endpoint ${endpointId} is not connected on host ${host.id}`)
        created = await client.request<OperationState>('/api/operations', post({ nodeId: host.id, kind: 'collect-remote-logs', endpointId }))
      }
      if (!wait) return { value: created }
      const deadline = Date.now() + timeoutSec * 1_000
      let latest: OperationState = created
      let pollIntervalMs = 250
      while (latest.status === 'pending') {
        const remainingBeforeSleep = deadline - Date.now()
        if (remainingBeforeSleep <= 0) {
          return { exitCode: 4, value: { timeout: true, operationId: created.id, nodeId: created.nodeId, ...(created.endpointId ? { endpointId: created.endpointId } : {}), status: latest.status } }
        }
        const sleepMs = Math.min(pollIntervalMs, Math.max(0, remainingBeforeSleep - 200))
        if (sleepMs > 0) await new Promise(resolve => setTimeout(resolve, sleepMs))
        pollIntervalMs = 1_000
        const remainingForPoll = deadline - Date.now()
        if (remainingForPoll <= 0) {
          return { exitCode: 4, value: { timeout: true, operationId: created.id, nodeId: created.nodeId, ...(created.endpointId ? { endpointId: created.endpointId } : {}), status: latest.status } }
        }
        try {
          const operations = await client.request<OperationState[]>('/api/operations', { signal: AbortSignal.timeout(Math.max(50, remainingForPoll)) })
          const found = operations.find(item => item.id === created.id)
          if (found) latest = found
        } catch (error) {
          if (isTimeoutError(error) && Date.now() >= deadline) {
            return { exitCode: 4, value: { timeout: true, operationId: created.id, nodeId: created.nodeId, ...(created.endpointId ? { endpointId: created.endpointId } : {}), status: latest.status } }
          }
          throw error
        }
        if (latest.status === 'pending' && Date.now() + 200 >= deadline) {
          const tail = deadline - Date.now()
          if (tail > 0) await new Promise(resolve => setTimeout(resolve, tail))
          return { exitCode: 4, value: { timeout: true, operationId: created.id, nodeId: created.nodeId, ...(created.endpointId ? { endpointId: created.endpointId } : {}), status: latest.status } }
        }
      }
      if (latest.status !== 'succeeded') {
        return { exitCode: 1, value: latest }
      }
      const downloadSignal = AbortSignal.timeout(CLIENT_LOG_DOWNLOAD_TIMEOUT_MS)
      const download = await client.request<ClientLogDownloadUrl>(
        `/api/operations/${encodeURIComponent(latest.id)}/log-download-url`,
        { ...post(ttlSeconds !== undefined ? { ttlSeconds } : {}), signal: downloadSignal },
      )
      return resolveClientLogDownloadOutput(download, values, downloadSignal)
    }

    const nodes = await client.request<NodeState[]>('/api/nodes')
    const matchedNodes = nodes.filter(node =>
      node.lifecycle !== 'revoked'
      && node.lifecycle !== 'uninstalled'
      && isControlPushEligibleNode(node)
      && matchesNodeUser(node, user),
    )
    if (!matchedNodes.length) {
      throw new Error(`no active clients found for user: ${user}`)
    }

    type UserLogTarget = {
      targetType: 'client' | 'remote-headless'
      nodeId: string
      hostHostname: string
      hostname: string
      endpointId?: string
      name?: string
      skipReason?: string
    }
    const planned: UserLogTarget[] = []
    for (const host of matchedNodes) {
      planned.push({
        targetType: 'client',
        nodeId: host.id,
        hostHostname: host.hostname,
        hostname: host.hostname,
        ...(host.health === 'offline' ? { skipReason: 'client is offline' } : {}),
      })
      for (const attached of host.attachedEndpoints ?? []) {
        planned.push({
          targetType: 'remote-headless',
          nodeId: host.id,
          hostHostname: host.hostname,
          hostname: attached.hostname,
          endpointId: attached.endpointId,
          name: attached.name,
          ...(host.health === 'offline'
            ? { skipReason: 'host client is offline' }
            : !attached.connected
              ? { skipReason: 'remote endpoint is not connected' }
              : {}),
        })
      }
    }

    type UserLogResultEntry = {
      targetType: 'client' | 'remote-headless'
      nodeId: string
      hostname: string
      endpointId?: string
      name?: string
      operationId?: string
      status: 'pending' | 'succeeded' | 'failed' | 'indeterminate' | 'timeout' | 'skipped'
      reason?: string
      error?: string
      out?: string
      decompressed?: boolean
      bytesWritten?: number
      downloadUrl?: string
      expiresAt?: string
      sizeBytes?: number
      sha256?: string
      sources?: string
      truncated?: boolean
    }
    const entries: UserLogResultEntry[] = planned.map(item => ({
      targetType: item.targetType,
      nodeId: item.nodeId,
      hostname: item.hostname,
      ...(item.endpointId ? { endpointId: item.endpointId } : {}),
      ...(item.name ? { name: item.name } : {}),
      status: item.skipReason ? 'skipped' : 'pending',
      ...(item.skipReason ? { reason: item.skipReason } : {}),
    }))

    const queuedIndices: number[] = []
    await runWithConcurrency(planned, USER_LOG_PULL_CONCURRENCY, async (item, index) => {
      if (item.skipReason) return
      try {
        const payload = item.endpointId
          ? { nodeId: item.nodeId, kind: 'collect-remote-logs', endpointId: item.endpointId }
          : { nodeId: item.nodeId, kind: 'collect-logs' }
        const created = await client.request<OperationState>('/api/operations', post(payload))
        entries[index]!.operationId = created.id
        queuedIndices.push(index)
      } catch (error) {
        entries[index]!.status = 'failed'
        entries[index]!.error = error instanceof Error ? error.message : String(error)
      }
    })

    if (!wait) {
      const failedCount = entries.filter(item => item.status === 'failed').length
      const queuedCount = queuedIndices.length
      return {
        exitCode: queuedCount > 0 && failedCount === 0 ? 0 : 1,
        value: { user, targets: entries },
      }
    }

    const deadline = Date.now() + timeoutSec * 1_000
    const pendingByOpId = new Map<string, number>()
    for (const index of queuedIndices) {
      const opId = entries[index]!.operationId
      if (opId) pendingByOpId.set(opId, index)
    }
    let userPollIntervalMs = 250
    while (pendingByOpId.size > 0) {
      const remainingBeforeSleep = deadline - Date.now()
      if (remainingBeforeSleep <= 0) {
        for (const index of pendingByOpId.values()) entries[index]!.status = 'timeout'
        break
      }
      const sleepMs = Math.min(userPollIntervalMs, Math.max(0, remainingBeforeSleep - 200))
      if (sleepMs > 0) await new Promise(resolve => setTimeout(resolve, sleepMs))
      userPollIntervalMs = 1_000
      const remainingForPoll = deadline - Date.now()
      if (remainingForPoll <= 0) {
        for (const index of pendingByOpId.values()) entries[index]!.status = 'timeout'
        break
      }
      let operations: OperationState[]
      try {
        operations = await client.request<OperationState[]>('/api/operations', { signal: AbortSignal.timeout(Math.max(50, remainingForPoll)) })
      } catch (error) {
        if (isTimeoutError(error) && Date.now() >= deadline) {
          for (const index of pendingByOpId.values()) entries[index]!.status = 'timeout'
          break
        }
        throw error
      }
      const byId = new Map(operations.map(item => [item.id, item]))
      for (const [opId, index] of [...pendingByOpId.entries()]) {
        const latest = byId.get(opId)
        if (!latest || latest.status === 'pending') continue
        pendingByOpId.delete(opId)
        entries[index]!.status = latest.status
        if (latest.error !== undefined) entries[index]!.error = latest.error
      }
      if (pendingByOpId.size > 0 && Date.now() + 200 >= deadline) {
        const tail = deadline - Date.now()
        if (tail > 0) await new Promise(resolve => setTimeout(resolve, tail))
        for (const index of pendingByOpId.values()) entries[index]!.status = 'timeout'
        break
      }
    }

    const extension = decompress ? '.jsonl' : '.jsonl.gz'
    const outputFileNames = new Map<number, string>()
    if (out && !urlOnly) {
      const usedNames = new Set<string>()
      for (let index = 0; index < entries.length; index++) {
        if (entries[index]!.status !== 'succeeded' || !entries[index]!.operationId) continue
        const plan = planned[index]!
        const base = plan.endpointId
          ? `${sanitizeLogFileSegment(plan.hostHostname, 'host')}__${sanitizeLogFileSegment(plan.name ?? plan.hostname, 'remote')}__${sanitizeLogFileSegment(plan.endpointId.slice(0, 8), 'ep')}`
          : `${sanitizeLogFileSegment(plan.hostname, 'client')}__${sanitizeLogFileSegment(plan.nodeId.slice(0, 8), 'node')}`
        let fileName = `${base}${extension}`
        let suffix = 2
        while (usedNames.has(fileName)) {
          fileName = `${base}-${suffix++}${extension}`
        }
        usedNames.add(fileName)
        outputFileNames.set(index, fileName)
      }
    }
    const downloadSignal = AbortSignal.timeout(CLIENT_LOG_DOWNLOAD_TIMEOUT_MS)
    await runWithConcurrency(entries, USER_LOG_PULL_CONCURRENCY, async (entry, index) => {
      if (entry.status !== 'succeeded' || !entry.operationId) return
      try {
        const download = await client.request<ClientLogDownloadUrl>(
          `/api/operations/${encodeURIComponent(entry.operationId)}/log-download-url`,
          { ...post(ttlSeconds !== undefined ? { ttlSeconds } : {}), signal: downloadSignal },
        )
        const fileName = outputFileNames.get(index)
        if (out && !urlOnly && fileName) {
          const written = await writeVerifiedClientLogFile(download, join(out, fileName), decompress, downloadSignal)
          Object.assign(entry, {
            out: written.out,
            decompressed: written.decompressed,
            bytesWritten: written.bytesWritten,
            sizeBytes: written.sizeBytes,
            sha256: written.sha256,
            ...(written.sources !== undefined ? { sources: written.sources } : {}),
            ...(written.truncated !== undefined ? { truncated: written.truncated } : {}),
          })
        } else {
          Object.assign(entry, {
            downloadUrl: download.downloadUrl,
            expiresAt: download.expiresAt,
            sizeBytes: download.sizeBytes,
            sha256: download.sha256,
            ...(download.sources !== undefined ? { sources: download.sources } : {}),
            ...(download.truncated !== undefined ? { truncated: download.truncated } : {}),
          })
        }
      } catch (error) {
        entry.status = 'failed'
        entry.error = error instanceof Error ? error.message : String(error)
      }
    })

    const summary = {
      total: entries.length,
      succeeded: entries.filter(item => item.status === 'succeeded').length,
      failed: entries.filter(item => item.status === 'failed' || item.status === 'indeterminate').length,
      timedOut: entries.filter(item => item.status === 'timeout').length,
      skipped: entries.filter(item => item.status === 'skipped').length,
    }
    const exitCode = summary.failed > 0 || summary.succeeded === 0
      ? (summary.timedOut > 0 && summary.failed === 0 ? 4 : 1)
      : summary.timedOut > 0 ? 4 : 0
    return { exitCode, value: { user, summary, targets: entries } }
  }, [
    { name: 'client', type: 'string', required: false, description: 'Target client device ID' },
    { name: 'endpoint', type: 'string', required: false, description: 'Target attached remote headless endpoint ID' },
    { name: 'user', type: 'string', required: false, description: 'Target bound account username or user ID (collects all devices and attached remote endpoints)' },
    { name: 'no-wait', type: 'boolean', required: false, description: 'Return immediately after queuing the log collection operation(s)' },
    { name: 'timeout', type: 'integer', required: false, description: 'Wait timeout in seconds (default: 120)' },
    { name: 'ttl', type: 'integer', required: false, description: 'Download URL TTL in seconds' },
    { name: 'url-only', type: 'boolean', required: false, description: 'Return short-lived download URL(s) without downloading' },
    { name: 'out', type: 'string', required: false, description: 'Save the verified archive to a local file path (or directory when using --user)' },
    { name: 'decompress', type: 'boolean', required: false, description: 'Decompress gzip content when writing --out' },
    { name: 'stdout', type: 'boolean', required: false, description: 'Download, verify sha256, decompress and write logs to stdout (single target only)' },
  ])

  command(['clients', 'logs', 'download'], 'Issue a short-lived download URL for a completed log collection operation (collect-logs or collect-remote-logs) or download it locally', async (values, client) => {
    const id = text(values, 'id')
    const ttlSeconds = values.ttl !== undefined ? Number(values.ttl) : undefined
    const downloadSignal = AbortSignal.timeout(CLIENT_LOG_DOWNLOAD_TIMEOUT_MS)
    const download = await client.request<ClientLogDownloadUrl>(
      `/api/operations/${encodeURIComponent(id)}/log-download-url`,
      { ...post(ttlSeconds !== undefined ? { ttlSeconds } : {}), signal: downloadSignal },
    )
    return resolveClientLogDownloadOutput(download, values, downloadSignal)
  }, [
    { name: 'id', type: 'string', required: true, description: 'Completed collect-logs or collect-remote-logs operation ID' },
    { name: 'ttl', type: 'integer', required: false, description: 'Download URL TTL in seconds' },
    { name: 'url-only', type: 'boolean', required: false, description: 'Return the short-lived download URL without downloading' },
    { name: 'out', type: 'string', required: false, description: 'Save the verified archive to a local file path' },
    { name: 'decompress', type: 'boolean', required: false, description: 'Decompress gzip content when writing --out' },
    { name: 'stdout', type: 'boolean', required: false, description: 'Download, verify sha256, decompress and write logs to stdout' },
  ])

  command(['releases', 'withdraw'], 'Withdraw published releases', async (values, client) => ({ value: await client.request('/api/releases/withdraw', post({
    catalogRevision: text(values, 'catalog-revision'), reason: text(values, 'reason'), targets: csv(text(values, 'targets')).map(item => { const split = item.lastIndexOf('@'); if (split < 1) throw new Error('targets must use component@version'); return { componentId: item.slice(0, split), version: item.slice(split + 1) } }),
  })) }), [
    { name: 'catalog-revision', type: 'string', required: true, description: 'Catalog revision' }, { name: 'targets', type: 'string', required: true, description: 'Comma-separated component@version targets' },
    { name: 'reason', type: 'string', required: true, description: 'Withdrawal reason' },
  ])
}
