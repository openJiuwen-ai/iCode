// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { packDataAccess, packDataAccessServer, type BundleArtifact } from '../../../domain/data-access/pack.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { flowTest, caseTest, checkpoint, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { createContractSchemaValidator, createPluginCliHarness } from '../../../../engineering/testing/plugin-cli-harness.js'
import { checkedCliContributions } from '../../../../framework/shared/plugin-validation/cli-contribution.js'
import { createDataAccessCliOperationCache, dataAccessCliContributions, executeDataAccessCli } from '../../../domain/data-access/src/client/cli.js'
import { CODEX_ROLLOUT_SOURCE_FORMAT, extractCodexFirstUserInput, extractCodexFirstUserInputFromPrefix, extractCodexRolloutEntries, extractCodexTokenUsage, extractCodexTotalTokens, isCodexInjectedUserContext, parseCodexRolloutJsonl, parseSessionObjectBytes } from '@icode-teams/internal-session-ui/codex-rollout'
import { checkedDataAccessEvent, checkedDataAccessRequest, checkedInsightsSummaryResponse, checkedItemsQueryResponse, type DataAccessEvent, type InsightsSummaryResponse, type ItemsQueryResponse, type StatsQueryResponse } from '../../../domain/data-access/src/contract.js'
import { checkedChange } from '../../../domain/data-access/src/service/data-platform-source.js'
import { classifySessionContent, extractTokenUsage, extractTotalTokens, PREVIEW_CHARS } from '../../../domain/data-access/src/service/message-stats.js'
import { initStore } from '../../../domain/data-access/src/service/store.js'
import { startSyncWorker } from '../../../domain/data-access/src/service/sync-worker.js'
import { portableFixture } from '../../support/portable-database.js'
import { pathToFileURL } from 'node:url'

const loadPackedDataAccessServer = async (root: string) => {
  const artifactFile = join(root, 'server-artifact.json')
  await packDataAccessServer('1.0.0', artifactFile)
  const packed = JSON.parse(await readFile(artifactFile, 'utf8')) as { files: Record<string, string> }
  const entry = join(root, 'server.js')
  await writeFile(entry, packed.files['server.js']!)
  const loaded = await importFixtureModule(pathToFileURL(entry).href) as {
    default: (ctx: unknown, config: unknown) => Promise<void>
  }
  return loaded.default
}

async function loadPackedDataAccessClient(root: string) {
  const artifactFile = join(root, 'artifact.json')
  await packDataAccess('1.0.0', artifactFile)
  const packed = JSON.parse(await readFile(artifactFile, 'utf8')) as BundleArtifact
  const entry = join(root, 'business.js')
  await writeFile(entry, packed.files['business.js'])
  const loaded = await importFixtureModule(pathToFileURL(entry).href) as { default: (ctx: unknown) => void }
  interface Provided { call(input: unknown, callPlugin?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
  let provided: Provided | undefined
  const ctx = {
    provide: (_name: string, service: Provided) => { provided = service },
    observe: {
      run: (_name: string, _attributes: unknown, fn: (operation: { event(): void; result(): void }) => unknown) =>
        fn({ event() { }, result() { } }),
    },
  }
  loaded.default(ctx)
  return provided
}

function serverUrl(server: ReturnType<typeof createServer>): string {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function rolloutServer(rolloutLines: string) {
  const rolloutBytes = Buffer.from(rolloutLines, 'utf8')
  const rolloutSha = createHash('sha256').update(rolloutBytes).digest('hex')
  const dpServer = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/object') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(rolloutBytes)
        return
      }
      const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input?: { action?: string } } : {}
      res.writeHead(200, { 'content-type': 'application/json' })
      if (parsed.input?.action === 'objects.locate') {
        res.end(JSON.stringify({
          found: true,
          sizeBytes: rolloutBytes.length,
          sourceFormat: CODEX_ROLLOUT_SOURCE_FORMAT,
          ticket: {
            key: `obj/${rolloutSha}`,
            url: `${serverUrl(dpServer)}/object`,
            method: 'GET',
            headers: {},
            successStatuses: [200],
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }))
        return
      }
      res.end(JSON.stringify({ changes: [], nextCursor: '1970-01-01T00:00:00Z' }))
    })
  })
  return { dpServer, rolloutBytes, rolloutSha }
}

type Stop = () => Promise<void> | void
type PackedService = { call(input: unknown, principal?: unknown, callPlugin?: unknown): Promise<unknown> }

function workerContext(stops: Stop[]) {
  return {
    observe: {
      run: async (_name: string, _attrs: unknown, fn: (op: { event(): void; result(): void }) => Promise<unknown>) =>
        fn({ event() {}, result() {} }),
      event() {},
    },
    effect: (factory: () => (() => Promise<void> | void) | void) => {
      const stop = factory()
      if (stop) stops.push(stop)
    },
    logger: () => ({ warn() {}, info() {}, error() {} }),
  }
}

async function withDataAccessServer(
  name: string,
  dpServer: ReturnType<typeof createServer>,
  path: string,
  run: (options: {
    root: string
    fixture: Awaited<ReturnType<typeof portableFixture>>
    context: ReturnType<typeof workerContext>
    startServer(): Promise<PackedService | undefined>
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), `icode-data-access-${name}-`))
  const tables = ['data_access_events', 'data_access_records', 'data_access_audit', 'data_access_worker_state', 'data_access_kv', 'data_access_content_refs', 'data_access_sync_state', 'data_access_authorization_state', 'schema_migrations']
  const fixture = await portableFixture(`sqlite://${join(root, 'db.sqlite')}`, tables)
  const stops: Stop[] = []
  const context = workerContext(stops)
  const previous = new Map<string, string | undefined>()
  try {
    await new Promise<void>(resolve => dpServer.listen(0, '127.0.0.1', resolve))
    const settings = {
      ICODE_DATA_ACCESS_DP_SERVER_URL: serverUrl(dpServer) + path,
      ICODE_DATA_ACCESS_DP_CALL_TOKEN: 'test-token',
      ICODE_DATA_ACCESS_SYNC_INTERVAL_MS: '600000',
      ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS: '600000',
      ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS: '600000',
    }
    for (const [key, value] of Object.entries(settings)) {
      previous.set(key, process.env[key])
      process.env[key] = value
    }
    await run({
      root, fixture, context,
      async startServer() {
        const dataAccessServer = await loadPackedDataAccessServer(root)
        let service: PackedService | undefined
        await dataAccessServer({
          ...context,
          provide: (_name: string, svc: PackedService) => { service = svc },
        }, { dataDir: root, database: fixture.database })
        return service
      },
    })
  } finally {
    try {
      for (const stop of stops) await stop()
    } finally {
      dpServer.close()
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await fixture.close()
      await rm(root, { recursive: true, force: true })
    }
  }
}

