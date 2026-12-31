// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContextPackagePlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { PersonalSessionEntry, PersonalSessionForkReceipt, PersonalSessionInspectResult, PersonalSessionPresenceResult, PersonalSessionResumeResult, ProjectSessionTextPage, SessionObjectRef } from '@icode-teams/internal-session-ui/session-sharing'
import type { CallClientPlugin, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators } from '../../../../engineering/testing/service-pg.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import {
  checkedItemsQueryResponse,
  checkedRecordGetResponse,
  checkedSessionTreeResponse,
  checkedStatsQueryResponse,
  checkedSyncRunResponse,
  type ItemsQueryResponse,
  type ObjectGetResponse,
  type RecordGetResponse,
  type SessionTreeResponse,
  type SharingSetResponse,
  type StatsQueryResponse,
  type SyncRunResponse,
} from '../../../domain/data-access/src/contract.js'
import { type ServerComponentId } from '../../support/data-platform/boundary-components.js'
import { applyServerComponents, closeBoundaryResources, createIsolatedDatabase, saveEnv } from '../../support/data-platform/boundary-host.js'
import { sha256Hex } from '../../support/data-platform/boundary-repository.js'
import { type SnapshotUploads, snapshotUploads } from '../../support/data-platform/boundary-snapshots.js'
import type { SessionManagementClientService } from '../../../domain/session-management/src/client/index.js'
import type { BusinessSession } from '../../../foundation/account-access/src/contract.js'
import { dataAccessTestKeys, signedDataAccessRelease, waitForProjection } from '../../support/data-access/harness.js'

const INTERNAL_ACTIONS = [
  'internal.session-data.index',
  'internal.session-data.content',
  'internal.session-data.events',
  'internal.session-data.events.content',
]

interface IsolatedStackOptions {
  withDataAccess?: boolean
  internalCallers?: string
  extraConsumers?: Array<{ componentId: string; actions: string[] }>
  recordTelemetry: (record: TelemetryRecord) => void
}

interface IsolatedStack extends SnapshotUploads {
  root: string
  business: Awaited<ReturnType<typeof createBusinessHost>>
  managementToken: string
  callToken: string
  callBusiness: (componentId: string, input: unknown, accessToken?: string) => Promise<{ status: number; body: Record<string, unknown> }>
  okBusiness: <T = Record<string, unknown>>(componentId: string, input: unknown, accessToken?: string) => Promise<T>
  callTrusted: (componentId: string, input: unknown) => Promise<{ status: number; body: Record<string, unknown> }>
  okTrusted: <T = Record<string, unknown>>(componentId: string, input: unknown) => Promise<T>
  register: (username: string) => Promise<BusinessSession>
  close: () => Promise<void>
}

const peerConsumerArtifact = (componentId: string, actions: string[]): Buffer => Buffer.from(JSON.stringify({
  componentId,
  featureId: componentId,
  version: '1.0.0',
  hostApi: 'server-v3',
  entry: 'server.js',
  contract: 'contract.js',
  pluginScope: { layer: 'business', id: componentId },
  dependencies: [{ componentId: 'data-access-server', range: '>=0.3.0-0 <1.0.0-0', actions }],
  files: {
    'server.js': `export const version = '1.0.0'
export default ctx => ctx.provide(${JSON.stringify(componentId)}, {
  version,
  health: () => true,
  async call(input, principal, callPlugin) {
    if (!principal) throw Object.assign(new Error('user identity is required'), { status: 401 })
    if (!callPlugin) throw Object.assign(new Error('peer channel is required'), { status: 403 })
    return await callPlugin('data-access-server', input)
  },
})`,
    'contract.js': 'export {}',
  },
}))