flowTest('data-access bundle packs, loads, reports contributions, and surfaces channel errors', { category: 'business' }, async flow => {
  const records: TelemetryRecord[] = []
  const applied = bindObservedOperation(flow, () => records, {
    name: 'core.local_api', componentId: 'client-core', terminal: 'ok',
    checkpoints: { loaded: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } },
  })
  await applied.checkpoint('loaded', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-data-access-'))
    const credential = 'data-access-test-secret'
    await installClientPlatformFixture(root, {}, { 'client-core': ['7'], 'client-ui': ['7'], 'client-installer': ['7'] })
    const core = await startCore({ credential, dataDir: root, recordTelemetry: record => records.push(record) })
    const auth = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
    const request = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`http://127.0.0.1:${core.port}${path}`, { ...init, headers: { ...auth, ...init.headers } })
      return { response, value: await response.json() }
    }
    try {
      const artifactFile = join(root, 'artifact.json')
      await packDataAccess('1.0.0', artifactFile)
      const packed = JSON.parse(await readFile(artifactFile, 'utf8')) as BundleArtifact
      checkpoint.equal(packed.manifest.id, 'data-access')
      checkpoint.equal(packed.manifest.hostApi, '4')
      const directory = join(root, '1.0.0')
      await mkdir(directory)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
      await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(directory, file), source)))

      const loaded = await applied.run(() => {
        const headers = { ...auth }
        traceHeaders(headers)
        return fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, {
          method: 'POST', headers,
          body: JSON.stringify({ manifest: packed.manifest, artifactPath: directory }),
        })
      })
      checkpoint.equal(loaded.status, 200)
      checkpoint.equal((await loaded.json() as { component: { version: string } }).component.version, '1.0.0')

      const invalid = await request('/api/bundles/data-access/call', { method: 'POST', body: '{}' })
      checkpoint.equal(invalid.response.status, 400)
      checkpoint.match(String(invalid.value.error), /unsupported data-access action/)
      const noChannel = await request('/api/bundles/data-access/call', { method: 'POST', body: JSON.stringify({ action: 'products.list' }) })
      checkpoint.equal(noChannel.response.status, 400)
      checkpoint.match(String(noChannel.value.error), /account-access/)

      const contributions = await request('/api/bundles/contributions')
      checkpoint.deepEqual(contributions.value.bundles[0].contributions.map((item: { id: string }) => item.id), ['data-access-page', 'data-access-settings'])
      checkpoint.deepEqual(contributions.value.bundles[0].contributions.map((item: { slot: string }) => item.slot), ['page', 'settings'])
      checkpoint.equal(contributions.value.bundles[0].contributions[0].groupId, 'shared')
    } finally {
      await core.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

caseTest('packed data-access client bundle dispatches stats.query through the channel with response validation', { category: 'unit', reason: '回归：stats.query 曾在客户端分发器缺分支、贯穿落到 objects.get 响应校验而报 invalid data-access result（2026-10-29 真实 TEST 环境暴露，此前所有测试经 HTTP mock 或服务端直连绕过了该层）。打包后的 business.js 必须对 stats.query 有独立分支：合法响应校验透传、缺字段响应显式拒绝。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-dispatch-'))
  try {
    const provided = await loadPackedDataAccessClient(root)
    checkpoint.ok(provided, 'client bundle must provide the data-access service')
    const statsResult = { records: 2, objects: 1, users: 1, teams: 1, data_fresh_through: '2026-10-29T00:00:00Z', projection_lag_seconds: 0, stale: false }
    const response = await provided.call({ action: 'stats.query', product: 'agent-session' }, async () => statsResult)
    checkpoint.deepEqual(response, statsResult)
    await checkpoint.rejects(
      () => provided!.call({ action: 'stats.query', product: 'agent-session' }, async () => ({ records: 'NaN' })),
      /invalid data-access/,
    )

    const groupId = '11111111-2222-3333-4444-555555555555'
    let forwardedCount = 0
    const writeChannel = async (_id: string, input: unknown) => {
      forwardedCount++
      const payload = (input as { input: { action: string; enabled?: boolean } }).input
      if (payload.action === 'sharing.set') return { sharing: payload.enabled }
      if (payload.action === 'sync.run') return { action: 'sync.run', ok: true }
      throw Object.assign(new Error('unexpected action'), { status: 400 })
    }
    const shareRes = await provided.call({ action: 'data-cli.sharing.set', values: { group: groupId, enabled: true, 'operation-id': 'pack-share-1' } }, writeChannel)
    checkpoint.deepEqual(shareRes, { status: 'ok', value: { sharing: true } })
    const shareReplay = await provided.call({ action: 'data-cli.sharing.set', values: { group: groupId, enabled: true, 'operation-id': 'pack-share-1' } }, writeChannel)
    checkpoint.deepEqual(shareReplay, { status: 'ok', value: { sharing: true } })
    checkpoint.equal(forwardedCount, 1, 'identical operation-id replay must use cached receipt')
    const shareConflict = await provided.call({ action: 'data-cli.sharing.set', values: { group: groupId, enabled: false, 'operation-id': 'pack-share-1' } }, writeChannel) as { status: string; error: { code: string } }
    checkpoint.equal(shareConflict.status, 'rejected')
    checkpoint.equal(shareConflict.error.code, 'revision-conflict')
    checkpoint.equal(forwardedCount, 1, 'conflicting operation-id must not execute')
    const syncRes = await provided.call({ action: 'data-cli.sync.run', values: { 'operation-id': 'pack-sync-1' } }, writeChannel)
    checkpoint.deepEqual(syncRes, { status: 'ok', value: { action: 'sync.run', ok: true } })
    checkpoint.equal(forwardedCount, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-access CLI contributions fix agent-session examples, support flat group/stats filters, sharing.set, sync.run, permission-denied, and invalid-input guards', {
  category: 'unit',
  reason: 'Verifies all 10 data-access CLI commands, fixed agent-session examples, flat filter flags, write idempotency/conflict, permission-denied mapping, and invalid input no-side-effect guarantees.',
}, async () => {
  const checked = checkedCliContributions(dataAccessCliContributions)
  checkpoint.equal(checked.length, 10)
  checkpoint.ok(Buffer.byteLength(JSON.stringify(checked.map(item => item.documentation))) <= 128 * 1024)
  checkpoint.equal(JSON.stringify(checked).includes('agent-sessions'), false, 'all examples must use agent-session, never agent-sessions')

  const validator = createContractSchemaValidator(dataAccessCliContributions)
  for (const item of checked) {
    for (const example of item.documentation?.examples ?? []) {
      validator.validateInput(item.action, example.values)
    }
    if (item.effect === 'write') {
      checkpoint.ok(item.definition.options?.some(option => option.name === 'operation-id' && option.required))
    }
  }

  const groupA = '11111111-2222-3333-4444-555555555555'
  const groupB = '22222222-3333-4444-5555-666666666666'
  const forwarded: Array<Record<string, unknown>> = []
  let nextError: unknown
  let failSyncOnce = false
  const operations = createDataAccessCliOperationCache()

  const harness = createPluginCliHarness({
    componentId: 'data-access',
    componentVersion: '1.2.0',
    contributions: dataAccessCliContributions,
    validateSchemas: true,
    execute: ({ action, values }) => executeDataAccessCli({ action, values }, async request => {
      if (nextError !== undefined) {
        const error = nextError
        nextError = undefined
        throw error
      }
      const req = request as Record<string, unknown>
      forwarded.push(req)
      if (req.action === 'sharing.set') return { sharing: req.enabled }
      if (req.action === 'sync.run') {
        if (failSyncOnce) {
          failSyncOnce = false
          return { action: 'sync.run', ok: false, lastError: 'upstream scan failed' }
        }
        return { action: 'sync.run', ok: true }
      }
      if (req.action === 'items.query') {
        return { items: [], data_fresh_through: '2026-11-28T00:00:00Z', projection_lag_seconds: 0, stale: false }
      }
      if (req.action === 'stats.query') {
        return { records: 3, objects: 2, users: 1, teams: 1, data_fresh_through: '2026-11-28T00:00:00Z', projection_lag_seconds: 0, stale: false }
      }
      return { ok: true }
    }, operations),
  })

  const itemsRes = await harness.run(['data-access', 'items-query', '--product', 'agent-session', '--group-id', groupA, '--group-id', groupB, '--limit', '5', '--json'])
  checkpoint.equal(itemsRes.exitCode, 0)
  checkpoint.deepEqual(forwarded.at(-1), { action: 'items.query', product: 'agent-session', group_ids: [groupA, groupB], limit: 5 })

  const statsRes = await harness.run([
    'data-access', 'stats', '--product', 'agent-session',
    '--started-from', '2026-11-01', '--started-before', '2026-11-28',
    '--team-id', 'team-1', '--user-id', 'user-1', '--session-id', 'sess-1', '--repository-identity', 'github.com/org/repo',
    '--group-id', groupA, '--dimension', 'model', '--messages', '--json',
  ])
  checkpoint.equal(statsRes.exitCode, 0)
  checkpoint.deepEqual(forwarded.at(-1), {
    action: 'stats.query',
    product: 'agent-session',
    filters: {
      started_from: '2026-11-01',
      started_before: '2026-11-28',
      team_id: ['team-1'],
      user_id: ['user-1'],
      session_id: ['sess-1'],
      repository_identity: ['github.com/org/repo'],
    },
    group_ids: [groupA],
    dimensions: ['model'],
    messages: true,
  })

  const countBeforeInvalid = forwarded.length
  const mixedStats = await harness.run<{ status: string; error: { code: string } }>([
    'data-access', 'stats', '--group-id', groupA, '--input', JSON.stringify({ product: 'agent-session' }), '--json',
  ])
  checkpoint.equal(mixedStats.exitCode, 1)
  checkpoint.equal(mixedStats.parsed?.error.code, 'invalid-input')

  const badGroupUuid = await executeDataAccessCli({
    action: 'data-cli.sharing.set',
    values: { group: 'not-a-uuid', enabled: true, 'operation-id': 'share-bad' },
  }, async request => { forwarded.push(request as Record<string, unknown>); return {} }, operations)
  checkpoint.equal(badGroupUuid.status, 'rejected')
  if (badGroupUuid.status === 'rejected') checkpoint.equal(badGroupUuid.error.code, 'invalid-input')
  checkpoint.equal(forwarded.length, countBeforeInvalid, 'invalid inputs must produce zero side effects')

  const shared = await harness.run<{ status: string; value: { sharing: boolean } }>([
    'data-access', 'sharing', 'set', '--group', groupA, '--enabled=true', '--operation-id', 'share-op-1', '--json',
  ])
  checkpoint.equal(shared.exitCode, 0)
  checkpoint.deepEqual(shared.parsed, { status: 'ok', value: { sharing: true } })
  const countAfterShare = forwarded.length

  const sharedReplay = await harness.run<{ status: string; value: { sharing: boolean } }>([
    'data-access', 'sharing', 'set', '--group', groupA, '--enabled=true', '--operation-id', 'share-op-1', '--json',
  ])
  checkpoint.equal(sharedReplay.exitCode, 0)
  checkpoint.deepEqual(sharedReplay.parsed, { status: 'ok', value: { sharing: true } })
  checkpoint.equal(forwarded.length, countAfterShare)

  const sharedConflict = await harness.run<{ status: string; error: { code: string } }>([
    'data-access', 'sharing', 'set', '--group', groupA, '--enabled=false', '--operation-id', 'share-op-1', '--json',
  ])
  checkpoint.equal(sharedConflict.exitCode, 1)
  checkpoint.equal(sharedConflict.parsed?.error.code, 'revision-conflict')

  const crossActionConflict = await harness.run<{ status: string; error: { code: string } }>([
    'data-access', 'sync', '--operation-id', 'share-op-1', '--json',
  ])
  checkpoint.equal(crossActionConflict.exitCode, 1)
  checkpoint.equal(crossActionConflict.parsed?.error.code, 'revision-conflict')
  checkpoint.equal(forwarded.length, countAfterShare)

  nextError = Object.assign(new Error('group owner or admin role required'), { status: 403 })
  const denied = await harness.run<{ status: string; error: { code: string } }>([
    'data-access', 'sharing', 'set', '--group', groupA, '--enabled=false', '--operation-id', 'share-denied', '--json',
  ])
  checkpoint.equal(denied.exitCode, 1)
  checkpoint.equal(denied.parsed?.error.code, 'permission-denied')

  failSyncOnce = true
  const failedSync = await harness.run<{ status: string; value: { ok: boolean; lastError: string } }>([
    'data-access', 'sync', '--operation-id', 'sync-op-1', '--json',
  ])
  checkpoint.equal(failedSync.exitCode, 0)
  checkpoint.equal(failedSync.parsed?.value.ok, false)
  checkpoint.equal(failedSync.parsed?.value.lastError, 'upstream scan failed')

  const retriedSync = await harness.run<{ status: string; value: { action: string; ok: boolean } }>([
    'data-access', 'sync', '--operation-id', 'sync-op-1', '--json',
  ])
  checkpoint.equal(retriedSync.exitCode, 0)
  checkpoint.deepEqual(retriedSync.parsed, { status: 'ok', value: { action: 'sync.run', ok: true } })
  const countAfterSync = forwarded.length

  const replayedSync = await harness.run<{ status: string; value: { action: string; ok: boolean } }>([
    'data-access', 'sync', '--operation-id', 'sync-op-1', '--json',
  ])
  checkpoint.equal(replayedSync.exitCode, 0)
  checkpoint.equal(forwarded.length, countAfterSync, 'completed sync replay must return cached receipt')
})

caseTest('detached data-access client call forwards data-cli requests without relying on this binding', { category: 'unit', reason: '回归：client-core 以解绑函数引用调用 plugin.call 时 this 为 undefined，此前 data-cli.* 分支用 this.call 转发会抛出 Cannot read properties of undefined 并导致 CLI 以退出码 3 失败。解构后的 call 必须正常完成 data-cli.products.list 转发并返回 ok 封包。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-detached-cli-'))
  try {
    const provided = await loadPackedDataAccessClient(root)
    checkpoint.ok(provided, 'client bundle must provide the data-access service')
    const { call } = provided
    const product = {
      id: 'agent-session', version: 1, display_name: 'Agent 会话数据', description: '开发会话清单',
      filters: ['started_at'], schema_ref: 'docs/specs/data-opening.md',
      data_form: 'session-tree', data_origin: 'data-platform',
      stats: { records: 3, objects: 2 },
    }
    const forwarded: Array<{ id: string; input: unknown }> = []
    const response = await call({ action: 'data-cli.products.list', values: {} }, async (id, input) => {
      forwarded.push({ id, input })
      return { products: [product] }
    })
    checkpoint.deepEqual(forwarded, [{ id: 'account-access', input: { action: 'invoke', componentId: 'data-access-server', input: { action: 'products.list' } } }])
    checkpoint.deepEqual(response, { status: 'ok', value: { products: [product] } })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('codex rollout JSONL parser, classifier and preview extractor handle valid rollouts and reject malformed payloads explicitly', {
  category: 'unit',
  reason: 'Verifies strict line-by-line Codex rollout JSONL parsing, message classification (user/reasoning/tool_call/tool_result/assistant while skipping developer prompts), prefix preview extraction, and explicit errors on malformed JSON/JSONL without silent fallbacks.',
}, () => {
  const rollout = [
    { timestamp: '2026-12-01T08:00:00.000Z', type: 'session_meta', payload: { id: '11111111-1111-4111-8111-111111111111', cwd: '/repo' } },
    { timestamp: '2026-12-01T08:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1', model: 'gpt-5-codex' } },
    { timestamp: '2026-12-01T08:00:01.100Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'System instructions should never leak into preview or counts' }] } },
    { timestamp: '2026-12-01T08:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix Codex JSONL parsing in data-access' }] } },
    { timestamp: '2026-12-01T08:00:03.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspect objects.get and enrichment-worker' }] } },
    { timestamp: '2026-12-01T08:00:04.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'fc-1', name: 'shell_command', arguments: '{"command":"ls"}' } },
    { timestamp: '2026-12-01T08:00:04.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc-1', output: 'src/index.ts' } },
    { timestamp: '2026-12-01T08:00:05.000Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'ct-1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' } },
    { timestamp: '2026-12-01T08:00:05.500Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'ct-1', output: 'Success. Updated 1 file.' } },
    { timestamp: '2026-12-01T08:00:06.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done! Codex JSONL is now supported.' }] } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n'

  const parsed = parseSessionObjectBytes(Buffer.from(rollout, 'utf8'), CODEX_ROLLOUT_SOURCE_FORMAT)
  checkpoint.deepEqual(classifySessionContent(parsed), {
    total: 7, input: 1, thinking: 1, output: 1, tool_call: 2, tool_result: 2, other: 0, turns: 1,
  })
  const entries = extractCodexRolloutEntries(parsed as ReturnType<typeof parseCodexRolloutJsonl>)
  checkpoint.equal(entries?.length, 7)
  checkpoint.equal(entries?.[0]?.kind, 'input')
  checkpoint.equal(entries?.[0]?.text, 'Fix Codex JSONL parsing in data-access')
  checkpoint.equal(entries?.[2]?.callId, 'fc-1')
  checkpoint.equal(entries?.[3]?.callId, 'fc-1')
  checkpoint.equal(entries?.[4]?.title, 'apply_patch')

  checkpoint.equal(extractCodexFirstUserInputFromPrefix(rollout, true), 'Fix Codex JSONL parsing in data-access')
  checkpoint.equal(extractCodexFirstUserInputFromPrefix(`${rollout}{"truncated_tail":`, false), 'Fix Codex JSONL parsing in data-access')

  checkpoint.throws(() => parseCodexRolloutJsonl(''), /empty/)
  checkpoint.throws(() => parseCodexRolloutJsonl('{"type":"session_meta"}\n{broken-json'), /line 2 is not valid JSON/)
  checkpoint.throws(() => parseCodexRolloutJsonl('{"type":"session_meta"}\n[1,2,3]'), /line 2 is not a JSON object/)
  checkpoint.equal(classifySessionContent(parseCodexRolloutJsonl('{"foo":1}\n{"bar":2}')), undefined)

  checkpoint.throws(() => parseSessionObjectBytes(Buffer.from(rollout, 'utf8')))
  checkpoint.throws(() => parseSessionObjectBytes(Buffer.from('{invalid', 'utf8')))
})