async function createIsolatedStack(checkpoint: Assertions, options: IsolatedStackOptions): Promise<IsolatedStack> {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'dp-b-personal-'))
  let db: Awaited<ReturnType<typeof createIsolatedDatabase>> | undefined
  const managementToken = `mgmt-${randomUUID()}`
  const callToken = `call-${randomUUID()}`
  const envKeys = [
    'ICODE_DATA_PLATFORM_TRUSTED_SUBJECT',
    'ICODE_DATA_PLATFORM_INTERNAL_CALLERS',
    'ICODE_DATA_PLATFORM_TENANT',
    'ICODE_DATA_ACCESS_INTERNAL_CALLERS',
    'ICODE_DATA_ACCESS_DP_SERVER_URL',
    'ICODE_DATA_ACCESS_DP_CALL_TOKEN',
    'ICODE_BUSINESS_PORT',
    'ICODE_BUSINESS_CALL_TOKEN',
    'ICODE_DATA_ACCESS_SYNC_INTERVAL_MS',
    'ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS',
    'ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS',
  ]
  const { restore: restoreEnv } = saveEnv(envKeys)
  let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined

  const close = () => closeBoundaryResources(
    () => business?.close(), () => db?.drop(),
    restoreEnv, () => rm(root, { recursive: true, force: true }),
  )

  try {
    db = await createIsolatedDatabase()

    for (const key of envKeys) delete process.env[key]
    if (options.internalCallers !== undefined) {
      process.env.ICODE_DATA_ACCESS_INTERNAL_CALLERS = options.internalCallers
    }
    process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
    process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
    process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'

    business = await createBusinessHost({
      dataDir: join(root, 'service'),
      publicKey: dataAccessTestKeys.publicKey,
      token: managementToken,
      callToken,
      authorizerComponentId: 'account-access-server',
      pg: { url: db.pgUrl, maxConnections: 8 },
      recordTelemetry: options.recordTelemetry,
      objectStorage: {
        schemaVersion: 1,
        stores: {
          local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'dp-boundary/' },
        },
        bindings: {
          'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2_097_152, maxAccessTtlSeconds: 60 },
          'data-platform-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 16_777_216, maxAccessTtlSeconds: 120 },
        },
      },
    })

    process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = `${business.url}/components/data-platform-server/call`
    process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = callToken
    process.env.ICODE_BUSINESS_CALL_TOKEN = callToken

    const components: ServerComponentId[] = ['account-access-server', 'team-groups-server', 'project-management-server', 'data-platform-server', 'session-management-server']
    if (options.withDataAccess) components.push('data-access-server')
    await applyServerComponents(business.url, managementToken, components, checkpoint)
    for (const consumer of options.extraConsumers ?? []) {
      const bytes = peerConsumerArtifact(consumer.componentId, consumer.actions)
      const dep: ComponentDependency = {
        componentId: 'data-access-server',
        range: '>=0.3.0-0 <1.0.0-0',
        actions: consumer.actions,
      }
      const response: Response = await fetch(`${business.url}/components/apply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${managementToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          release: signedDataAccessRelease(consumer.componentId, '1.0.0', bytes, [dep]),
          artifact: bytes.toString('base64'),
        }),
      })
      checkpoint.equal(response.status, 200, `${consumer.componentId}: ${await response.text()}`)
    }

    const callBusiness = async (componentId: string, input: unknown, accessToken?: string) => {
      const response = await fetch(`${business!.url}/business/${componentId}/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ input }),
      })
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      return { status: response.status, body }
    }

    const okBusiness = async <T = Record<string, unknown>>(componentId: string, input: unknown, accessToken?: string): Promise<T> => {
      const result = await callBusiness(componentId, input, accessToken)
      checkpoint.equal(result.status, 200, `${componentId} failed (${result.status}): ${JSON.stringify(result.body)}`)
      return result.body as T
    }

    const callTrusted = async (componentId: string, input: unknown) => {
      const response = await fetch(`${business!.url}/components/${componentId}/call`, {
        method: 'POST',
        headers: { authorization: `Bearer ${callToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ input }),
      })
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      return { status: response.status, body }
    }

    const okTrusted = async <T = Record<string, unknown>>(componentId: string, input: unknown): Promise<T> => {
      const result = await callTrusted(componentId, input)
      checkpoint.equal(result.status, 200, `trusted ${componentId} failed (${result.status}): ${JSON.stringify(result.body)}`)
      return result.body as T
    }

    const register = async (username: string): Promise<BusinessSession> =>
      okBusiness<BusinessSession>('account-access-server', { action: 'register', username, password: `${username}-password-123` })

    return {
      root,
      business,
      managementToken,
      callToken,
      callBusiness,
      okBusiness,
      callTrusted,
      okTrusted,
      register,
      ...snapshotUploads(checkpoint, business.url, okBusiness),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

flowTest('personal session ingest syncs and enriches through data-access and supports presence, inspect, resume, qa/native fork and owner isolation', { category: 'business', timeout: 120_000 }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request',
    componentId: 'teams-business-host',
    terminal: 'ok',
    checkpoints: {
      served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
    },
  })

  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const stack = await createIsolatedStack(checkpoint, {
      withDataAccess: true,
      recordTelemetry: record => records.push(record),
    })
    const globalRef = globalThis as { BUNDLE_VERSION?: string }
    const savedBundleVersion = globalRef.BUNDLE_VERSION
    let clientContext: ReturnType<typeof observedTestContext> | undefined
    let otherClientContext: ReturnType<typeof observedTestContext> | undefined
    const tempDownloads = new Map<string, string>()

    try {
      const owner = await stack.register('personal-owner')
      const otherUser = await stack.register('personal-other')

      const warmupSync = checkedSyncRunResponse(await stack.okBusiness('data-access-server', { action: 'sync.run' }, owner.accessToken))
      checkpoint.equal(warmupSync.ok, true)

      const originalCwd = join(stack.root, 'repo-original')
      const targetCwd = join(stack.root, 'repo-target')
      const deviceOneSessionsRoot = join(stack.root, 'codex-sessions-dev1')
      const deviceTwoSessionsRoot = join(stack.root, 'codex-sessions-dev2')
      const downloadDir = join(stack.root, 'client-downloads')
      const clientDataDir = join(stack.root, 'client-data-owner')
      const otherClientDataDir = join(stack.root, 'client-data-other')
      await Promise.all([
        mkdir(originalCwd, { recursive: true }),
        mkdir(targetCwd, { recursive: true }),
        mkdir(join(deviceOneSessionsRoot, '2026', '12', '20'), { recursive: true }),
        mkdir(deviceTwoSessionsRoot, { recursive: true }),
        mkdir(downloadDir, { recursive: true, mode: 0o700 }),
        mkdir(clientDataDir, { recursive: true }),
        mkdir(otherClientDataDir, { recursive: true }),
      ])

      const codexSessionId = '11111111-2222-4333-8444-555555555555'
      const childSessionId = '22222222-3333-4444-8555-666666666666'
      const codexRolloutLines = [
        { timestamp: '2026-12-20T08:00:00.000Z', type: 'session_meta', payload: { id: codexSessionId, cwd: originalCwd } },
        { timestamp: '2026-12-20T08:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1', model: 'gpt-5-codex' } },
        { timestamp: '2026-12-20T08:00:01.200Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nFollow strict repository rules.\n</INSTRUCTIONS>' }] } },
        { timestamp: '2026-12-20T08:00:01.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>${originalCwd}</cwd>\n  <shell>bash</shell>\n</environment_context>` }] } },
        { timestamp: '2026-12-20T08:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '  Fix   the   flaky retry loop in checkout worker  ' }] } },
        { timestamp: '2026-12-20T08:00:03.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspect retry loop backoff bounds' }] } },
        { timestamp: '2026-12-20T08:00:04.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'fc-1', name: 'shell_command', arguments: '{"command":"git status"}' } },
        { timestamp: '2026-12-20T08:00:04.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc-1', output: 'On branch main' } },
        { timestamp: '2026-12-20T08:00:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed the retry loop backoff cap and added unit tests.' }] } },
        { timestamp: '2026-12-20T08:00:06.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1800, output_tokens: 650, total_tokens: 2450 } } } },
      ]
      const codexBytes = Buffer.from(codexRolloutLines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8')
      const localRolloutPath = join(deviceOneSessionsRoot, '2026', '12', '20', `rollout-2026-12-20T08-00-00-${codexSessionId}.jsonl`)
      await writeFile(localRolloutPath, codexBytes)

      const personalStreamId = `stream-personal-${randomUUID().slice(0, 8)}`
      const personalScope = { kind: 'personal-session' as const, sessionSpaceId: `space-${personalStreamId}` }
      const personalBindingId = `binding-${personalStreamId}`
      const personalContext = { scope: personalScope, bindingId: personalBindingId, scopeRevision: 1 }

      const published = await stack.publishPersonalSnapshot({
        accessToken: owner.accessToken,
        scope: personalScope,
        bindingId: personalBindingId,
        streamId: personalStreamId,
        nativeSessionId: codexSessionId,
        adapterId: 'agent-adapter-codex',
        instanceId: 'dev-owner-1',
        workspaceId: 'ws-owner-1',
        title: 'Fix the flaky retry loop in checkout worker',
        cwd: originalCwd,
        bytes: codexBytes,
        format: 'codex-rollout-jsonl/v1',
        nativeFormat: 'codex-rollout-jsonl',
        checkpointId: 'cp-personal-1',
        turnCounter: 1,
      })

      const textUpsert = await stack.okBusiness<{ published: boolean; version: string; redactedTurns: number }>('session-management-server', {
        action: 'shared-session.index.upsert',
        streamId: personalStreamId,
        adapterId: 'codex',
        tool: 'codex',
        title: 'Fix the flaky retry loop in checkout worker',
        cwd: originalCwd,
        text: {
          version: 'v1_personal_text',
          baseVersion: null,
          offset: 0,
          final: true,
          messages: [
            {
              turnId: 'u-1',
              turnNumber: 1,
              role: 'user',
              phase: 'unknown',
              content: `Fix the flaky retry loop in checkout worker using token ghp_1234567890${randomBytes(13).toString('hex')}`,
              touchedFiles: ['src/checkout-worker.ts'],
              createdAt: '2026-12-20T08:00:02.000Z',
            },
            {
              turnId: 'a-1p',
              turnNumber: 1,
              role: 'assistant',
              phase: 'progress',
              content: 'Inspecting retry backoff cap in checkout worker',
              createdAt: '2026-12-20T08:00:03.000Z',
            },
            {
              turnId: 'a-1f',
              turnNumber: 1,
              role: 'assistant',
              phase: 'final',
              content: 'Fixed the retry loop backoff cap and added unit tests.',
              touchedFiles: ['src/checkout-worker.ts'],
              createdAt: '2026-12-20T08:00:05.000Z',
            },
          ],
        },
      }, owner.accessToken)
      checkpoint.equal(textUpsert.published, true)
      checkpoint.equal(textUpsert.version, 'v1_personal_text')
      checkpoint.equal(textUpsert.redactedTurns, 1)

      const qaPageDirect = await stack.okBusiness<ProjectSessionTextPage>('session-management-server', {
        action: 'personal-session.text.read',
        sessionId: codexSessionId,
        view: 'qa',
        version: 'v1_personal_text',
      }, owner.accessToken)
      checkpoint.equal(qaPageDirect.turns.length, 2)
      checkpoint.ok(qaPageDirect.turns[0]!.content.includes('[REDACTED_GITHUB_TOKEN]'))
      checkpoint.equal(qaPageDirect.turns[0]!.content.includes('ghp_1234567890'), false)

      await stack.okBusiness('data-platform-server', {
        action: 'session.put',
        schema: 'session/1.0',
        sessionId: codexSessionId,
        generation: 0,
        sequence: 1,
        contentHash: published.sha256,
        agentTool: 'codex',
        sourceFormat: 'codex-rollout-jsonl/v1',
        snapshot: {
          sha256: published.sha256,
          size: codexBytes.length,
          source: {
            context: personalContext,
            streamId: personalStreamId,
            sourceRevision: 1,
            root: published.rootRef,
            descriptor: published.snapshotRef.descriptor,
          },
        },
        turns: [],
        meta: {
          schemaVersion: 1,
          title: `<environment_context>\n  <cwd>${originalCwd}</cwd>\n</environment_context>`,
          modelId: 'gpt-5-codex',
          totalTokens: 2450,
          createdAt: '2026-12-20T08:00:00.000Z',
          repositoryIdentities: [],
        },
      }, owner.accessToken)

      const childLines = [
        { timestamp: '2026-12-20T08:10:00.000Z', type: 'session_meta', payload: { id: childSessionId, cwd: targetCwd } },
        { timestamp: '2026-12-20T08:10:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Follow-up stress test verification' }] } },
        { timestamp: '2026-12-20T08:10:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Stress test passed cleanly.' }] } },
        { timestamp: '2026-12-20T08:10:03.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 400, output_tokens: 200, total_tokens: 600 } } } },
      ]
      const childBytes = Buffer.from(childLines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8')
      const childBlob = await stack.uploadLegacyBlob(owner.accessToken, childBytes, 'session')
      await stack.okBusiness('data-platform-server', {
        action: 'session.put',
        schema: 'session/1.0',
        sessionId: childSessionId,
        generation: 0,
        sequence: 1,
        contentHash: childBlob.sha256,
        agentTool: 'codex',
        sourceFormat: 'codex-rollout-jsonl/v1',
        snapshot: { sha256: childBlob.sha256, size: childBlob.size },
        turns: [],
        meta: {
          schemaVersion: 1,
          parentSessionId: codexSessionId,
          modelId: 'gpt-5-codex',
          createdAt: '2026-12-20T08:10:00.000Z',
          repositoryIdentities: [],
        },
      }, owner.accessToken)

      const scanBeforeEnrich = await stack.okTrusted<{ changes: Array<Record<string, unknown>> }>('data-platform-server', {
        action: 'sessions.scan',
        cursor: '1970-01-01T00:00:00Z',
        limit: 20,
      })
      const scannedParent = scanBeforeEnrich.changes.find(row => row.external_session_id === codexSessionId)
      const scannedChild = scanBeforeEnrich.changes.find(row => row.external_session_id === childSessionId)
      checkpoint.equal(scannedParent?.total_tokens, 2450)
      checkpoint.ok(scannedChild !== undefined)
      checkpoint.equal(Object.hasOwn(scannedChild!, 'total_tokens'), false)

      const syncRun = checkedSyncRunResponse(await stack.okBusiness<SyncRunResponse>('data-access-server', { action: 'sync.run' }, owner.accessToken))
      checkpoint.equal(syncRun.ok, true)

      const parentRecordKey = `sess_dp_${codexSessionId}`
      const childRecordKey = `sess_dp_${childSessionId}`
      await waitForProjection(async () => {
        const res = await stack.callBusiness('data-access-server', { action: 'items.get', product: 'agent-session', key: parentRecordKey }, owner.accessToken)
        if (res.status !== 200) return 0
        const body = checkedRecordGetResponse(res.body)
        return body.message_stats && body.total_tokens === 2450 ? 1 : 0
      }, 1, 'parent personal session must be projected and enriched')
      await waitForProjection(async () => {
        const res = await stack.callBusiness('data-access-server', { action: 'items.get', product: 'agent-session', key: childRecordKey }, owner.accessToken)
        if (res.status !== 200) return 0
        const body = checkedRecordGetResponse(res.body)
        return body.message_stats && body.total_tokens === 600 ? 1 : 0
      }, 1, 'child personal session must be projected and enriched with backfilled total_tokens')

      const ownerQueryResponse = await observed.run(async () => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          authorization: `Bearer ${owner.accessToken}`,
        }
        traceHeaders(headers)
        const response = await fetch(`${stack.business.url}/business/data-access-server/call`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ input: { action: 'items.query', product: 'agent-session', mine: true } }),
        })
        checkpoint.equal(response.status, 200)
        return checkedItemsQueryResponse(await response.json())
      })

      const parentItem = ownerQueryResponse.items.find(item => item.session_id === parentRecordKey)
      checkpoint.ok(parentItem, 'owner mine query must contain ingested Codex session')
      checkpoint.equal(parentItem!.preview, 'Fix the flaky retry loop in checkout worker')
      checkpoint.equal(parentItem!.total_tokens, 2450)
      checkpoint.equal(parentItem!.index.model, 'gpt-5-codex')
      checkpoint.equal(parentItem!.agent_tool, 'codex')
      checkpoint.equal(parentItem!.source_format, 'codex-rollout-jsonl/v1')
      checkpoint.deepEqual(parentItem!.message_stats, {
        total: 5,
        input: 1,
        thinking: 1,
        output: 1,
        tool_call: 1,
        tool_result: 1,
        other: 0,
        turns: 1,
      })

      const searchByNormalizedTitle = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
        mine: true,
        filters: { query: 'flaky retry loop' },
      }, owner.accessToken))
      checkpoint.deepEqual(searchByNormalizedTitle.items.map(item => item.session_id), [parentRecordKey])

      const filterByBareSessionUuid = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
        mine: true,
        filters: { session_id: [codexSessionId] },
      }, owner.accessToken))
      checkpoint.deepEqual(filterByBareSessionUuid.items.map(item => item.session_id), [parentRecordKey])

      const ownerGet = checkedRecordGetResponse(await stack.okBusiness<RecordGetResponse>('data-access-server', {
        action: 'items.get',
        product: 'agent-session',
        key: parentRecordKey,
      }, owner.accessToken))
      checkpoint.equal(ownerGet.total_tokens, 2450)
      checkpoint.equal(ownerGet.index.model, 'gpt-5-codex')

      const childGet = checkedRecordGetResponse(await stack.okBusiness<RecordGetResponse>('data-access-server', {
        action: 'items.get',
        product: 'agent-session',
        key: childRecordKey,
      }, owner.accessToken))
      checkpoint.equal(childGet.message_stats?.total, 2)
      checkpoint.equal(childGet.total_tokens, 600)

      const ownerTree = checkedSessionTreeResponse(await stack.okBusiness<SessionTreeResponse>('data-access-server', {
        action: 'session.tree',
        product: 'agent-session',
        key: parentRecordKey,
      }, owner.accessToken))
      checkpoint.equal(ownerTree.recordKey, parentRecordKey)
      checkpoint.equal(ownerTree.summary.total_tokens, 2450)
      checkpoint.equal(ownerTree.summary.index.model, 'gpt-5-codex')
      checkpoint.ok(ownerTree.children.some(child => child.kind === 'content' && child.sha256 === published.sha256))
      checkpoint.ok(ownerTree.children.some(child => child.kind === 'session' && child.node.recordKey === childRecordKey))

      const otherQuery = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
        mine: true,
      }, otherUser.accessToken))
      checkpoint.deepEqual(otherQuery.items, [])
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'items.get', product: 'agent-session', key: parentRecordKey }, otherUser.accessToken)).status, 404)
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'session.tree', product: 'agent-session', key: parentRecordKey }, otherUser.accessToken)).status, 404)
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'objects.get', object_id: ownerGet.object.ref }, otherUser.accessToken)).status, 404)

      const serviceBinding = new URL(stack.business.url).href
      const serviceBindingId = `sha256:${sha256Hex(serviceBinding)}`
      const selectedOwner = { adapterId: 'codex', instanceId: 'codex-local-1', environment: 'local' as const }
      let activeSessionsRoot = deviceOneSessionsRoot
      const resumeCalls: Array<Record<string, unknown>> = []
      let capturedContextPlan: ContextPackagePlan | undefined
      let qaContextStage: 'prepared' | 'loaded' | 'opened' = 'prepared'
      let nativeImportReceipt: Record<string, unknown> | undefined
      let verifiedMaterializedPath: string | undefined

      const makeMockDependenciesCall = (session: BusinessSession, username: string): CallClientPlugin => {
        const identity = { contractVersion: 1 as const, subject: session.userId, serviceBindingId }
        const authority = { subject: session.userId, serviceBinding }
        return async (component, inputRaw) => {
          const input = inputRaw as Record<string, unknown>
          if (component === 'account-access') {
            if (input.action === 'status') return { account: { userId: session.userId, username } }
            if (input.action === 'request-identity') return identity
            if (input.action === 'invoke-bound') {
              const target = String(input.componentId)
              const result = await stack.callBusiness(target, input.input, session.accessToken)
              if (result.status !== 200) {
                throw Object.assign(
                  new Error(`business request failed (${result.status}): ${String(result.body.error ?? result.body.message ?? 'unknown')}`),
                  { status: result.status, code: result.body.code },
                )
              }
              return result.body
            }
            if (input.action === 'content.transfer.download' || input.action === 'content.download') {
              const response = await fetch(`${stack.business.url}/business/${String(input.componentId)}/content`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'accept-encoding': 'identity',
                  authorization: `Bearer ${session.accessToken}`,
                },
                body: JSON.stringify({ reference: input.reference }),
              })
              if (response.status !== 200) {
                throw Object.assign(new Error(`content download failed (${response.status}): ${await response.text()}`), { status: response.status })
              }
              const bytes = Buffer.from(await response.arrayBuffer())
              const downloadId = randomUUID()
              const filePath = join(downloadDir, `dl-${downloadId}`)
              await writeFile(filePath, bytes, { mode: 0o600 })
              tempDownloads.set(downloadId, filePath)
              return { downloadId, path: filePath, sizeBytes: bytes.length, sha256: sha256Hex(bytes) }
            }
            if (input.action === 'content.release') {
              const filePath = tempDownloads.get(String(input.downloadId))
              if (filePath) {
                await rm(filePath, { force: true })
                tempDownloads.delete(String(input.downloadId))
              }
              return { released: true }
            }
          }
          if (component === 'hook-management') {
            return { hooks: [], targets: [] }
          }
          if (component === 'project-management') {
            return { projects: [] }
          }
          if (component === 'agent-management') {
            if (input.action === 'work.instances') {
              return {
                contractVersion: 1,
                instances: [
                  { owner: selectedOwner, name: 'Codex Local', selected: true, version: '0.20.0', capability: { status: 'supported' } },
                ],
              }
            }
            if (input.action === 'work.defaults') {
              return {
                contractVersion: 1,
                owner: selectedOwner,
                configuration: { role: 'developer', model: 'gpt-5-codex', roleLabel: '开发', modelLabel: 'GPT-5 Codex' },
              }
            }
            if (input.action === 'session.export.capabilities') {
              return {
                format: 'codex-rollout-jsonl',
                modes: ['full-stream'],
                source: { nativeOwner: selectedOwner, sessionsRoot: activeSessionsRoot },
              }
            }
            if (input.action === 'session.import.capabilities') {
              return { supported: true, format: 'codex-rollout-jsonl' }
            }
            if (input.action === 'session.snapshot.inspect') {
              return {
                format: 'codex-rollout-jsonl',
                schemaVersion: 1,
                sessionId: codexSessionId,
                checkpoint: 'cp-personal-1',
                cwd: originalCwd,
                title: 'Local Rollout Title',
                compatible: true,
              }
            }
            if (input.action === 'session.snapshot.verify') {
              const expected = input.expected as { sha256: string; bytes: number }
              const materializedBytes = await readFile(String(input.filePath))
              verifiedMaterializedPath = String(input.filePath)
              return { ok: materializedBytes.length === expected.bytes && sha256Hex(materializedBytes) === expected.sha256 }
            }
            if (input.action === 'work.native.return') {
              resumeCalls.push(input)
              return { status: 'resumed', message: 'Resumed local Codex session' }
            }
            if (input.action === 'context.prepare') {
              capturedContextPlan = input.plan as ContextPackagePlan
              qaContextStage = 'prepared'
              return { contractVersion: 1, requestId: input.requestId, preparation: 'prepared', context: 'unloaded', start: 'not-started' }
            }
            if (input.action === 'context.load') {
              qaContextStage = 'loaded'
              return { contractVersion: 1, requestId: input.requestId, preparation: 'prepared', context: 'loaded', start: 'started', native: { sessionId: 'qa-derived-session-1', cwd: targetCwd } }
            }
            if (input.action === 'context.get') {
              if (input.review === true) qaContextStage = 'opened'
              return {
                contractVersion: 1,
                requestId: input.requestId,
                preparation: 'prepared',
                context: qaContextStage === 'prepared' ? 'unloaded' : 'loaded',
                start: qaContextStage === 'prepared' ? 'not-started' : 'started',
                ...(qaContextStage !== 'prepared' ? { native: { sessionId: 'qa-derived-session-1', cwd: targetCwd } } : {}),
              }
            }
            if (input.action === 'session.import.prepare') {
              const plan = input.plan as {
                snapshot: { metadata: unknown }
                source: { snapshotId: string; streamId: string; contributorId: string }
                mapping: Array<{ targetRoot: string }>
                configuration: { role: string; model: string }
              }
              nativeImportReceipt = {
                requestId: input.requestId,
                owner: input.owner,
                configuration: plan.configuration,
                snapshot: plan.snapshot.metadata,
                source: plan.source,
                authority: { ...authority, deviceId: 'dev-owner-2' },
                stage: 'prepared',
                native: { sessionId: 'native-derived-session-1', cwd: plan.mapping[0]!.targetRoot },
              }
              return nativeImportReceipt
            }
            if (input.action === 'session.import.get') return nativeImportReceipt
            if (input.action === 'session.import.load') {
              nativeImportReceipt = {
                ...nativeImportReceipt!,
                stage: 'loaded',
                loadedEvidence: { cwd: targetCwd, historySha256: published.sha256 },
              }
              return nativeImportReceipt
            }
            if (input.action === 'session.import.open') {
              nativeImportReceipt = {
                ...nativeImportReceipt!,
                stage: 'opened',
                loadedEvidence: { cwd: targetCwd, historySha256: published.sha256 },
              }
              return nativeImportReceipt
            }
          }
          throw new Error(`unexpected mock dependency call: ${component}:${String(input.action)}`)
        }
      }

      const ownerDepCall = makeMockDependenciesCall(owner, 'personal-owner')
      const otherDepCall = makeMockDependenciesCall(otherUser, 'personal-other')

      globalRef.BUNDLE_VERSION = declaredVersions.components['session-management']
      const { default: sessionManagementClient } = await import('../../../domain/session-management/src/client/index.js')

      clientContext = observedTestContext('boundary-personal-owner-client')
      await sessionManagementClient(
        clientContext.context as unknown as Parameters<typeof sessionManagementClient>[0],
        {
          dataDir: clientDataDir,
          businessUrl: stack.business.url,
          lifecycle: 'installation-validation',
          dependencies: { call: ownerDepCall },
        } as ClientPluginConfig,
      )
      const ownerClient = clientContext.context.get('session-management') as SessionManagementClientService
      checkpoint.ok(ownerClient)

      otherClientContext = observedTestContext('boundary-personal-other-client')
      await sessionManagementClient(
        otherClientContext.context as unknown as Parameters<typeof sessionManagementClient>[0],
        {
          dataDir: otherClientDataDir,
          businessUrl: stack.business.url,
          lifecycle: 'installation-validation',
          dependencies: { call: otherDepCall },
        } as ClientPluginConfig,
      )
      const otherClient = otherClientContext.context.get('session-management') as SessionManagementClientService
      checkpoint.ok(otherClient)

      const ownerIdentity = { contractVersion: 1 as const, subject: owner.userId, serviceBindingId }
      const otherIdentity = { contractVersion: 1 as const, subject: otherUser.userId, serviceBindingId }

      const presenceDev1 = await ownerClient.call({
        action: 'personal-session.presence',
        sessionIds: [codexSessionId, childSessionId],
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionPresenceResult
      checkpoint.deepEqual(presenceDev1, {
        locations: {
          [codexSessionId]: 'local',
          [childSessionId]: 'cloud',
        },
        localCount: 1,
      })

      const inspectDev1 = await ownerClient.call({
        action: 'personal-session.inspect',
        sessionId: codexSessionId,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionInspectResult
      checkpoint.equal(inspectDev1.localResume.available, true)
      checkpoint.equal(inspectDev1.localResume.cwd, originalCwd)
      checkpoint.deepEqual(inspectDev1.localResume.owner, selectedOwner)
      checkpoint.equal(inspectDev1.cloud.available, true)
      checkpoint.equal(inspectDev1.cloud.hasTextIndex, true)
      checkpoint.equal(inspectDev1.cloud.textVersion, 'v1_personal_text')
      checkpoint.equal(inspectDev1.cloud.snapshot?.snapshotId, published.snapshotRef.snapshotId)
      checkpoint.equal(inspectDev1.cloud.nativeFormat, 'codex-rollout-jsonl')
      checkpoint.equal(inspectDev1.instances.length, 1)
      checkpoint.deepEqual(inspectDev1.instances[0]!.nativeFormats, ['codex-rollout-jsonl'])

      const resumed = await ownerClient.call({
        action: 'personal-session.resume',
        sessionId: codexSessionId,
        owner: selectedOwner,
        cwd: originalCwd,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionResumeResult
      checkpoint.equal(resumed.status, 'resumed')
      checkpoint.equal(resumed.sessionId, codexSessionId)
      checkpoint.equal(resumed.cwd, originalCwd)
      checkpoint.equal(resumeCalls.length, 1)

      activeSessionsRoot = deviceTwoSessionsRoot
      const presenceDev2 = await ownerClient.call({
        action: 'personal-session.presence',
        sessionIds: [codexSessionId],
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionPresenceResult
      checkpoint.deepEqual(presenceDev2, {
        locations: { [codexSessionId]: 'cloud' },
        localCount: 0,
      })

      const inspectDev2 = await ownerClient.call({
        action: 'personal-session.inspect',
        sessionId: codexSessionId,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionInspectResult
      checkpoint.equal(inspectDev2.localResume.available, false)
      checkpoint.equal(inspectDev2.cloud.available, true)
      checkpoint.equal(inspectDev2.cloud.hasTextIndex, true)
      checkpoint.equal(inspectDev2.cloud.snapshot?.snapshotId, published.snapshotRef.snapshotId)
      checkpoint.equal(inspectDev2.cloud.nativeFormat, 'codex-rollout-jsonl')

      const qaReqId = 'personal-qa-fork-1'
      const qaPrepared = await ownerClient.call({
        action: 'personal-session.fork.prepare',
        sessionId: codexSessionId,
        requestId: qaReqId,
        mode: 'qa',
        textVersion: inspectDev2.cloud.textVersion,
        owner: selectedOwner,
        directoryPath: targetCwd,
        configuration: { role: 'developer', model: 'gpt-5-codex' },
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionForkReceipt
      checkpoint.equal(qaPrepared.stage, 'prepared')
      checkpoint.equal(qaPrepared.forkMode, 'context-package')
      checkpoint.ok(capturedContextPlan)
      checkpoint.equal(capturedContextPlan!.sessionShareId, codexSessionId)

      const qaLoaded = await ownerClient.call({
        action: 'personal-session.fork.load',
        sessionId: codexSessionId,
        requestId: qaReqId,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionForkReceipt
      checkpoint.equal(qaLoaded.stage, 'opened')
      checkpoint.equal(qaLoaded.historyLoaded, true)
      checkpoint.equal(qaLoaded.native?.sessionId, 'qa-derived-session-1')
      checkpoint.ok(qaLoaded.derivation)

      const qaFetched = await ownerClient.call({
        action: 'personal-session.fork.get',
        sessionId: codexSessionId,
        requestId: qaReqId,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionForkReceipt
      checkpoint.equal(qaFetched.stage, 'opened')
      checkpoint.equal(qaFetched.historyLoaded, true)
      checkpoint.deepEqual(qaFetched.derivation, qaLoaded.derivation)

      const nativeReqId = 'personal-native-fork-1'
      const nativePrepared = await ownerClient.call({
        action: 'personal-session.fork.prepare',
        sessionId: codexSessionId,
        requestId: nativeReqId,
        mode: 'native',
        snapshotId: published.snapshotRef.snapshotId,
        owner: selectedOwner,
        directoryPath: targetCwd,
        configuration: { role: 'developer', model: 'gpt-5-codex' },
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionForkReceipt
      checkpoint.equal(nativePrepared.stage, 'prepared')
      checkpoint.equal(nativePrepared.forkMode, 'native-import')
      checkpoint.ok(verifiedMaterializedPath, 'native fork must materialize and verify real snapshot bytes from host object storage')

      const nativeLoaded = await ownerClient.call({
        action: 'personal-session.fork.load',
        sessionId: codexSessionId,
        requestId: nativeReqId,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionForkReceipt
      checkpoint.equal(nativeLoaded.stage, 'loaded')
      checkpoint.equal(nativeLoaded.historyLoaded, true)
      checkpoint.equal(nativeLoaded.native?.sessionId, 'native-derived-session-1')
      checkpoint.ok(nativeLoaded.derivation)

      const nativeFetched = await ownerClient.call({
        action: 'personal-session.fork.get',
        sessionId: codexSessionId,
        requestId: nativeReqId,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionForkReceipt
      checkpoint.equal(nativeFetched.stage, 'loaded')
      checkpoint.equal(nativeFetched.historyLoaded, true)
      checkpoint.deepEqual(nativeFetched.derivation, nativeLoaded.derivation)

      const derivedIds = ['native-derived-session-1', 'qa-derived-session-1', codexSessionId]
      const derived = await ownerClient.call({
        action: 'personal-session.presence',
        sessionIds: derivedIds,
        includeDerivations: true,
        expectedIdentity: ownerIdentity,
      }, ownerDepCall) as PersonalSessionPresenceResult
      checkpoint.deepEqual(Object.keys(derived.derivedAt!).sort(), derivedIds.slice(0, 2))
      for (const time of Object.values(derived.derivedAt!)) checkpoint.ok(Number.isFinite(Date.parse(time)))
      const foreign = await stack.okBusiness('session-management-server', {
        action: 'personal-session.derivations',
        sessionIds: derivedIds,
      }, otherUser.accessToken)
      checkpoint.deepEqual(foreign, {})
      checkpoint.deepEqual(await stack.okBusiness('session-management-server', {
        action: 'personal-session.derivations', sessionIds: [],
      }, owner.accessToken), {})

      const nativeChildren = await stack.okBusiness<{ children: Array<{ nativeSessionId: string; requestId: string }> }>('session-management-server', {
        ...personalContext,
        action: 'shared-session.lineage.children.get',
        snapshotId: published.snapshotRef.snapshotId,
      }, owner.accessToken)
      checkpoint.equal(nativeChildren.children.length, 1)
      checkpoint.equal(nativeChildren.children[0]!.nativeSessionId, 'native-derived-session-1')
      checkpoint.equal(nativeChildren.children[0]!.requestId, nativeReqId)

      const qaOrigin = await stack.okBusiness<{ parent: { snapshotId: string; textVersion?: string } | null }>('session-management-server', {
        ...personalContext,
        action: 'shared-session.lineage.origin.get',
        child: {
          adapterId: 'agent-adapter-codex',
          instanceId: (qaLoaded.derivation as { child: { instanceId: string } }).child.instanceId,
          nativeSessionId: 'qa-derived-session-1',
        },
      }, owner.accessToken)
      checkpoint.equal(qaOrigin.parent?.snapshotId, 'text-version:v1_personal_text')
      checkpoint.equal(qaOrigin.parent?.textVersion, 'v1_personal_text')

      checkpoint.equal((await stack.callBusiness('session-management-server', { action: 'personal-session.get', sessionId: codexSessionId }, otherUser.accessToken)).status, 404)
      checkpoint.equal((await stack.callBusiness('session-management-server', { action: 'personal-session.text.read', sessionId: codexSessionId, view: 'qa', version: 'v1_personal_text' }, otherUser.accessToken)).status, 404)
      checkpoint.equal((await stack.callBusiness('session-management-server', { ...personalContext, action: 'shared-session.snapshot.get', snapshotId: published.snapshotRef.snapshotId }, otherUser.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('session-management-server', {
        ...personalContext,
        action: 'shared-session.derivation.record',
        operationId: 'other-user-hijack',
        parentSnapshotId: published.snapshotRef.snapshotId,
        child: { adapterId: 'agent-adapter-codex', instanceId: 'dev-other', nativeSessionId: 'hijacked-1' },
        requestId: 'hijack-req-1',
      }, otherUser.accessToken)).status, 403)

      const otherInspect = await otherClient.call({
        action: 'personal-session.inspect',
        sessionId: codexSessionId,
        expectedIdentity: otherIdentity,
      }, otherDepCall) as PersonalSessionInspectResult
      checkpoint.equal(otherInspect.cloud.available, false)
      checkpoint.equal(otherInspect.cloud.hasTextIndex, false)

      await checkpoint.rejects(
        () => otherClient.call({
          action: 'personal-session.fork.prepare',
          sessionId: codexSessionId,
          requestId: 'other-qa-attempt-1',
          mode: 'qa',
          textVersion: 'v1_personal_text',
          owner: selectedOwner,
          directoryPath: targetCwd,
          configuration: { role: 'developer', model: 'gpt-5-codex' },
          expectedIdentity: otherIdentity,
        }, otherDepCall),
        /business request failed \(404\)|not-found/i,
      )
      await checkpoint.rejects(
        () => otherClient.call({
          action: 'personal-session.fork.prepare',
          sessionId: codexSessionId,
          requestId: 'other-native-attempt-1',
          mode: 'native',
          snapshotId: published.snapshotRef.snapshotId,
          owner: selectedOwner,
          directoryPath: targetCwd,
          configuration: { role: 'developer', model: 'gpt-5-codex' },
          expectedIdentity: otherIdentity,
        }, otherDepCall),
        /business request failed \(404\)|not-found/i,
      )

      const personalGetSelf = await stack.okBusiness<PersonalSessionEntry>('session-management-server', {
        action: 'personal-session.get',
        sessionId: codexSessionId,
      }, owner.accessToken)
      checkpoint.equal(personalGetSelf.ownerId, owner.userId)
      checkpoint.ok(records.some(record => record.name === 'data-access.sync.run.server'))
      checkpoint.ok(records.some(record => record.name === 'data-access.items.query.server'))
      checkpoint.ok(records.some(record => record.name === 'session-management.server.personal-session.get' && record.componentId === 'session-management-server'))
      checkpoint.ok(records.some(record => record.name === 'session-management.server.shared-session.derivation.record' && record.componentId === 'session-management-server'))
    } finally {
      if (savedBundleVersion === undefined) delete globalRef.BUNDLE_VERSION
      else globalRef.BUNDLE_VERSION = savedBundleVersion
      for (const filePath of tempDownloads.values()) {
        try { await rm(filePath, { force: true }) } catch {}
      }
      if (clientContext) await clientContext.context.fiber.dispose()
      if (otherClientContext) await otherClientContext.context.fiber.dispose()
      await stack.close()
    }
  })
})

flowTest('trusted data-platform feed scans and locates legacy and snapshot objects while data-access enforces group sharing, stats and revocation', { category: 'business', timeout: 120_000 }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request',
    componentId: 'teams-business-host',
    terminal: 'ok',
    checkpoints: {
      served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
    },
  })

  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const stack = await createIsolatedStack(checkpoint, {
      withDataAccess: true,
      recordTelemetry: record => records.push(record),
    })

    try {
      const owner = await stack.register('feed-owner')
      const member = await stack.register('feed-member')
      const outsider = await stack.register('feed-outsider')

      await configureGroupAdministrators(stack.business.url, stack.managementToken, [owner.userId])
      const group = await stack.okBusiness<{ id: string }>('team-groups-server', { action: 'create', name: 'Feed Sharing Group' }, owner.accessToken)
      await stack.okBusiness('team-groups-server', { action: 'add-member', groupId: group.id, userId: member.userId }, owner.accessToken)

      const warmup = checkedSyncRunResponse(await stack.okBusiness<SyncRunResponse>('data-access-server', { action: 'sync.run' }, owner.accessToken))
      checkpoint.equal(warmup.ok, true)

      checkpoint.equal((await stack.callBusiness('data-platform-server', { action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 10 }, owner.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('data-platform-server', { action: 'objects.locate', sha256: 'a'.repeat(64) }, owner.accessToken)).status, 403)

      const makeSessionJson = (prompt: string, reply: string, tokens: number) => Buffer.from(JSON.stringify({
        state: {
          total_session_tokens: tokens,
          messages: [
            { role: 'user', contents: [{ type: 'text', text: prompt }] },
            { role: 'assistant', contents: [{ type: 'text', text: reply }] },
          ],
        },
      }), 'utf8')

      const legacy1Bytes = makeSessionJson('Legacy session one prompt', 'Legacy session one reply', 500)
      const legacy1Blob = await stack.uploadLegacyBlob(owner.accessToken, legacy1Bytes, 'session')
      await stack.okBusiness('data-platform-server', {
        action: 'session.put',
        schema: 'session/1.0',
        sessionId: 'legacy-feed-1',
        generation: 0,
        sequence: 1,
        contentHash: legacy1Blob.sha256,
        snapshot: { sha256: legacy1Blob.sha256, size: legacy1Blob.size },
        turns: [],
        meta: { schemaVersion: 1, modelId: 'model-alpha', totalTokens: 500, createdAt: '2026-12-10T01:00:00Z', repositoryIdentities: [] },
      }, owner.accessToken)

      const legacy2Bytes = makeSessionJson('Legacy session two prompt', 'Legacy session two reply', 700)
      const legacy2Blob = await stack.uploadLegacyBlob(owner.accessToken, legacy2Bytes, 'session')
      await stack.okBusiness('data-platform-server', {
        action: 'session.put',
        schema: 'session/1.0',
        sessionId: 'legacy-feed-2',
        generation: 0,
        sequence: 1,
        contentHash: legacy2Blob.sha256,
        snapshot: { sha256: legacy2Blob.sha256, size: legacy2Blob.size },
        turns: [],
        meta: { schemaVersion: 1, modelId: 'model-beta', totalTokens: 700, createdAt: '2026-12-10T02:00:00Z', repositoryIdentities: [] },
      }, owner.accessToken)

      const snapshotBytes = makeSessionJson('Snapshot backed session three', 'Snapshot backed reply three', 900)
      const snapStreamId = `stream-feed-${randomUUID().slice(0, 8)}`
      const snapScope = { kind: 'personal-session' as const, sessionSpaceId: `space-${snapStreamId}` }
      const snapBindingId = `binding-${snapStreamId}`
      const snapPublished = await stack.publishPersonalSnapshot({
        accessToken: owner.accessToken,
        scope: snapScope,
        bindingId: snapBindingId,
        streamId: snapStreamId,
        nativeSessionId: 'snapshot-feed-3',
        adapterId: 'agent-adapter-chrys',
        instanceId: 'dev-feed-1',
        workspaceId: 'ws-feed-1',
        title: 'Snapshot backed session three',
        cwd: stack.root,
        bytes: snapshotBytes,
        format: 'icode-session-json/v1',
        nativeFormat: 'icode-session-json',
        checkpointId: 'cp-feed-3',
        turnCounter: 1,
      })

      checkpoint.deepEqual(await stack.okTrusted('data-platform-server', { action: 'objects.locate', sha256: snapPublished.sha256 }), { found: false })

      await stack.okBusiness('data-platform-server', {
        action: 'session.put',
        schema: 'session/1.0',
        sessionId: 'snapshot-feed-3',
        generation: 0,
        sequence: 1,
        contentHash: snapPublished.sha256,
        snapshot: {
          sha256: snapPublished.sha256,
          size: snapshotBytes.length,
          source: {
            context: { scope: snapScope, bindingId: snapBindingId, scopeRevision: 1 },
            streamId: snapStreamId,
            sourceRevision: 1,
            root: snapPublished.rootRef,
            descriptor: snapPublished.snapshotRef.descriptor,
          },
        },
        turns: [],
        meta: { schemaVersion: 1, modelId: 'model-alpha', totalTokens: 900, createdAt: '2026-12-10T03:00:00Z', repositoryIdentities: [] },
      }, owner.accessToken)

      const memberBytes = makeSessionJson('Member own session prompt', 'Member own session reply', 400)
      const memberBlob = await stack.uploadLegacyBlob(member.accessToken, memberBytes, 'session')
      await stack.okBusiness('data-platform-server', {
        action: 'session.put',
        schema: 'session/1.0',
        sessionId: 'member-feed-4',
        generation: 0,
        sequence: 1,
        contentHash: memberBlob.sha256,
        snapshot: { sha256: memberBlob.sha256, size: memberBlob.size },
        turns: [],
        meta: { schemaVersion: 1, modelId: 'model-gamma', totalTokens: 400, createdAt: '2026-12-10T04:00:00Z', repositoryIdentities: [] },
      }, member.accessToken)

      const scannedIds: string[] = []
      let scanCursor = '1970-01-01T00:00:00Z'
      for (let page = 0; page < 10; page++) {
        const res = await stack.okTrusted<{ changes: Array<{ external_session_id: string }>; nextCursor: string }>('data-platform-server', {
          action: 'sessions.scan',
          cursor: scanCursor,
          limit: 2,
        })
        if (res.changes.length === 0) break
        checkpoint.ok(res.changes.length <= 2)
        checkpoint.ok(res.nextCursor.startsWith('scan:'))
        scannedIds.push(...res.changes.map(row => row.external_session_id))
        scanCursor = res.nextCursor
      }
      checkpoint.deepEqual([...scannedIds].sort(), ['legacy-feed-1', 'legacy-feed-2', 'member-feed-4', 'snapshot-feed-3'])
      checkpoint.equal(new Set(scannedIds).size, 4)

      checkpoint.equal((await stack.callTrusted('data-platform-server', { action: 'sessions.scan', cursor: 'scan:invalid', limit: 2 })).status, 400)
      checkpoint.equal((await stack.callTrusted('data-platform-server', { action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 201 })).status, 400)
      checkpoint.equal((await stack.callTrusted('data-platform-server', { action: 'sessions.scan', cursor: '1970-01-01T00:00:00Z', limit: 10, surprise: true })).status, 400)

      const locatedLegacy = await stack.okTrusted<{
        found: boolean
        sizeBytes: number
        ticket: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] }
      }>('data-platform-server', { action: 'objects.locate', sha256: legacy1Blob.sha256 })
      checkpoint.equal(locatedLegacy.found, true)
      checkpoint.equal(locatedLegacy.sizeBytes, legacy1Bytes.length)
      const legacyDownload = await fetch(locatedLegacy.ticket.url, { method: locatedLegacy.ticket.method, headers: locatedLegacy.ticket.headers })
      checkpoint.ok(locatedLegacy.ticket.successStatuses.includes(legacyDownload.status))
      checkpoint.deepEqual(Buffer.from(await legacyDownload.arrayBuffer()), legacy1Bytes)

      const locatedSnapshot = await stack.okTrusted<{
        found: boolean
        kind: string
        snapshotId: string
        sha256: string
        sizeBytes: number
        root: SessionObjectRef
      }>('data-platform-server', { action: 'objects.locate', sha256: snapPublished.sha256 })
      checkpoint.equal(locatedSnapshot.found, true)
      checkpoint.equal(locatedSnapshot.kind, 'session-snapshot')
      checkpoint.equal(locatedSnapshot.snapshotId, snapPublished.snapshotRef.snapshotId)
      checkpoint.equal(locatedSnapshot.sizeBytes, snapshotBytes.length)

      const locatedChunk = await stack.okTrusted<{
        found: boolean
        kind: string
        ticket: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] }
      }>('data-platform-server', {
        action: 'objects.locate',
        sha256: snapPublished.sha256,
        snapshotId: snapPublished.snapshotRef.snapshotId,
        path: [snapPublished.rootRef.sha256, snapPublished.chunkRef.sha256],
      })
      checkpoint.equal(locatedChunk.found, true)
      checkpoint.equal(locatedChunk.kind, 'session-snapshot-object')
      const chunkDownload = await fetch(locatedChunk.ticket.url, { method: locatedChunk.ticket.method, headers: locatedChunk.ticket.headers })
      checkpoint.ok(locatedChunk.ticket.successStatuses.includes(chunkDownload.status))
      checkpoint.deepEqual(Buffer.from(await chunkDownload.arrayBuffer()), snapshotBytes)

      checkpoint.equal((await stack.callTrusted('data-platform-server', {
        action: 'objects.locate',
        sha256: snapPublished.sha256,
        snapshotId: 'wrong-snapshot-id',
        path: [snapPublished.rootRef.sha256],
      })).status, 409)

      const synced = checkedSyncRunResponse(await stack.okBusiness<SyncRunResponse>('data-access-server', { action: 'sync.run' }, owner.accessToken))
      checkpoint.equal(synced.ok, true)

      await waitForProjection(async () => {
        const ownerStats = checkedStatsQueryResponse(await stack.okBusiness<StatsQueryResponse>('data-access-server', {
          action: 'stats.query',
          product: 'agent-session',
          messages: true,
        }, owner.accessToken))
        const memberStats = checkedStatsQueryResponse(await stack.okBusiness<StatsQueryResponse>('data-access-server', {
          action: 'stats.query',
          product: 'agent-session',
          messages: true,
        }, member.accessToken))
        return (ownerStats.messages?.enriched_records ?? 0) + (memberStats.messages?.enriched_records ?? 0)
      }, 4, 'all 4 reported sessions must be projected and enriched')

      const memberBeforeShare = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
      }, member.accessToken))
      checkpoint.deepEqual(memberBeforeShare.items.map(item => item.session_id), ['sess_dp_member-feed-4'])
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'items.get', product: 'agent-session', key: 'sess_dp_legacy-feed-1' }, member.accessToken)).status, 404)

      const outsiderBeforeShare = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
      }, outsider.accessToken))
      checkpoint.deepEqual(outsiderBeforeShare.items, [])
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'items.query', product: 'agent-session', group_ids: [group.id] }, outsider.accessToken)).status, 404)
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'items.get', product: 'agent-session', key: 'sess_dp_legacy-feed-1' }, outsider.accessToken)).status, 404)
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'sharing.set', group_id: group.id, enabled: true }, member.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'sharing.set', group_id: group.id, enabled: true }, outsider.accessToken)).status, 403)

      const enabled = await stack.okBusiness<SharingSetResponse>('data-access-server', {
        action: 'sharing.set',
        group_id: group.id,
        enabled: true,
      }, owner.accessToken)
      checkpoint.equal(enabled.sharing, true)

      const memberAfterShare = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
      }, member.accessToken))
      checkpoint.deepEqual(
        memberAfterShare.items.map(item => item.session_id).sort(),
        ['sess_dp_legacy-feed-1', 'sess_dp_legacy-feed-2', 'sess_dp_member-feed-4', 'sess_dp_snapshot-feed-3'],
      )

      const memberMineOnly = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
        mine: true,
      }, member.accessToken))
      checkpoint.deepEqual(memberMineOnly.items.map(item => item.session_id), ['sess_dp_member-feed-4'])

      const sharedSnapItem = checkedRecordGetResponse(await stack.okBusiness<RecordGetResponse>('data-access-server', {
        action: 'items.get',
        product: 'agent-session',
        key: 'sess_dp_snapshot-feed-3',
      }, member.accessToken))
      const sharedSnapObj = await stack.okBusiness<ObjectGetResponse>('data-access-server', {
        action: 'objects.get',
        object_id: sharedSnapItem.object.ref,
      }, member.accessToken)
      checkpoint.equal(sharedSnapObj.sha256, snapPublished.sha256)
      checkpoint.deepEqual(sharedSnapObj.content, JSON.parse(snapshotBytes.toString()))

      const sharedStats = await observed.run(async () => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          authorization: `Bearer ${member.accessToken}`,
        }
        traceHeaders(headers)
        const response = await fetch(`${stack.business.url}/business/data-access-server/call`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            input: {
              action: 'stats.query',
              product: 'agent-session',
              dimensions: ['model', 'user'],
              messages: true,
            },
          }),
        })
        checkpoint.equal(response.status, 200)
        return checkedStatsQueryResponse(await response.json())
      })
      checkpoint.equal(sharedStats.records, 4)
      checkpoint.equal(sharedStats.objects, 4)
      checkpoint.equal(sharedStats.users, 2)
      checkpoint.equal(sharedStats.messages?.enriched_records, 4)
      checkpoint.equal(sharedStats.messages?.total, 8)
      checkpoint.equal(sharedStats.by_dimension?.user?.length, 2)
      checkpoint.ok((sharedStats.by_dimension?.model ?? []).some(bucket => bucket.value === 'model-alpha' && bucket.records === 2))

      const outsiderStats = checkedStatsQueryResponse(await stack.okBusiness<StatsQueryResponse>('data-access-server', {
        action: 'stats.query',
        product: 'agent-session',
      }, outsider.accessToken))
      checkpoint.equal(outsiderStats.records, 0)
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'objects.get', object_id: sharedSnapItem.object.ref }, outsider.accessToken)).status, 404)

      const revoked = await stack.okBusiness<SharingSetResponse>('data-access-server', {
        action: 'sharing.set',
        group_id: group.id,
        enabled: false,
      }, owner.accessToken)
      checkpoint.equal(revoked.sharing, false)

      const memberAfterRevoke = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
      }, member.accessToken))
      checkpoint.deepEqual(memberAfterRevoke.items.map(item => item.session_id), ['sess_dp_member-feed-4'])
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'items.get', product: 'agent-session', key: 'sess_dp_snapshot-feed-3' }, member.accessToken)).status, 404)
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'objects.get', object_id: sharedSnapItem.object.ref }, member.accessToken)).status, 404)

      const memberStatsAfterRevoke = checkedStatsQueryResponse(await stack.okBusiness<StatsQueryResponse>('data-access-server', {
        action: 'stats.query',
        product: 'agent-session',
      }, member.accessToken))
      checkpoint.equal(memberStatsAfterRevoke.records, 1)
      checkpoint.equal(memberStatsAfterRevoke.users, 1)

      const memberGroupScopedAfterRevoke = checkedItemsQueryResponse(await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
        action: 'items.query',
        product: 'agent-session',
        group_ids: [group.id],
      }, member.accessToken))
      checkpoint.deepEqual(memberGroupScopedAfterRevoke.items, [])
      checkpoint.equal((await stack.callBusiness('data-access-server', { action: 'items.get', product: 'agent-session', key: 'sess_dp_member-feed-4' }, owner.accessToken)).status, 404)
    } finally {
      await stack.close()
    }
  })
})