caseTest('codex rollout extractor filters injected user context from entries, stats and first user input', {
  category: 'unit',
  reason: 'Verifies that Codex injected user-context blocks (<environment_context>, <permissions instructions>, <collaboration_mode>, <user_instructions>, <INSTRUCTIONS>, <turn_aborted>, # AGENTS.md instructions) are filtered from user messages so they never become turn 1 or session preview.',
}, () => {
  checkpoint.equal(isCodexInjectedUserContext('<environment_context><cwd>/repo</cwd></environment_context>'), true)
  checkpoint.equal(isCodexInjectedUserContext('  <permissions instructions>sandbox</permissions instructions>'), true)
  checkpoint.equal(isCodexInjectedUserContext('<collaboration_mode>default</collaboration_mode>'), true)
  checkpoint.equal(isCodexInjectedUserContext('<user_instructions>rules</user_instructions>'), true)
  checkpoint.equal(isCodexInjectedUserContext('<INSTRUCTIONS>keep clean</INSTRUCTIONS>'), true)
  checkpoint.equal(isCodexInjectedUserContext('<turn_aborted>cancelled</turn_aborted>'), true)
  checkpoint.equal(isCodexInjectedUserContext('# AGENTS.md instructions for /repo\nBe concise'), true)
  checkpoint.equal(isCodexInjectedUserContext('Please inspect the login timeout issue'), false)

  const rollout = [
    { timestamp: '2026-12-01T08:00:00.000Z', type: 'session_meta', payload: { id: '44444444-4444-4444-8444-444444444444' } },
    { timestamp: '2026-12-01T08:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/tmp/repo</cwd>\n</environment_context>' }] } },
    { timestamp: '2026-12-01T08:00:01.200Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/repo\nFollow project rules' }] } },
    { timestamp: '2026-12-01T08:00:01.400Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<permissions instructions>read-only</permissions instructions>' }, { type: 'input_text', text: '<collaboration_mode>default</collaboration_mode>' }] } },
    { timestamp: '2026-12-01T08:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_instructions>hidden</user_instructions>' }, { type: 'input_text', text: 'Real first user prompt for Codex session' }] } },
    { timestamp: '2026-12-01T08:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<environment_context>assistant text is preserved</environment_context>' }] } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n'

  const parsed = parseCodexRolloutJsonl(rollout)
  const entries = extractCodexRolloutEntries(parsed)
  checkpoint.equal(entries?.length, 2)
  checkpoint.equal(entries?.[0]?.kind, 'input')
  checkpoint.equal(entries?.[0]?.text, 'Real first user prompt for Codex session')
  checkpoint.equal(entries?.[1]?.kind, 'output')
  checkpoint.equal(entries?.[1]?.text, '<environment_context>assistant text is preserved</environment_context>')
  checkpoint.deepEqual(classifySessionContent(parsed), {
    total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1,
  })
  checkpoint.equal(extractCodexFirstUserInput(parsed), 'Real first user prompt for Codex session')
  checkpoint.equal(extractCodexFirstUserInputFromPrefix(rollout, true), 'Real first user prompt for Codex session')
})

caseTest('PREVIEW_CHARS is 120 and upstream title propagates from sessions.scan through record.upsert into items.query preview', {
  category: 'unit',
  reason: 'Verifies PREVIEW_CHARS=120, contract validation for title/preview lengths, and end-to-end propagation of sessions.scan title into data_access_records.preview_text without fetching raw objects.',
}, async () => {
  checkpoint.equal(PREVIEW_CHARS, 120)
  const preview120 = 'p'.repeat(120)
  const validItem = {
    session_id: 'sess_preview_120', snapshot_id: 'snap_1', checkpoint_reason: 'upstream_ingest',
    started_at: '2026-12-01T08:00:00.000Z', user_id: '11111111-1111-4111-8111-111111111111',
    team_id: 'team-1', team_path: ['team-1'], repository_identities: [],
    index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
    object: { ref: 'obj_1234567890abcdef', sha256: 'a'.repeat(64), bytes: 100, format_version: 1 },
    preview: preview120,
  }
  const checkedResp = checkedItemsQueryResponse({
    items: [validItem], data_fresh_through: '2026-12-01T08:00:00.000Z', projection_lag_seconds: 0, stale: false,
  })
  checkpoint.equal(checkedResp.items[0]?.preview, preview120)
  checkpoint.throws(
    () => checkedItemsQueryResponse({
      items: [{ ...validItem, preview: 'p'.repeat(121) }],
      data_fresh_through: '2026-12-01T08:00:00.000Z', projection_lag_seconds: 0, stale: false,
    }),
    /invalid data-access result/,
  )

  const longTitle = `  ${'标题测试'.repeat(40)}  `
  const sha = 'b'.repeat(64)
  const parsedChange = checkedChange({
    external_session_id: 'ext-title-1', format_version: 1, user_id: '11111111-1111-4111-8111-111111111111',
    team_id: 'team-1', team_path: ['team-1'], created_at: '2026-12-01T08:00:00.000Z',
    snapshot_sha256: sha, content_hash: 'h1', observed_at: '2026-12-01T08:01:00.000Z',
    repository_identities: [], snapshot_bytes: 256, snapshot_channel: 'session', title: longTitle,
  })
  checkpoint.equal(parsedChange.title, longTitle)
  checkpoint.throws(
    () => checkedChange({
      external_session_id: 'ext-bad', format_version: 1, user_id: '11111111-1111-4111-8111-111111111111',
      team_id: 'team-1', created_at: '2026-12-01T08:00:00.000Z',
      snapshot_sha256: sha, content_hash: 'h1', observed_at: '2026-12-01T08:01:00.000Z',
      repository_identities: [], snapshot_bytes: 256, snapshot_channel: 'session', title: '',
    }),
    /title is not a usable string/,
  )
  checkpoint.throws(
    () => checkedDataAccessEvent({
      type: 'record.upsert', product: 'agent-session', record_key: 'sess_too_long', tenant_id: 't',
      started_at: '2026-12-01T08:00:00.000Z', user_id: 'u1', team_id: 'team-1', team_path: [],
      snapshot_id: sha, checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: '', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: 'obj_bbbbbbbbbbbbbbbb', sha256: sha, bytes: 10, format_version: 1, external: { producer: 'data-platform', channel: 'session' } },
      title: 'x'.repeat(513),
    }),
    /invalid data-access event title/,
  )

  const ownerId = '11111111-1111-4111-8111-111111111111'
  let objectReadCalls = 0
  const dpServer = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: { action: string; cursor?: string } }
    if (body.input.action === 'sessions.scan') {
      const hasMore = body.input.cursor === '1970-01-01T00:00:00Z'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        changes: hasMore ? [{
          tenant: 'default', external_session_id: 'ext-title-prop', format_version: 1, user_id: ownerId,
          team_id: 'team-1', team_path: ['team-1'], model_id: 'gpt-5-codex', created_at: '2026-12-01T08:00:00.000Z',
          snapshot_sha256: sha, content_hash: 'h-title', observed_at: '2026-12-01T08:05:00.000Z',
          repository_identities: [], snapshot_bytes: 128, snapshot_channel: 'session',
          title: longTitle,
        }] : [],
        nextCursor: '2026-12-01T08:05:00.000Z',
      }))
      return
    }
    objectReadCalls += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ found: false }))
  })
  await withDataAccessServer('title-prop', dpServer, '/call', async ({ root, fixture, startServer, context }) => {
    const storage = await initStore(fixture.database)
    const syncWorker = await startSyncWorker(context as never, storage, {
      scanSince: async () => [{
        observedAt: '2026-12-01T08:05:00.000Z',
        row: {
          tenant: 'default', external_session_id: 'ext-title-prop', format_version: 1, user_id: ownerId,
          team_id: 'team-1', team_path: ['team-1'], model_id: 'gpt-5-codex', created_at: '2026-12-01T08:00:00.000Z',
          snapshot_sha256: sha, content_hash: 'h-title', observed_at: '2026-12-01T08:05:00.000Z',
          repository_identities: [], snapshot_bytes: 128, snapshot_channel: 'session',
          title: longTitle,
        },
      }],
      readObject: async () => undefined,
      readObjectWithMetadata: async () => undefined,
      dispose: async () => {},
    }, '1.0.0')
    await syncWorker.trigger()
    const applied = await storage.applyEvents(0, '2026-12-01T08:06:00.000Z')
    checkpoint.equal(applied.applied, 1)
    const row = await storage.byKey('agent-session', 'sess_dp_ext-title-prop')
    checkpoint.equal(row?.preview_text, '标题测试'.repeat(40))

    const service = await startServer()
    checkpoint.ok(service)
    const callPlugin = async (id: string) => id === 'team-groups-server' ? [] : []
    await waitFor(() => objectReadCalls, count => count >= 1, 'initial enrichment tick read')
    const readsBeforeQuery = objectReadCalls
    const queried = await service.call(
      { action: 'items.query', product: 'agent-session' },
      { subject: ownerId, tenantId: 'default' },
      callPlugin,
    ) as ItemsQueryResponse
    checkpoint.equal(queried.items.length, 1)
    checkpoint.equal(queried.items[0]?.preview, '标题测试'.repeat(30))
    checkpoint.equal(queried.items[0]?.preview.length, 120)
    checkpoint.equal(objectReadCalls, readsBeforeQuery, 'items.query must serve persisted preview_text without reading objects')
  })
})