flowTest('internal session-data API enforces peer allowlist, schema validation, ticket integrity, pagination, events and group visibility bounds', { category: 'business', timeout: 120_000 }, async flow => {
  const records: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => records, {
    name: 'service.http.request',
    componentId: 'teams-business-host',
    terminal: 'ok',
    checkpoints: {
      served: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
    },
  })

  await observed.checkpoint('served', async (checkpoint: Assertions) => {
    const stack = await createIsolatedStack(checkpoint, {
      withDataAccess: true,
      internalCallers: 'allowlisted-consumer',
      extraConsumers: [
        { componentId: 'allowlisted-consumer', actions: INTERNAL_ACTIONS },
        { componentId: 'unlisted-consumer', actions: INTERNAL_ACTIONS },
      ],
      recordTelemetry: record => records.push(record),
    })

    try {
      const owner = await stack.register('int-owner')
      const member = await stack.register('int-member')
      const outsider = await stack.register('int-outsider')

      await configureGroupAdministrators(stack.business.url, stack.managementToken, [owner.userId])
      const group = await stack.okBusiness<{ id: string }>('team-groups-server', { action: 'create', name: 'Internal Data Group' }, owner.accessToken)
      await stack.okBusiness('team-groups-server', { action: 'add-member', groupId: group.id, userId: member.userId }, owner.accessToken)

      const repoA = sha256Hex('github.com/org/repo-alpha')
      const repoB = sha256Hex('github.com/org/repo-beta')

      const ingest = async (params: {
        sessionId: string
        accessToken: string
        modelId: string
        modelProvider: string
        agentProfile: string
        repoHash: string
        createdAt: string
      }) => {
        const bytes = Buffer.from(JSON.stringify({
          state: { messages: [{ role: 'user', contents: [{ type: 'text', text: `session body ${params.sessionId}` }] }] },
        }), 'utf8')
        const blob = await stack.uploadLegacyBlob(params.accessToken, bytes, 'session')
        await stack.okBusiness('data-platform-server', {
          action: 'session.put',
          schema: 'session/1.0',
          sessionId: params.sessionId,
          generation: 0,
          sequence: 1,
          contentHash: blob.sha256,
          snapshot: { sha256: blob.sha256, size: blob.size },
          turns: [],
          meta: {
            schemaVersion: 1,
            modelId: params.modelId,
            modelProvider: params.modelProvider,
            agentProfile: params.agentProfile,
            createdAt: params.createdAt,
            repositoryIdentities: [params.repoHash],
          },
        }, params.accessToken)
        return { bytes, sha256: blob.sha256 }
      }

      const ownerS1 = await ingest({
        sessionId: 'int-owner-1',
        accessToken: owner.accessToken,
        modelId: 'gpt-5-codex',
        modelProvider: 'openai',
        agentProfile: 'codex-cli',
        repoHash: repoA,
        createdAt: '2026-12-15T01:00:00Z',
      })
      await ingest({
        sessionId: 'int-owner-2',
        accessToken: owner.accessToken,
        modelId: 'claude-sonnet',
        modelProvider: 'anthropic',
        agentProfile: 'icode-default',
        repoHash: repoB,
        createdAt: '2026-12-15T02:00:00Z',
      })
      const memberS1 = await ingest({
        sessionId: 'int-member-1',
        accessToken: member.accessToken,
        modelId: 'gpt-5-codex',
        modelProvider: 'openai',
        agentProfile: 'codex-cli',
        repoHash: repoA,
        createdAt: '2026-12-15T03:00:00Z',
      })
      const outsiderS1 = await ingest({
        sessionId: 'int-outsider-1',
        accessToken: outsider.accessToken,
        modelId: 'gpt-5-codex',
        modelProvider: 'openai',
        agentProfile: 'codex-cli',
        repoHash: repoA,
        createdAt: '2026-12-15T04:00:00Z',
      })

      const rawEventBatch = Buffer.from([
        JSON.stringify({ schema_version: 1, event_id: 'ev-1', sequence: 1, event_type: 'turn.started', turn_id: 't-1', occurred_at: '2026-12-15T01:00:01Z' }),
        JSON.stringify({ schema_version: 1, event_id: 'ev-2', sequence: 2, event_type: 'tool.called', turn_id: 't-1', occurred_at: '2026-12-15T01:00:02Z' }),
        JSON.stringify({ schema_version: 1, event_id: 'ev-3', sequence: 3, event_type: 'turn.finished', turn_id: 't-1', occurred_at: '2026-12-15T01:00:03Z' }),
        '',
      ].join('\n'), 'utf8')
      const eventBatchBlob = await stack.uploadLegacyBlob(owner.accessToken, rawEventBatch, 'eventBatch')
      const batchId = 'int-owner-1:0:1-3'
      await stack.okBusiness('data-platform-server', {
        action: 'eventBatch.put',
        schema: 'event-batch/1.0',
        sessionId: 'int-owner-1',
        generation: 0,
        batchId,
        sequence: 3,
        firstSequence: 1,
        lastSequence: 3,
        eventCount: 3,
        unparsedCount: 0,
        gapCount: 0,
        completeness: 'complete',
        payloadSha256: eventBatchBlob.sha256,
        payloadSize: eventBatchBlob.size,
        events: [
          { eventId: 'ev-1', sequence: 1, eventType: 'turn.started', turnId: 't-1', occurredAt: '2026-12-15T01:00:01Z' },
          { eventId: 'ev-2', sequence: 2, eventType: 'tool.called', turnId: 't-1', occurredAt: '2026-12-15T01:00:02Z' },
          { eventId: 'ev-3', sequence: 3, eventType: 'turn.finished', turnId: 't-1', occurredAt: '2026-12-15T01:00:03Z' },
        ],
      }, owner.accessToken)

      const indexReq = (overrides: Record<string, unknown> = {}) => ({
        action: 'internal.session-data.index',
        schema: 'internal-session-index/1.0',
        ...overrides,
      })
      const contentReq = (items: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) => ({
        action: 'internal.session-data.content',
        schema: 'internal-session-content/1.0',
        items,
        ...overrides,
      })
      const eventsReq = (overrides: Record<string, unknown> = {}) => ({
        action: 'internal.session-data.events',
        schema: 'internal-session-events/1.0',
        sessionId: 'int-owner-1',
        ...overrides,
      })
      const eventContentReq = (items: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) => ({
        action: 'internal.session-data.events.content',
        schema: 'internal-session-event-content/1.0',
        sessionId: 'int-owner-1',
        items,
        ...overrides,
      })

      for (const payload of [
        indexReq(),
        contentReq([{ sessionId: 'int-owner-1', sha256: ownerS1.sha256 }]),
        eventsReq(),
        eventContentReq([{ batchId, sha256: eventBatchBlob.sha256 }]),
      ]) {
        checkpoint.equal((await stack.callBusiness('data-platform-server', payload, owner.accessToken)).status, 400)
        checkpoint.equal((await stack.callBusiness('data-access-server', payload, owner.accessToken)).status, 403)
        checkpoint.equal((await stack.callBusiness('unlisted-consumer', payload, owner.accessToken)).status, 403)
        checkpoint.equal((await stack.callBusiness('allowlisted-consumer', payload)).status, 401)
      }

      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ unknownField: 1 }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ filters: { unknownFilter: 'x' } }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ schema: 'internal-session-index/2.0' }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ scope: { kind: 'self', groupId: group.id } }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', contentReq([{ sessionId: 'int-owner-1', sha256: ownerS1.sha256 }], { extra: true }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', contentReq([{ sessionId: 'int-owner-1', sha256: ownerS1.sha256 }], { schema: 'internal-session-content/9.0' }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', contentReq([{ sessionId: 'int-owner-1', sha256: 'not-a-sha' }]), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventsReq({ extraField: true }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventsReq({ schema: 'internal-session-events/9.0' }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventsReq({ fromSequence: 3, toSequence: 1 }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventContentReq([{ batchId, sha256: eventBatchBlob.sha256 }], { extraField: true }), owner.accessToken)).status, 400)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventContentReq([{ batchId, sha256: eventBatchBlob.sha256 }], { schema: 'internal-session-event-content/9.0' }), owner.accessToken)).status, 400)

      const groupIndex = await observed.run(async () => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          authorization: `Bearer ${owner.accessToken}`,
        }
        traceHeaders(headers)
        const response = await fetch(`${stack.business.url}/business/allowlisted-consumer/call`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ input: indexReq({ scope: { kind: 'group-members', groupId: group.id } }) }),
        })
        checkpoint.equal(response.status, 200)
        return (await response.json()) as {
          authorization: { basis: string; groupRole: string }
          items: Array<{ sessionId: string; userId: string; content: { available: boolean; sha256: string } }>
          page: { hasMore: boolean }
        }
      })
      checkpoint.equal(groupIndex.authorization.basis, 'group-admin')
      checkpoint.equal(groupIndex.authorization.groupRole, 'owner')
      checkpoint.deepEqual(groupIndex.items.map(item => item.sessionId).sort(), ['int-member-1', 'int-owner-1', 'int-owner-2'])
      checkpoint.equal(groupIndex.items.some(item => item.sessionId === 'int-outsider-1'), false)
      checkpoint.ok(groupIndex.items.every(item => item.content.available))

      const filteredIndex = await stack.okBusiness<{ items: Array<{ sessionId: string }> }>('allowlisted-consumer', indexReq({
        filters: { modelId: 'gpt-5-codex', modelProvider: 'openai', agentProfile: 'codex-cli', repositoryIdentity: repoA },
      }), owner.accessToken)
      checkpoint.deepEqual(filteredIndex.items.map(item => item.sessionId), ['int-owner-1'])

      const pagedIds: string[] = []
      let indexCursor: string | undefined
      let firstCursor: string | undefined
      for (let step = 0; step < 5; step++) {
        const page = await stack.okBusiness<{ items: Array<{ sessionId: string }>; page: { hasMore: boolean; nextCursor?: string } }>(
          'allowlisted-consumer',
          indexReq({ scope: { kind: 'group-members', groupId: group.id }, limit: 1, ...(indexCursor ? { cursor: indexCursor } : {}) }),
          owner.accessToken,
        )
        checkpoint.equal(page.items.length, 1)
        pagedIds.push(page.items[0]!.sessionId)
        if (!firstCursor && page.page.nextCursor) firstCursor = page.page.nextCursor
        if (!page.page.hasMore) break
        indexCursor = page.page.nextCursor
      }
      checkpoint.deepEqual([...pagedIds].sort(), ['int-member-1', 'int-owner-1', 'int-owner-2'])
      checkpoint.equal(new Set(pagedIds).size, 3)
      checkpoint.ok(firstCursor)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ scope: { kind: 'group-members', groupId: group.id }, limit: 2, cursor: firstCursor }), owner.accessToken)).status, 409)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ cursor: 'v1.bad-cursor' }), owner.accessToken)).status, 400)

      const usersScoped = await stack.okBusiness<{ items: Array<{ sessionId: string }> }>('allowlisted-consumer', indexReq({
        scope: { kind: 'users', groupId: group.id, userIds: [member.userId] },
      }), owner.accessToken)
      checkpoint.deepEqual(usersScoped.items.map(item => item.sessionId), ['int-member-1'])
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ scope: { kind: 'users', groupId: group.id, userIds: [outsider.userId] } }), owner.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ scope: { kind: 'group-members', groupId: group.id } }), member.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', indexReq({ scope: { kind: 'group-members', groupId: group.id } }), outsider.accessToken)).status, 404)

      const contentRes = await stack.okBusiness<{
        items: Array<{
          sessionId: string
          status: string
          sensitive?: boolean
          handling?: string
          current?: { sha256: string }
          ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } & Record<string, unknown>
        }>
      }>('allowlisted-consumer', contentReq([
        { sessionId: 'int-owner-1', sha256: ownerS1.sha256, generation: 0 },
        { sessionId: 'int-owner-1', sha256: '0'.repeat(64), generation: 0 },
        { sessionId: 'int-member-1', sha256: memberS1.sha256, groupId: group.id },
        { sessionId: 'int-outsider-1', sha256: outsiderS1.sha256, groupId: group.id },
        { sessionId: 'no-such-session', sha256: ownerS1.sha256 },
      ]), owner.accessToken)
      checkpoint.equal(contentRes.items[0]!.status, 'ticket')
      checkpoint.equal(contentRes.items[0]!.sensitive, true)
      checkpoint.equal(contentRes.items[0]!.handling, 'in-process-only')
      checkpoint.equal(Object.hasOwn(contentRes.items[0]!.ticket!, 'key'), false)
      const dlOwner = await fetch(contentRes.items[0]!.ticket!.url, {
        method: contentRes.items[0]!.ticket!.method,
        headers: contentRes.items[0]!.ticket!.headers,
      })
      checkpoint.ok(contentRes.items[0]!.ticket!.successStatuses.includes(dlOwner.status))
      checkpoint.deepEqual(Buffer.from(await dlOwner.arrayBuffer()), ownerS1.bytes)

      const tamperTicketAccess = (rawUrl: string): string => {
        const parsed = new URL(rawUrl)
        const access = parsed.searchParams.get('access')
        checkpoint.ok(access && access.includes('.'), 'fs object storage ticket must carry signed access token')
        const [payload, sig] = access!.split('.')
        const flipped = `${sig!.slice(0, -1)}${sig!.endsWith('A') ? 'B' : 'A'}`
        parsed.searchParams.set('access', `${payload}.${flipped}`)
        return parsed.toString()
      }

      const forgedRes = await fetch(tamperTicketAccess(contentRes.items[0]!.ticket!.url), {
        method: contentRes.items[0]!.ticket!.method,
        headers: contentRes.items[0]!.ticket!.headers,
      })
      checkpoint.equal(forgedRes.status, 403)
      await forgedRes.body?.cancel()

      const wrongStoreUrl = new URL(contentRes.items[0]!.ticket!.url)
      wrongStoreUrl.searchParams.set('store', 'forged-store')
      const wrongStoreRes = await fetch(wrongStoreUrl.toString(), {
        method: contentRes.items[0]!.ticket!.method,
        headers: contentRes.items[0]!.ticket!.headers,
      })
      checkpoint.equal(wrongStoreRes.status, 403)
      await wrongStoreRes.body?.cancel()

      checkpoint.equal(contentRes.items[1]!.status, 'content_changed')
      checkpoint.equal(contentRes.items[1]!.current?.sha256, ownerS1.sha256)
      checkpoint.equal(contentRes.items[2]!.status, 'ticket')
      const dlMember = await fetch(contentRes.items[2]!.ticket!.url, {
        method: contentRes.items[2]!.ticket!.method,
        headers: contentRes.items[2]!.ticket!.headers,
      })
      checkpoint.ok(contentRes.items[2]!.ticket!.successStatuses.includes(dlMember.status))
      checkpoint.deepEqual(Buffer.from(await dlMember.arrayBuffer()), memberS1.bytes)
      checkpoint.equal(contentRes.items[3]!.status, 'not_found')
      checkpoint.equal(contentRes.items[4]!.status, 'not_found')

      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', contentReq([{ sessionId: 'int-member-1', sha256: memberS1.sha256 }]), owner.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', contentReq([{ sessionId: 'int-owner-1', sha256: ownerS1.sha256 }]), member.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', contentReq([{ sessionId: 'int-owner-1', sha256: ownerS1.sha256, groupId: group.id }]), member.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', contentReq([{ sessionId: 'int-owner-1', sha256: ownerS1.sha256, groupId: group.id }]), outsider.accessToken)).status, 404)

      const eventsPage1 = await stack.okBusiness<{
        stream: { coverage: { present: boolean; eventCount: number; state: string } }
        events: Array<{ sequence: number; eventType: string; batchId: string }>
        batchRefs: Array<{ batchId: string; payload: { sha256: string; sizeBytes: number } }>
        page: { hasMore: boolean; nextCursor?: string }
      }>('allowlisted-consumer', eventsReq({ limit: 2 }), owner.accessToken)
      checkpoint.equal(eventsPage1.stream.coverage.present, true)
      checkpoint.equal(eventsPage1.stream.coverage.eventCount, 3)
      checkpoint.equal(eventsPage1.stream.coverage.state, 'complete')
      checkpoint.deepEqual(eventsPage1.events.map(e => e.sequence), [1, 2])
      checkpoint.equal(eventsPage1.page.hasMore, true)
      checkpoint.ok(eventsPage1.page.nextCursor)
      checkpoint.equal(eventsPage1.batchRefs[0]!.payload.sha256, eventBatchBlob.sha256)

      const eventsPage2 = await stack.okBusiness<{
        events: Array<{ sequence: number; eventType: string }>
        page: { hasMore: boolean }
      }>('allowlisted-consumer', eventsReq({ limit: 2, cursor: eventsPage1.page.nextCursor }), owner.accessToken)
      checkpoint.deepEqual(eventsPage2.events.map(e => e.sequence), [3])
      checkpoint.equal(eventsPage2.page.hasMore, false)

      const filteredEvents = await stack.okBusiness<{ events: Array<{ sequence: number; eventType: string }> }>(
        'allowlisted-consumer',
        eventsReq({ eventTypes: ['tool.called'] }),
        owner.accessToken,
      )
      checkpoint.deepEqual(filteredEvents.events.map(e => [e.sequence, e.eventType]), [[2, 'tool.called']])

      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventsReq(), member.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventsReq({ groupId: group.id }), member.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventsReq({ sessionId: 'int-outsider-1', groupId: group.id }), owner.accessToken)).status, 404)

      const eventContentRes = await stack.okBusiness<{
        items: Array<{
          batchId: string
          status: string
          ticket?: { url: string; method: string; headers: Record<string, string>; successStatuses: number[] } & Record<string, unknown>
        }>
      }>('allowlisted-consumer', eventContentReq([
        { batchId, sha256: eventBatchBlob.sha256, generation: 0 },
        { batchId, sha256: '1'.repeat(64), generation: 0 },
        { batchId: 'missing-batch', sha256: eventBatchBlob.sha256 },
      ]), owner.accessToken)
      checkpoint.equal(eventContentRes.items[0]!.status, 'ticket')
      checkpoint.equal(Object.hasOwn(eventContentRes.items[0]!.ticket!, 'key'), false)
      const dlEvents = await fetch(eventContentRes.items[0]!.ticket!.url, {
        method: eventContentRes.items[0]!.ticket!.method,
        headers: eventContentRes.items[0]!.ticket!.headers,
      })
      checkpoint.ok(eventContentRes.items[0]!.ticket!.successStatuses.includes(dlEvents.status))
      checkpoint.deepEqual(Buffer.from(await dlEvents.arrayBuffer()), rawEventBatch)
      checkpoint.equal(eventContentRes.items[1]!.status, 'content_changed')
      checkpoint.equal(eventContentRes.items[2]!.status, 'not_found')

      const forgedEventsRes = await fetch(tamperTicketAccess(eventContentRes.items[0]!.ticket!.url), {
        method: eventContentRes.items[0]!.ticket!.method,
        headers: eventContentRes.items[0]!.ticket!.headers,
      })
      checkpoint.equal(forgedEventsRes.status, 403)
      await forgedEventsRes.body?.cancel()

      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventContentReq([{ batchId, sha256: eventBatchBlob.sha256 }]), member.accessToken)).status, 403)
      checkpoint.equal((await stack.callBusiness('allowlisted-consumer', eventContentReq([{ batchId, sha256: eventBatchBlob.sha256 }], { sessionId: 'int-outsider-1', groupId: group.id }), owner.accessToken)).status, 404)
      checkpoint.ok(records.some(record => record.name === 'data-access.internal.session-data.index.server' && record.componentId === 'data-access-server'))
    } finally {
      await stack.close()
    }
  })
})