caseTest('mine: true restricts products.list, items.query and stats.query strictly to principal subject and isolates pagination cursors', {
  category: 'unit',
  reason: 'Verifies Problem 2 personal scope: mine:true excludes group-shared users on products.list/items.query/stats.query, rejects mine:true combined with group_ids with 400, and prevents cursor reuse between mine:true and shared queries.',
}, async () => {
  const groupId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  checkpoint.deepEqual(checkedDataAccessRequest({ action: 'products.list', mine: true }), { action: 'products.list', mine: true })
  checkpoint.deepEqual(checkedDataAccessRequest({ action: 'items.query', product: 'agent-session', mine: true }), { action: 'items.query', product: 'agent-session', mine: true })
  checkpoint.deepEqual(checkedDataAccessRequest({ action: 'stats.query', product: 'agent-session', mine: true }), { action: 'stats.query', product: 'agent-session', mine: true })
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'products.list', mine: 'yes' }), /invalid data-access mine flag/)
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'items.query', product: 'agent-session', mine: true, group_ids: [groupId] }), /mine cannot be combined with group_ids/)
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'stats.query', product: 'agent-session', mine: true, group_ids: [groupId] }), /mine cannot be combined with group_ids/)

  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const dpServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ changes: [], nextCursor: '1970-01-01T00:00:00Z' }))
  })
  await withDataAccessServer('mine-scope', dpServer, '/call', async ({ root, fixture, startServer }) => {
    const storage = await initStore(fixture.database)
    const mkEvent = (key: string, userId: string, startedAt: string, hexChar: string, title: string): DataAccessEvent => ({
      type: 'record.upsert', product: 'agent-session', record_key: key, tenant_id: 'default',
      started_at: startedAt, user_id: userId, team_id: 'team-1', team_path: ['team-1'],
      snapshot_id: hexChar.repeat(64), checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: `obj_${hexChar.repeat(16)}`, sha256: hexChar.repeat(64), bytes: 64, format_version: 1, external: { producer: 'data-platform', channel: 'session' } },
      title,
    })
    await storage.append(mkEvent('sess_a1', userA, '2026-12-01T08:00:00.000Z', '1', 'User A first'))
    await storage.append(mkEvent('sess_a2', userA, '2026-12-01T09:00:00.000Z', '2', 'User A second'))
    await storage.append(mkEvent('sess_b1', userB, '2026-12-01T10:00:00.000Z', '3', 'User B shared'))
    await storage.applyEvents(0, '2026-12-01T11:00:00.000Z')

    const service = await startServer()
    checkpoint.ok(service)
    const callPlugin = async (id: string) => {
      if (id === 'team-groups-server') {
        return [{ id: groupId, name: 'Shared Team', ownerUserId: userA, userIds: [userA, userB], capabilities: ['data-access-server:sharing'] }]
      }
      if (id === 'account-access-server') {
        return [{ id: userA, username: 'alice' }, { id: userB, username: 'bob' }]
      }
      return []
    }
    const principal = { subject: userA, tenantId: 'default' }

    const sharedProducts = await service.call({ action: 'products.list' }, principal, callPlugin) as { products: Array<{ stats: { records: number } }> }
    checkpoint.equal(sharedProducts.products[0]?.stats.records, 3)
    const mineProducts = await service.call({ action: 'products.list', mine: true }, principal, callPlugin) as { products: Array<{ stats: { records: number } }> }
    checkpoint.equal(mineProducts.products[0]?.stats.records, 2)

    const sharedItems = await service.call({ action: 'items.query', product: 'agent-session', limit: 10 }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.deepEqual(sharedItems.items.map(item => item.session_id), ['sess_b1', 'sess_a2', 'sess_a1'])
    const mineItems = await service.call({ action: 'items.query', product: 'agent-session', limit: 1, mine: true }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.deepEqual(mineItems.items.map(item => item.session_id), ['sess_a2'])
    checkpoint.ok(mineItems.next_page_cursor, 'mine:true page 1 must issue a cursor')

    const minePage2 = await service.call({ action: 'items.query', product: 'agent-session', limit: 1, mine: true, page_cursor: mineItems.next_page_cursor }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.deepEqual(minePage2.items.map(item => item.session_id), ['sess_a1'])

    await checkpoint.rejects(
      () => service!.call({ action: 'items.query', product: 'agent-session', limit: 1, page_cursor: mineItems.next_page_cursor }, principal, callPlugin),
      /filter_mismatch/,
    )

    const sharedPage1 = await service.call({ action: 'items.query', product: 'agent-session', limit: 1 }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.ok(sharedPage1.next_page_cursor)
    await checkpoint.rejects(
      () => service!.call({ action: 'items.query', product: 'agent-session', limit: 1, mine: true, page_cursor: sharedPage1.next_page_cursor }, principal, callPlugin),
      /filter_mismatch/,
    )

    const sharedStats = await service.call({ action: 'stats.query', product: 'agent-session' }, principal, callPlugin) as StatsQueryResponse
    checkpoint.equal(sharedStats.records, 3)
    checkpoint.equal(sharedStats.users, 2)
    const mineStats = await service.call({ action: 'stats.query', product: 'agent-session', mine: true }, principal, callPlugin) as StatsQueryResponse
    checkpoint.equal(mineStats.records, 2)
    checkpoint.equal(mineStats.users, 1)
  })
})

caseTest('data-access-server ignores injected Codex titles and extracts real first user input', {
  category: 'unit',
  reason: 'Checks enrichment and query preview extraction against the real rollout format including injected context.',
}, async () => {
  const userA = '11111111-1111-4111-8111-111111111111'
  const rolloutLines = [
    { timestamp: '2026-12-09T10:00:00.000Z', type: 'session_meta', payload: { id: '01a25b12-df03-7793-9913-0000008baf48', cwd: '/repo' } },
    { timestamp: '2026-12-09T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions <INSTRUCTIONS> ## CI 跟进' }] } },
    { timestamp: '2026-12-09T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我查一下个人会话页面的列表问题' }] } },
    { timestamp: '2026-12-09T10:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好的，我先排查一下。' }] } },
    { timestamp: '2026-12-09T10:00:04.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 40000, output_tokens: 8200, total_tokens: 48200 } } } },
  ].map(entry => JSON.stringify(entry)).join('\n')
  checkpoint.equal(extractCodexTotalTokens(parseCodexRolloutJsonl(rolloutLines)), 48200)
  checkpoint.equal(extractTotalTokens({ state: { total_session_tokens: 12345 } }), 12345)
  const { dpServer, rolloutBytes, rolloutSha } = rolloutServer(rolloutLines)
  await withDataAccessServer('codex-preview', dpServer, '', async ({ root, fixture, startServer }) => {
    const storage = await initStore(fixture.database)
    await storage.append({
      type: 'record.upsert', product: 'agent-session', record_key: 'sess_dp_codex_stale', tenant_id: 'default',
      started_at: '2026-12-09T10:00:00.000Z', user_id: userA, team_id: 'team-1', team_path: ['team-1'],
      snapshot_id: rolloutSha, checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: `obj_${rolloutSha.slice(0, 16)}`, sha256: rolloutSha, bytes: rolloutBytes.length, format_version: 1, external: { producer: 'data-platform', channel: 'session' } },
      source_format: CODEX_ROLLOUT_SOURCE_FORMAT,
      title: '# AGENTS.md instructions <INSTRUCTIONS> ## CI 跟进',
    })
    await storage.applyEvents(0, '2026-12-09T10:05:00.000Z')
    const afterApply = await storage.byKey('agent-session', 'sess_dp_codex_stale')
    checkpoint.equal(afterApply?.preview_text, undefined, 'applyEvents must drop injected Codex context titles')

    const recordsTable = `${fixture.database.schema}__data_access_records`
    const service = await startServer()
    checkpoint.ok(service)
    const callPlugin = async (id: string) => {
      if (id === 'team-groups-server') return []
      if (id === 'account-access-server') return [{ id: userA, username: 'alice' }]
      return []
    }
    const principal = { subject: userA, tenantId: 'default' }
    const queried = await service.call({ action: 'items.query', product: 'agent-session', limit: 10, mine: true }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.equal(queried.items.length, 1)
    checkpoint.equal(queried.items[0]?.preview, '帮我查一下个人会话页面的列表问题')
    const enrichedRow = await waitFor(
      () => storage.byKey('agent-session', 'sess_dp_codex_stale'),
      row => row?.total_tokens === 48200,
      'startup enrichment backfills total_tokens',
    )
    checkpoint.equal(enrichedRow?.total_tokens, 48200)

    await fixture.database.query(`UPDATE ${recordsTable} SET preview_text = '# AGENTS.md instructions for /repo' WHERE record_key = 'sess_dp_codex_stale'`)
    const reQueried = await service.call({ action: 'items.query', product: 'agent-session', limit: 10, mine: true }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.equal(reQueried.items[0]?.preview, '帮我查一下个人会话页面的列表问题')
    const afterReQuery = await storage.byKey('agent-session', 'sess_dp_codex_stale')
    checkpoint.equal(afterReQuery?.preview_text, '帮我查一下个人会话页面的列表问题')
  })
})

caseTest('total_tokens backfill replaces zero and null without regressing positive values, and bare UUID session_id matches sess_dp_ records', {
  category: 'unit',
  reason: 'Verifies sync-worker ignores total_tokens=0, applyEvents and recordMessageStats replace 0/NULL while keeping positive values, enrichment fills missing usage, and filters.session_id matches sess_dp_<uuid> when given bare <uuid>.',
}, async () => {
  const userA = '11111111-1111-4111-8111-111111111111'
  const uuidZero = 'aaaaaaaa-1111-4222-8333-444444444444'
  const uuidNull = 'bbbbbbbb-1111-4222-8333-444444444444'
  const rolloutLines = [
    { timestamp: '2026-12-10T10:00:00.000Z', type: 'session_meta', payload: { id: uuidZero, cwd: '/repo' } },
    { timestamp: '2026-12-10T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check token backfill and bare UUID lookup' }] } },
    { timestamp: '2026-12-10T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
    { timestamp: '2026-12-10T10:00:03.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 30000, output_tokens: 6500, total_tokens: 36500 } } } },
  ].map(entry => JSON.stringify(entry)).join('\n')
  const { dpServer, rolloutBytes, rolloutSha } = rolloutServer(rolloutLines)
  await withDataAccessServer('p1-regression', dpServer, '', async ({ root, fixture, startServer }) => {
    const storage = await initStore(fixture.database)
    const workerEffects: Stop[] = []
    const workerCtx = workerContext(workerEffects)
    const worker = await startSyncWorker(workerCtx as never, storage, {
      async scanSince() {
        return [{
          observedAt: '2026-12-10T10:00:05.000Z',
          row: {
            tenant: 'default',
            external_session_id: uuidNull,
            format_version: 2,
            user_id: userA,
            team_id: 'team-1',
            team_path: ['team-1'],
            model_id: 'gpt-5',
            created_at: '2026-12-10T10:00:00.000Z',
            updated_at: '2026-12-10T10:00:05.000Z',
            total_tokens: 0,
            snapshot_sha256: rolloutSha,
            snapshot_bytes: rolloutBytes.length,
            snapshot_channel: 'session',
            content_hash: rolloutSha,
            observed_at: '2026-12-10T10:00:05.000Z',
            repository_identities: [],
            source_format: CODEX_ROLLOUT_SOURCE_FORMAT,
            title: 'Zero token upstream row',
          },
        }]
      },
      async readObject() { return undefined },
      async readObjectWithMetadata() { return undefined },
      async dispose() {},
    }, '1.0.0')
    try {
      await worker.trigger()
      checkpoint.equal(worker.lastError(), undefined)
    } finally {
      for (const stop of workerEffects) await stop()
    }
    await storage.applyEvents(0, '2026-12-10T10:01:00.000Z')
    const syncedNullRow = await storage.byKey('agent-session', `sess_dp_${uuidNull}`)
    checkpoint.equal(syncedNullRow?.total_tokens, undefined, 'sync-worker must omit zero total_tokens from upsert events')

    await storage.recordMessageStats('agent-session', `sess_dp_${uuidNull}`, {
      total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1,
    }, rolloutSha, CODEX_ROLLOUT_SOURCE_FORMAT, 'Zero token upstream row', 0)
    checkpoint.equal((await storage.byKey('agent-session', `sess_dp_${uuidNull}`))?.total_tokens, undefined, 'recordMessageStats must not persist zero total_tokens')

    await storage.recordMessageStats('agent-session', `sess_dp_${uuidNull}`, {
      total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1,
    }, rolloutSha, CODEX_ROLLOUT_SOURCE_FORMAT, 'Zero token upstream row', 19500)
    checkpoint.equal((await storage.byKey('agent-session', `sess_dp_${uuidNull}`))?.total_tokens, 19500, 'recordMessageStats must backfill positive total_tokens when NULL')

    await storage.append({
      type: 'record.upsert', product: 'agent-session', record_key: `sess_dp_${uuidNull}`, tenant_id: 'default',
      started_at: '2026-12-10T10:00:00.000Z', user_id: userA, team_id: 'team-1', team_path: ['team-1'],
      snapshot_id: rolloutSha, checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: `obj_${rolloutSha.slice(0, 16)}`, sha256: rolloutSha, bytes: rolloutBytes.length, format_version: 2, external: { producer: 'data-platform', channel: 'session' } },
      source_format: CODEX_ROLLOUT_SOURCE_FORMAT,
      total_tokens: 0,
      title: 'Zero token upstream row',
    })
    await storage.applyEvents(0, '2026-12-10T10:02:00.000Z')
    checkpoint.equal((await storage.byKey('agent-session', `sess_dp_${uuidNull}`))?.total_tokens, 19500, 'applyEvents upsert with total_tokens=0 must not clobber positive total_tokens')

    await storage.append({
      type: 'record.upsert', product: 'agent-session', record_key: `sess_dp_${uuidZero}`, tenant_id: 'default',
      started_at: '2026-12-10T10:00:00.000Z', user_id: userA, team_id: 'team-1', team_path: ['team-1'],
      snapshot_id: rolloutSha, checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: `obj_${rolloutSha.slice(0, 16)}`, sha256: rolloutSha, bytes: rolloutBytes.length, format_version: 2, external: { producer: 'data-platform', channel: 'session' } },
      source_format: CODEX_ROLLOUT_SOURCE_FORMAT,
      total_tokens: 0,
      title: 'Check token backfill and bare UUID lookup',
    })
    await storage.applyEvents(0, '2026-12-10T10:03:00.000Z')
    checkpoint.equal((await storage.byKey('agent-session', `sess_dp_${uuidZero}`))?.total_tokens, 0)

    const service = await startServer()
    checkpoint.ok(service)
    const callPlugin = async (id: string) => {
      if (id === 'team-groups-server') return []
      if (id === 'account-access-server') return [{ id: userA, username: 'alice' }]
      return []
    }
    const principal = { subject: userA, tenantId: 'default' }
    const enrichedZero = await waitFor(
      () => storage.byKey('agent-session', `sess_dp_${uuidZero}`),
      row => row?.total_tokens === 36500,
      'normal enrichment must fill usage for pending rows with total_tokens=0',
    )
    checkpoint.equal(enrichedZero?.total_tokens, 36500)
    checkpoint.equal((await storage.byKey('agent-session', `sess_dp_${uuidNull}`))?.total_tokens, 19500)

    const byBareUuid = await service.call({
      action: 'items.query', product: 'agent-session', mine: true, filters: { session_id: [uuidZero] },
    }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.deepEqual(byBareUuid.items.map(item => item.session_id), [`sess_dp_${uuidZero}`])

    const byPrefixedUuid = await service.call({
      action: 'items.query', product: 'agent-session', mine: true, filters: { session_id: [`sess_dp_${uuidZero}`] },
    }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.deepEqual(byPrefixedUuid.items.map(item => item.session_id), [`sess_dp_${uuidZero}`])

    const byBareStats = await service.call({
      action: 'stats.query', product: 'agent-session', mine: true, filters: { session_id: [uuidZero] },
    }, principal, callPlugin) as StatsQueryResponse
    checkpoint.equal(byBareStats.records, 1)

    const byMissingUuid = await service.call({
      action: 'items.query', product: 'agent-session', mine: true, filters: { session_id: ['cccccccc-1111-4222-8333-444444444444'] },
    }, principal, callPlugin) as ItemsQueryResponse
    checkpoint.deepEqual(byMissingUuid.items, [])
  })
})

caseTest('extractCodexTokenUsage and extractTokenUsage parse Codex rollouts, iCode JSON usage, and missing usage accurately', {
  category: 'unit',
  reason: 'Verifies token breakdown extraction for Codex rollouts (token_count + thread_token_usage), iCode JSON (state.total_session_tokens, meta.*, and per-message usage summing), and undefined when unmeasured.',
}, () => {
  const codexMultiTurn = parseCodexRolloutJsonl([
    { timestamp: '2026-12-12T08:00:00.000Z', type: 'session_meta', payload: { id: 'codex-usage-1' } },
    { timestamp: '2026-12-12T08:01:00.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, output_tokens: 200, cached_input_tokens: 400, total_tokens: 1200 } } } },
    { timestamp: '2026-12-12T08:02:00.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 3000, output_tokens: 800, cached_input_tokens: 1500, total_tokens: 3800 } } } },
    { timestamp: '2026-12-12T08:03:00.000Z', type: 'token_usage_record', payload: { thread_token_usage: { total_tokens: 4000 } } },
  ].map(entry => JSON.stringify(entry)).join('\n'))
  checkpoint.deepEqual(extractCodexTokenUsage(codexMultiTurn), {
    totalTokens: 4000,
    inputTokens: 3000,
    outputTokens: 800,
    cacheReadTokens: 1500,
  })
  checkpoint.equal(extractCodexTotalTokens(codexMultiTurn), 4000)
  checkpoint.deepEqual(extractTokenUsage(codexMultiTurn), {
    totalTokens: 4000,
    inputTokens: 3000,
    outputTokens: 800,
    cacheReadTokens: 1500,
  })

  const codexDerivedTotal = parseCodexRolloutJsonl([
    { timestamp: '2026-12-12T08:00:00.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 900, output_tokens: 150, cached_input_tokens: 0 } } } },
  ].map(entry => JSON.stringify(entry)).join('\n'))
  checkpoint.deepEqual(extractCodexTokenUsage(codexDerivedTotal), {
    totalTokens: 1050,
    inputTokens: 900,
    outputTokens: 150,
    cacheReadTokens: 0,
  })

  const codexNoUsage = parseCodexRolloutJsonl(JSON.stringify({ timestamp: '2026-12-12T08:00:00.000Z', type: 'session_meta', payload: { id: 'codex-empty' } }))
  checkpoint.equal(extractCodexTokenUsage(codexNoUsage), undefined)
  checkpoint.equal(extractCodexTotalTokens(codexNoUsage), undefined)

  checkpoint.deepEqual(extractTokenUsage({ state: { total_session_tokens: 12345 } }), { totalTokens: 12345 })
  checkpoint.deepEqual(extractTokenUsage({
    meta: { total_tokens: 2200, input_tokens: 1800, output_tokens: 400, cache_read_tokens: 600 },
  }), { totalTokens: 2200, inputTokens: 1800, outputTokens: 400, cacheReadTokens: 600 })
  checkpoint.deepEqual(extractTokenUsage({
    state: {
      messages: [
        { role: 'assistant', usage: { prompt_tokens: 500, completion_tokens: 120, prompt_cache_hit_tokens: 200 } },
        { role: 'assistant', usage: { input_tokens: 700, output_tokens: 180, cache_read_input_tokens: 300 } },
        { role: 'user', contents: [{ type: 'text', text: 'hello' }] },
      ],
    },
  }), { totalTokens: 1500, inputTokens: 1200, outputTokens: 300, cacheReadTokens: 500 })
  checkpoint.deepEqual(extractTokenUsage({
    state: {
      messages: [
        { role: 'assistant', usage: { prompt_tokens: 400, completion_tokens: 100, cached_input_tokens: 0 } },
      ],
    },
  }), { totalTokens: 500, inputTokens: 400, outputTokens: 100, cacheReadTokens: 0 })
  checkpoint.equal(extractTokenUsage({ state: { messages: [{ role: 'user', contents: [{ type: 'text', text: 'no usage' }] }] } }), undefined)
  checkpoint.equal(extractTotalTokens({ state: { messages: [] } }), undefined)
})

caseTest('insights.summary aggregates multi-user by manager role, dynamic agent tools, timezone daily buckets, topics, and personal mine view', {
  category: 'unit',
  reason: 'Verifies insights.summary owner/admin role authorization independent of sharing flag, member 403 rejection, personal mine view, dynamic synthetic adapter grouping, timezone bucketing, topic limits, and packed client dispatch.',
}, async () => {
  const userA = '11111111-1111-4111-8111-111111111111'
  const userB = '22222222-2222-4222-8222-222222222222'
  const userAdmin = '33333333-3333-4333-8333-333333333333'
  const sharedGroupId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const unsharedGroupId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  checkpoint.throws(() => checkedDataAccessRequest({ action: 'insights.summary', product: 'agent-session', tz: 'Bad Zone!' }), /invalid data-access timezone/)
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'insights.summary', product: 'agent-session', tz: 'Mars/Olympus' }), /invalid data-access timezone/)
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'insights.summary', product: 'agent-session', top_topics_limit: 0 }), /invalid data-access top_topics_limit/)
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'insights.summary', product: 'agent-session', top_topics_limit: 51 }), /invalid data-access top_topics_limit/)
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'insights.summary', product: 'agent-session', top_topics_limit: 1.5 }), /invalid data-access top_topics_limit/)
  checkpoint.throws(() => checkedDataAccessRequest({ action: 'insights.summary', product: 'agent-session', mine: true, group_ids: [sharedGroupId] }), /mine cannot be combined with group_ids/)

  const dpServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ changes: [], nextCursor: '1970-01-01T00:00:00Z' }))
  })
  await withDataAccessServer('insights-summary', dpServer, '/call', async ({ root, fixture, startServer }) => {
    const storage = await initStore(fixture.database)
    const emptyStats = { total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1 }
    const longTitle = 'Investigate cross-timezone aggregation pipeline performance and verify eighty char clipping beyond limit'
    const mkRecord = (
      key: string,
      userId: string,
      startedAt: string,
      hex: string,
      opts: {
        agentTool?: string
        model?: string
        pullRequests?: string[]
        title?: string
        totalTokens?: number
      },
    ): DataAccessEvent => ({
      type: 'record.upsert',
      product: 'agent-session',
      record_key: key,
      tenant_id: 'default',
      started_at: startedAt,
      user_id: userId,
      team_id: 'team-1',
      team_path: ['team-1'],
      snapshot_id: hex.repeat(64),
      checkpoint_reason: 'upstream_ingest',
      repository_identities: ['github.com/org/repo-a'],
      index: {
        agent_profile: '',
        model: opts.model ?? '',
        tools: [],
        skills: [],
        mcps: [],
        sub_agents: [],
        commits: [],
        pull_requests: opts.pullRequests ?? [],
        diffs: [],
      },
      object: {
        ref: `obj_${hex.repeat(16)}`,
        sha256: hex.repeat(64),
        bytes: 128,
        format_version: 2,
        external: { producer: 'data-platform', channel: 'session' },
      },
      ...(opts.agentTool !== undefined ? { agent_tool: opts.agentTool } : {}),
      ...(opts.totalTokens !== undefined ? { total_tokens: opts.totalTokens } : {}),
      ...(opts.title !== undefined ? { title: opts.title } : {}),
    })

    await storage.append(mkRecord('sess_ins_1', userA, '2026-12-01T17:30:00.000Z', '1', {
      agentTool: 'synthetic-agent-x',
      model: 'gpt-5-codex',
      pullRequests: ['org/repo-a#128'],
      title: 'Ignored because PR ref wins',
      totalTokens: 5000,
    }))
    await storage.append(mkRecord('sess_ins_2', userB, '2026-12-01T18:00:00.000Z', '2', {
      agentTool: 'synthetic-agent-x',
      model: 'gpt-5-codex',
      pullRequests: ['org/repo-a#128'],
      title: 'Second session on PR 128',
      totalTokens: 3000,
    }))
    await storage.append(mkRecord('sess_ins_3', userA, '2026-12-01T10:00:00.000Z', '3', {
      agentTool: 'icode-cli',
      model: 'deepseek-reasoner',
      title: `  ${longTitle}  `,
      totalTokens: 2000,
    }))
    await storage.append(mkRecord('sess_ins_4', userB, '2026-12-02T04:00:00.000Z', '4', {
      model: '',
      title: longTitle,
    }))
    await storage.append(mkRecord('sess_ins_5', userA, '2026-12-02T05:00:00.000Z', '5', {
      agentTool: 'icode-cli',
      model: 'deepseek-reasoner',
    }))
    await storage.applyEvents(0, '2026-12-02T06:00:00.000Z')

    await storage.recordMessageStats('agent-session', 'sess_ins_1', emptyStats, '1'.repeat(64), undefined, undefined, {
      totalTokens: 5000, inputTokens: 4000, outputTokens: 1000, cacheReadTokens: 2500,
    })
    await storage.recordMessageStats('agent-session', 'sess_ins_2', emptyStats, '2'.repeat(64), undefined, undefined, {
      totalTokens: 3000, inputTokens: 2400, outputTokens: 600, cacheReadTokens: 0,
    })
    await storage.recordMessageStats('agent-session', 'sess_ins_3', emptyStats, '3'.repeat(64), undefined, undefined, {
      totalTokens: 2000, inputTokens: 1500, outputTokens: 500,
    })

    const service = await startServer()
    checkpoint.ok(service)
    const callPluginFor = (roleByGroup: Record<string, 'owner' | 'admin' | 'member'>) => async (id: string, raw?: unknown) => {
      if (id === 'team-groups-server') {
        const action = (raw as { action?: string } | undefined)?.action
        if (action === 'visible-groups') {
          return {
            revision: 1,
            groups: [
              { id: sharedGroupId, name: 'Shared Team', myRole: roleByGroup[sharedGroupId] ?? 'member', capabilities: ['data-access-server:sharing'] },
              { id: unsharedGroupId, name: 'Private Team', myRole: roleByGroup[unsharedGroupId] ?? 'member', capabilities: [] },
            ],
          }
        }
        return [
          { id: sharedGroupId, name: 'Shared Team', ownerUserId: userA, userIds: [userA, userB], capabilities: ['data-access-server:sharing'] },
          { id: unsharedGroupId, name: 'Private Team', ownerUserId: userA, userIds: [userA, userB], capabilities: [] },
        ]
      }
      if (id === 'account-access-server') {
        return [{ id: userA, username: 'alice' }, { id: userB, username: 'bob' }]
      }
      return []
    }
    const callPlugin = callPluginFor({ [sharedGroupId]: 'owner', [unsharedGroupId]: 'owner' })
    const principal = { subject: userA, tenantId: 'default' }

    const shanghai = await service.call({
      action: 'insights.summary',
      product: 'agent-session',
      group_ids: [sharedGroupId],
      tz: 'Asia/Shanghai',
    }, principal, callPlugin) as InsightsSummaryResponse
    checkedInsightsSummaryResponse(shanghai)
    checkpoint.equal(shanghai.sharing_enabled, true)
    checkpoint.deepEqual(shanghai.totals, {
      records: 5,
      objects: 5,
      active_users: 2,
      measured_token_records: 3,
      total_tokens: 10000,
      input_tokens: 7900,
      output_tokens: 2100,
      cache_read_tokens: 2500,
      cache_measured_records: 2,
    })
    checkpoint.deepEqual(shanghai.daily, [
      { date: '2026-12-01', sessions: 1, active_users: 1, total_tokens: 2000, measured_token_records: 1 },
      { date: '2026-12-02', sessions: 4, active_users: 2, total_tokens: 8000, measured_token_records: 2 },
    ])
    checkpoint.deepEqual(shanghai.by_agent_tool, [
      { value: 'synthetic-agent-x', records: 2, measured_token_records: 2, total_tokens: 8000, input_tokens: 6400, output_tokens: 1600, cache_read_tokens: 2500, cache_measured_records: 2 },
      { value: 'icode-cli', records: 2, measured_token_records: 1, total_tokens: 2000, input_tokens: 1500, output_tokens: 500, cache_read_tokens: 0, cache_measured_records: 0 },
      { value: 'unknown', records: 1, measured_token_records: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_measured_records: 0 },
    ])
    checkpoint.deepEqual(shanghai.by_model, [
      { value: 'gpt-5-codex', records: 2, total_tokens: 8000 },
      { value: 'deepseek-reasoner', records: 2, total_tokens: 2000 },
    ])
    checkpoint.deepEqual(shanghai.by_user, [
      {
        user_id: userA,
        user_name: 'alice',
        records: 3,
        measured_token_records: 2,
        total_tokens: 7000,
        input_tokens: 5500,
        output_tokens: 1500,
        cache_read_tokens: 2500,
        primary_tool: 'icode-cli',
        primary_model: 'deepseek-reasoner',
        last_active: '2026-12-02T05:00:00.000Z',
      },
      {
        user_id: userB,
        user_name: 'bob',
        records: 2,
        measured_token_records: 1,
        total_tokens: 3000,
        input_tokens: 2400,
        output_tokens: 600,
        cache_read_tokens: 0,
        primary_tool: 'synthetic-agent-x',
        primary_model: 'gpt-5-codex',
        last_active: '2026-12-02T04:00:00.000Z',
      },
    ])
    checkpoint.deepEqual(shanghai.top_topics, [
      {
        key: 'pr:org/repo-a#128',
        title: 'org/repo-a#128',
        kind: 'pr-ref',
        sessions: 2,
        measured_token_records: 2,
        total_tokens: 8000,
        users: 2,
        primary_tool: 'synthetic-agent-x',
        session_ids: ['sess_ins_2', 'sess_ins_1'],
      },
      {
        key: `title:${longTitle.slice(0, 80)}`,
        title: longTitle.slice(0, 80),
        kind: 'session-title',
        sessions: 2,
        measured_token_records: 1,
        total_tokens: 2000,
        users: 2,
        primary_tool: 'icode-cli',
        session_ids: ['sess_ins_4', 'sess_ins_3'],
      },
    ])

    const utcLimited = await service.call({
      action: 'insights.summary',
      product: 'agent-session',
      group_ids: [sharedGroupId],
      tz: 'UTC',
      top_topics_limit: 1,
    }, principal, callPlugin) as InsightsSummaryResponse
    checkpoint.deepEqual(utcLimited.daily, [
      { date: '2026-12-01', sessions: 3, active_users: 2, total_tokens: 10000, measured_token_records: 3 },
      { date: '2026-12-02', sessions: 2, active_users: 2, total_tokens: 0, measured_token_records: 0 },
    ])
    checkpoint.equal(utcLimited.top_topics.length, 1)
    checkpoint.equal(utcLimited.top_topics[0]?.key, 'pr:org/repo-a#128')

    const unsharedByOwner = await service.call({
      action: 'insights.summary',
      product: 'agent-session',
      group_ids: [unsharedGroupId],
      tz: 'Asia/Shanghai',
    }, principal, callPlugin) as InsightsSummaryResponse
    checkedInsightsSummaryResponse(unsharedByOwner)
    checkpoint.equal(unsharedByOwner.sharing_enabled, true)
    checkpoint.equal(unsharedByOwner.totals.records, 5)
    checkpoint.equal(unsharedByOwner.totals.active_users, 2)

    const unsharedByAdmin = await service.call({
      action: 'insights.summary',
      product: 'agent-session',
      group_ids: [unsharedGroupId],
      tz: 'Asia/Shanghai',
    }, { subject: userAdmin, tenantId: 'default' }, callPluginFor({ [sharedGroupId]: 'admin', [unsharedGroupId]: 'admin' })) as InsightsSummaryResponse
    checkedInsightsSummaryResponse(unsharedByAdmin)
    checkpoint.equal(unsharedByAdmin.totals.records, 5)
    checkpoint.equal(unsharedByAdmin.totals.active_users, 2)

    const memberPlugin = callPluginFor({ [sharedGroupId]: 'member', [unsharedGroupId]: 'member' })
    const memberPrincipal = { subject: userB, tenantId: 'default' }
    await checkpoint.rejects(
      () => service.call({
        action: 'insights.summary',
        product: 'agent-session',
        group_ids: [sharedGroupId],
      }, memberPrincipal, memberPlugin),
      (err: { status?: number; message?: string }) => err.status === 403 && /owner or admin/.test(String(err.message)),
    )
    await checkpoint.rejects(
      () => service.call({
        action: 'insights.summary',
        product: 'agent-session',
      }, memberPrincipal, memberPlugin),
      (err: { status?: number; message?: string }) => err.status === 403 && /owner or admin/.test(String(err.message)),
    )

    const memberMineOnly = await service.call({
      action: 'insights.summary',
      product: 'agent-session',
      mine: true,
    }, memberPrincipal, memberPlugin) as InsightsSummaryResponse
    checkpoint.equal(memberMineOnly.sharing_enabled, true)
    checkpoint.equal(memberMineOnly.totals.records, 2)
    checkpoint.equal(memberMineOnly.totals.active_users, 1)
    checkpoint.deepEqual(memberMineOnly.by_user.map(user => user.user_id), [userB])

    const mineOnly = await service.call({
      action: 'insights.summary',
      product: 'agent-session',
      mine: true,
    }, principal, callPlugin) as InsightsSummaryResponse
    checkpoint.equal(mineOnly.sharing_enabled, true)
    checkpoint.equal(mineOnly.totals.records, 3)
    checkpoint.equal(mineOnly.totals.active_users, 1)
    checkpoint.deepEqual(mineOnly.by_user.map(user => user.user_id), [userA])

    const client = await loadPackedDataAccessClient(root)
    checkpoint.ok(client)
    const clientSummary = await client.call({ action: 'insights.summary', product: 'agent-session', mine: true }, async () => shanghai)
    checkpoint.deepEqual(clientSummary, shanghai)
    await checkpoint.rejects(
      () => client.call({ action: 'insights.summary', product: 'agent-session' }, async () => ({ sharing_enabled: 'yes' })),
      /invalid data-access insights result/,
    )
  })
})

caseTest('SQLite store upgrade ensures token breakdown columns and runs insights_token_backfill_v1 exactly once', {
  category: 'unit',
  reason: 'Verifies existing SQLite databases upgraded without breaking schema_migrations ledger 001 gain input/output/cache_read_tokens columns and reset eligible historical rows once for re-enrichment.',
}, async () => {
  const userA = '11111111-1111-4111-8111-111111111111'
  const rolloutLines = [
    { timestamp: '2026-12-12T10:00:00.000Z', type: 'session_meta', payload: { id: 'backfill-codex-1', cwd: '/repo' } },
    { timestamp: '2026-12-12T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Backfill token breakdown' }] } },
    { timestamp: '2026-12-12T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
    { timestamp: '2026-12-12T10:00:03.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 18000, output_tokens: 4500, cached_input_tokens: 9000, total_tokens: 22500 } } } },
  ].map(entry => JSON.stringify(entry)).join('\n')
  const { dpServer, rolloutBytes, rolloutSha } = rolloutServer(rolloutLines)
  await withDataAccessServer('sqlite-upgrade-backfill', dpServer, '', async ({ fixture, startServer }) => {
    const initial = await initStore(fixture.database)
    const baseStats = { total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1 }
    await initial.append({
      type: 'record.upsert', product: 'agent-session', record_key: 'sess_bf_codex', tenant_id: 'default',
      started_at: '2026-12-12T10:00:00.000Z', user_id: userA, team_id: 'team-1', team_path: ['team-1'],
      snapshot_id: rolloutSha, checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: `obj_${rolloutSha.slice(0, 16)}`, sha256: rolloutSha, bytes: rolloutBytes.length, format_version: 2, external: { producer: 'data-platform', channel: 'session' } },
      agent_tool: 'codex',
      source_format: CODEX_ROLLOUT_SOURCE_FORMAT,
      total_tokens: 22500,
    })
    await initial.append({
      type: 'record.upsert', product: 'agent-session', record_key: 'sess_bf_failed', tenant_id: 'default',
      started_at: '2026-12-12T09:00:00.000Z', user_id: userA, team_id: 'team-1', team_path: ['team-1'],
      snapshot_id: 'f'.repeat(64), checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: `obj_${'f'.repeat(16)}`, sha256: 'f'.repeat(64), bytes: 64, format_version: 2, external: { producer: 'data-platform', channel: 'session' } },
    })
    await initial.applyEvents(0, '2026-12-12T10:05:00.000Z')
    await initial.recordMessageStats('agent-session', 'sess_bf_codex', baseStats, rolloutSha, CODEX_ROLLOUT_SOURCE_FORMAT, 'Backfill token breakdown', 22500)
    await initial.recordMessageStatsError('agent-session', 'sess_bf_failed', 'terminal error', 'f'.repeat(64))

    const recordsTable = `${fixture.schema}__data_access_records`
    const kvTable = `${fixture.schema}__data_access_kv`
    await fixture.database.query(`ALTER TABLE ${recordsTable} DROP COLUMN input_tokens`)
    await fixture.database.query(`ALTER TABLE ${recordsTable} DROP COLUMN output_tokens`)
    await fixture.database.query(`ALTER TABLE ${recordsTable} DROP COLUMN cache_read_tokens`)
    await fixture.database.query(`DELETE FROM ${kvTable} WHERE k = 'insights_token_backfill_v1'`)

    const upgraded = await initStore(fixture.database)
    const afterReset = await upgraded.byKey('agent-session', 'sess_bf_codex')
    checkpoint.equal(afterReset?.message_stats, undefined, 'historical row without token breakdown must be reset to pending')
    checkpoint.equal(afterReset?.total_tokens, 22500)
    const untouchedFailed = await upgraded.byKey('agent-session', 'sess_bf_failed')
    checkpoint.equal(untouchedFailed?.message_stats_error, 'terminal error', 'terminal failed rows must not be reset by token backfill')

    await startServer()
    const enriched = await waitFor(
      () => upgraded.byKey('agent-session', 'sess_bf_codex'),
      row => row?.input_tokens === 18000 && row?.output_tokens === 4500 && row?.cache_read_tokens === 9000,
      'enrichment worker must backfill input/output/cache_read tokens after one-shot reset',
    )
    checkpoint.equal(enriched?.total_tokens, 22500)
    checkpoint.equal(enriched?.input_tokens, 18000)
    checkpoint.equal(enriched?.output_tokens, 4500)
    checkpoint.equal(enriched?.cache_read_tokens, 9000)

    await upgraded.append({
      type: 'record.upsert', product: 'agent-session', record_key: 'sess_bf_no_tokens', tenant_id: 'default',
      started_at: '2026-12-12T11:00:00.000Z', user_id: userA, team_id: 'team-1', team_path: ['team-1'],
      snapshot_id: 'e'.repeat(64), checkpoint_reason: 'upstream_ingest', repository_identities: [],
      index: { agent_profile: '', model: 'gpt-5', tools: [], skills: [], mcps: [], sub_agents: [], commits: [], pull_requests: [], diffs: [] },
      object: { ref: `obj_${'e'.repeat(16)}`, sha256: 'e'.repeat(64), bytes: 64, format_version: 2, external: { producer: 'data-platform', channel: 'session' } },
    })
    await upgraded.applyEvents(0, '2026-12-12T11:05:00.000Z')
    await upgraded.recordMessageStats('agent-session', 'sess_bf_no_tokens', baseStats, 'e'.repeat(64))

    const reopened = await initStore(fixture.database)
    checkpoint.deepEqual((await reopened.byKey('agent-session', 'sess_bf_no_tokens'))?.message_stats, baseStats, 'second initStore must not re-run one-shot backfill')
    checkpoint.equal((await reopened.byKey('agent-session', 'sess_bf_codex'))?.cache_read_tokens, 9000)
  })
})
