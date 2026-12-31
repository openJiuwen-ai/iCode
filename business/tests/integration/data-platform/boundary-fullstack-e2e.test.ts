// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sessionText } from '../../support/data-platform/shared-session-fixture.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSourceClientLauncher } from '../../../../engineering/development/local-credential.js'
import { uiApiPlatformComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import {
  assertLocatorAttribute,
  assertLocatorCount,
  assertLocatorDisabled,
  assertLocatorEnabled,
  assertLocatorTextContains,
  assertLocatorVisible,
  launchTestBrowser,
} from '../../../../engineering/testing/browser.js'
import { currentClientPlatformApis, installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators } from '../../../../engineering/testing/service-pg.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import { SUPPORTED_UI_API_VERSIONS, UI_BUNDLE_UPLOAD_API_VERSION, UI_DISCOVERY_API_VERSION } from '../../../../framework/client/ui/src/contracts/ui.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { type ServerComponentId, type ClientComponentId, packClientCached } from '../../support/data-platform/boundary-components.js'
import { applyServerComponents, closeBoundaryResources, createIsolatedDatabase, saveEnv, objectBindings } from '../../support/data-platform/boundary-host.js'
import { sha256Hex, REPOSITORY_HOST, REPOSITORY_PATH, REPOSITORY_KEY, startStubCodeHub, initTempGitRepository } from '../../support/data-platform/boundary-repository.js'
import { type SnapshotUploads, snapshotUploads } from '../../support/data-platform/boundary-snapshots.js'
import type { AttributionDetailResult } from '../../../domain/code-attribution/src/contract.js'
import type { ItemsQueryResponse, SyncRunResponse } from '../../../domain/data-access/src/contract.js'
import type { ConsentState } from '../../../domain/data-platform/src/contract.js'
import type { BusinessSession } from '../../../foundation/account-access/src/contract.js'
import { dataAccessTestKeys, waitForProjection } from '../../support/data-access/harness.js'

async function closeGateway(gateway: ReturnType<typeof startUiServer> | undefined): Promise<void> {
  if (!gateway) return
  gateway.emit('icode-drain')
  gateway.closeAllConnections()
  await new Promise<void>(resolve => gateway.close(() => resolve()))
  await gateway.waitForRequests()
  await gateway.closeTrace()
}

interface FullStackOptions {
  prefix: string
  serverComponents: readonly ServerComponentId[]
  clientComponents: readonly ClientComponentId[]
  objectStorageComponents: readonly ServerComponentId[]
  pluginSecrets?: Record<string, Record<string, string>>
  withDataAccessEnv?: boolean
  recordTelemetry: (record: TelemetryRecord) => void
}

interface FullStackHarness extends SnapshotUploads {
  root: string
  coreDataDir: string
  business: Awaited<ReturnType<typeof createBusinessHost>>
  core: Awaited<ReturnType<typeof startCore>>
  gateway: ReturnType<typeof startUiServer>
  baseUrl: string
  managementToken: string
  callToken: string
  credential: string
  coreHeaders: Record<string, string>
  callBusiness: (componentId: string, input: unknown, accessToken?: string, injectTrace?: boolean) => Promise<{ status: number; body: Record<string, unknown> }>
  okBusiness: <T = Record<string, unknown>>(componentId: string, input: unknown, accessToken?: string, injectTrace?: boolean) => Promise<T>
  callCore: (bundleId: string, input: unknown) => Promise<{ status: number; body: Record<string, unknown> }>
  okCore: <T = Record<string, unknown>>(bundleId: string, input: unknown) => Promise<T>
  registerServiceAccount: (username: string, displayName: string) => Promise<BusinessSession>
  registerAndLoginOwner: (username: string, displayName: string) => Promise<BusinessSession>
  close: () => Promise<void>
}

const ISOLATED_ENV_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'CLAUDE_CODEX_HOME',
  'ICODE_LOCAL_CREDENTIAL',
  'ICODE_DATA_PLATFORM_TRUSTED_SUBJECT',
  'ICODE_DATA_PLATFORM_INTERNAL_CALLERS',
  'ICODE_DATA_ACCESS_DP_SERVER_URL',
  'ICODE_DATA_ACCESS_DP_CALL_TOKEN',
  'ICODE_BUSINESS_PORT',
  'ICODE_BUSINESS_CALL_TOKEN',
  'ICODE_DATA_ACCESS_SYNC_INTERVAL_MS',
  'ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS',
  'ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS',
] as const

async function bootFullStack(a: Assertions, options: FullStackOptions): Promise<FullStackHarness> {
  const root = await mkdtemp(join(realpathSync(tmpdir()), `dp-fs-${options.prefix}-`))
  const homeDir = join(root, 'home')
  const coreDataDir = join(root, 'core')
  await Promise.all([
    mkdir(join(homeDir, '.config'), { recursive: true }),
    mkdir(join(homeDir, '.codex', 'adapter'), { recursive: true }),
    mkdir(coreDataDir, { recursive: true }),
  ])
  const envBackup = saveEnv(ISOLATED_ENV_KEYS)
  const db = await createIsolatedDatabase()
  const managementToken = `mgmt-${randomUUID()}`
  const callToken = `call-${randomUUID()}`
  const credential = `cred-${randomBytes(16).toString('hex')}`
  const coreHeaders = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }

  let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined

  const cleanup = () => closeBoundaryResources(
    () => closeGateway(gateway), () => core?.close(), () => business?.close(), () => db.drop(),
    envBackup.restore, () => rm(root, { recursive: true, force: true }),
  )

  try {
    for (const key of ISOLATED_ENV_KEYS) delete process.env[key]
    process.env.HOME = homeDir
    process.env.XDG_CONFIG_HOME = join(homeDir, '.config')
    process.env.CODEX_HOME = join(homeDir, '.codex')
    process.env.CLAUDE_CODEX_HOME = join(homeDir, '.codex', 'adapter')
    process.env.ICODE_LOCAL_CREDENTIAL = credential

    if (options.withDataAccessEnv) {
      process.env.ICODE_DATA_ACCESS_SYNC_INTERVAL_MS = '60000'
      process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '50'
      process.env.ICODE_DATA_ACCESS_ENRICH_INTERVAL_MS = '50'
    }

    business = await createBusinessHost({
      dataDir: join(root, 'service'),
      publicKey: dataAccessTestKeys.publicKey,
      token: managementToken,
      callToken,
      authorizerComponentId: 'account-access-server',
      pg: { url: db.pgUrl, maxConnections: 8 },
      recordTelemetry: options.recordTelemetry,
      ...(options.pluginSecrets ? { pluginSecrets: options.pluginSecrets } : {}),
      objectStorage: {
        schemaVersion: 1,
        stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: `${options.prefix}/` } },
        bindings: objectBindings(options.objectStorageComponents),
      },
    })

    if (options.withDataAccessEnv) {
      process.env.ICODE_DATA_ACCESS_DP_SERVER_URL = `${business.url}/components/data-platform-server/call`
      process.env.ICODE_DATA_ACCESS_DP_CALL_TOKEN = callToken
      process.env.ICODE_BUSINESS_CALL_TOKEN = callToken
      process.env.ICODE_BUSINESS_PORT = new URL(business.url).port
    }

    await applyServerComponents(business.url, managementToken, options.serverComponents, a)

    await installClientPlatformFixture(coreDataDir, {}, currentClientPlatformApis)
    core = await startCore({
      credential,
      dataDir: coreDataDir,
      businessUrl: business.url,
      recordTelemetry: options.recordTelemetry,
      sourceLauncher: await writeSourceClientLauncher(join(root, 'source-cli'), 'http://127.0.0.1:1'),
      sourceUiHostCapabilities: () => uiApiPlatformComponentIds.map(componentId => ({
        componentId,
        version: '0.0.0-dev',
        hostApi: 'component-v1',
        supportedUiApis: componentId === 'client-cli'
          ? [UI_DISCOVERY_API_VERSION]
          : componentId === 'client-web-gateway'
            ? [UI_BUNDLE_UPLOAD_API_VERSION]
            : [...SUPPORTED_UI_API_VERSIONS],
      })),
    })

    for (const componentId of options.clientComponents) {
      const packed = await packClientCached(componentId)
      const artifact = { manifest: { ...packed.manifest, sourceKind: 'teams' as const }, files: packed.files }
      const directory = join(root, `bundle-${componentId}`)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
      await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(directory, name), content)))
      const response: Response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, {
        method: 'POST',
        headers: coreHeaders,
        body: JSON.stringify({ manifest: artifact.manifest, artifactPath: directory }),
      })
      a.equal(response.status, 200, `${componentId}: ${await response.text()}`)
    }

    gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, {
      dataDir: coreDataDir,
      daemonUrl: `http://127.0.0.1:${core.port}`,
      recordTelemetry: options.recordTelemetry,
    })
    await once(gateway, 'listening')
    const baseUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`

    const callBusiness: FullStackHarness['callBusiness'] = async (componentId, input, accessToken, injectTrace = false) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      }
      if (injectTrace) traceHeaders(headers)
      const response = await fetch(`${business!.url}/business/${componentId}/call`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input }),
      })
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      return { status: response.status, body }
    }

    const okBusiness: FullStackHarness['okBusiness'] = async <T = Record<string, unknown>>(
      componentId: string,
      input: unknown,
      accessToken?: string,
      injectTrace = false,
    ): Promise<T> => {
      const result = await callBusiness(componentId, input, accessToken, injectTrace)
      a.equal(result.status, 200, `${componentId} (${result.status}): ${JSON.stringify(result.body)}`)
      return result.body as T
    }

    const callCore: FullStackHarness['callCore'] = async (bundleId, input) => {
      const response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${bundleId}/call`, {
        method: 'POST',
        headers: coreHeaders,
        body: JSON.stringify(input),
      })
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      return { status: response.status, body }
    }

    const okCore: FullStackHarness['okCore'] = async <T = Record<string, unknown>>(bundleId: string, input: unknown): Promise<T> => {
      const result = await callCore(bundleId, input)
      a.equal(result.status, 200, `${bundleId} (${result.status}): ${JSON.stringify(result.body)}`)
      return result.body as T
    }

    const registerServiceAccount = async (username: string, displayName: string): Promise<BusinessSession> => {
      const session = await okBusiness<BusinessSession>('account-access-server', {
        action: 'register',
        username,
        password: `${username}-pass-123`,
      })
      await okBusiness('account-access-server', {
        action: 'profile-confirm',
        displayName,
        department: '研发平台',
      }, session.accessToken)
      return session
    }

    const registerAndLoginOwner = async (username: string, displayName: string): Promise<BusinessSession> => {
      const password = `${username}-pass-123`
      await okCore('account-access', { action: 'register', username, password })
      await okCore('account-access', { action: 'login', username, password })
      await okCore('account-access', { action: 'profile-confirm', displayName, department: '研发平台' })
      return await okBusiness<BusinessSession>('account-access-server', { action: 'login', username, password })
    }

    return {
      root,
      coreDataDir,
      business,
      core,
      gateway,
      baseUrl,
      managementToken,
      callToken,
      credential,
      coreHeaders,
      callBusiness,
      okBusiness,
      callCore,
      okCore,
      registerServiceAccount,
      registerAndLoginOwner,
      ...snapshotUploads(a, business.url, okBusiness),
      close: cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

flowTest(
  'L2 fullstack E2E: browser through Gateway, Core and BusinessHost covers personal capture, records, continue modal, sync tab, settings and team sharing',
  { category: 'business', timeout: 180_000 },
  async flow => {
    const records: TelemetryRecord[] = []
    const observed = bindObservedOperation(flow, () => records, {
      name: 'core.bundle_call',
      componentId: 'client-core',
      terminal: 'ok',
      checkpoints: {
        verified: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
      },
    })

    await observed.checkpoint('verified', async (a: Assertions) => {
      const browser = await launchTestBrowser()
      let stack: FullStackHarness | undefined
      try {
        stack = await bootFullStack(a, {
          prefix: 'personal',
          serverComponents: [
            'account-access-server',
            'team-groups-server',
            'project-management-server',
            'data-platform-server',
            'session-management-server',
            'data-access-server',
          ],
          clientComponents: [
            'account-access',
            'team-groups',
            'project-management',
            'hook-management',
            'agent-execution',
            'agent-management',
            'data-platform',
            'session-management',
            'data-access',
          ],
          objectStorageComponents: ['account-access-server', 'data-platform-server'],
          withDataAccessEnv: true,
          recordTelemetry: record => records.push(record),
        })

        const owner = await stack.registerAndLoginOwner('fs-personal-owner', '全栈测试主账号')
        const member = await stack.registerServiceAccount('fs-personal-member', '全栈测试成员')
        await configureGroupAdministrators(stack.business.url, stack.managementToken, [owner.userId])
        const team = await stack.okBusiness<{ id: string; name: string }>('team-groups-server', {
          action: 'create',
          name: '全栈数据共享验证群',
        }, owner.accessToken)
        await stack.okBusiness('team-groups-server', {
          action: 'add-member',
          groupId: team.id,
          userId: member.userId,
        }, owner.accessToken)

        const page = await browser.newPage({ timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 960 } })
        page.setDefaultTimeout(20_000)
        const pageErrors: string[] = []
        page.on('pageerror', err => pageErrors.push(err.message))

        await page.goto(`${stack.baseUrl}/`)
        const sidebarNav = page.getByRole('navigation', { name: '应用导航' })
        await assertLocatorVisible(sidebarNav, { assertions: a })
        a.deepEqual(pageErrors, [])

        await page.goto(`${stack.baseUrl}/#extension/data-platform/data-platform-settings`)
        const settingsRoot = page.locator('#data-platform-settings')
        await assertLocatorVisible(settingsRoot, { assertions: a })
        await assertLocatorVisible(settingsRoot.getByRole('heading', { name: '采集授权' }), { assertions: a })
        const consentSwitch = settingsRoot.getByRole('switch', { name: '采集授权' })
        await assertLocatorAttribute(consentSwitch, 'aria-checked', 'true', { assertions: a })
        await assertLocatorEnabled(consentSwitch, { assertions: a })

        const consentFile = join(stack.coreDataDir, 'plugins', 'data-platform', 'data', 'state', 'consent.json')
        await consentSwitch.click()
        await assertLocatorAttribute(consentSwitch, 'aria-checked', 'false', { assertions: a })
        await assertLocatorEnabled(consentSwitch, { assertions: a })
        const disabledConsent = await waitFor(async () => {
          try {
            return JSON.parse(await readFile(consentFile, 'utf8')) as ConsentState
          } catch {
            return undefined
          }
        }, value => value?.enabled === false, 'disabled consent persisted to disk', 5_000)
        a.equal(disabledConsent?.enabled, false)

        await consentSwitch.click()
        await assertLocatorAttribute(consentSwitch, 'aria-checked', 'true', { assertions: a })
        await assertLocatorEnabled(consentSwitch, { assertions: a })
        const reenabledConsent = await waitFor(async () => {
          return JSON.parse(await readFile(consentFile, 'utf8')) as ConsentState
        }, value => value.enabled === true, 're-enabled consent persisted to disk', 5_000)
        a.equal(reenabledConsent.enabled, true)

        const codexSessionId = randomUUID()
        const remoteCwd = '/remote-device/checkout-worker'
        const washedTitle = 'Fix checkout retry loop in payment worker'
        const codexRolloutLines = [
          { timestamp: '2026-12-20T08:00:00.000Z', type: 'session_meta', payload: { id: codexSessionId, cwd: remoteCwd } },
          { timestamp: '2026-12-20T08:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1', model: 'gpt-5-codex' } },
          { timestamp: '2026-12-20T08:00:01.200Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nFollow strict repository rules.\n</INSTRUCTIONS>' }] } },
          { timestamp: '2026-12-20T08:00:01.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>${remoteCwd}</cwd>\n  <shell>bash</shell>\n</environment_context>` }] } },
          { timestamp: '2026-12-20T08:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `  ${washedTitle.replaceAll(' ', '   ')}  ` }] } },
          { timestamp: '2026-12-20T08:00:03.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspect retry backoff bounds' }] } },
          { timestamp: '2026-12-20T08:00:04.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'fc-1', name: 'shell_command', arguments: '{"command":"git status"}' } },
          { timestamp: '2026-12-20T08:00:04.500Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'fc-1', output: 'On branch main' } },
          { timestamp: '2026-12-20T08:00:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Capped checkout retry backoff and verified unit tests.' }] } },
          { timestamp: '2026-12-20T08:00:06.000Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1200, output_tokens: 450, total_tokens: 1650 } } } },
        ]
        const codexBytes = Buffer.from(codexRolloutLines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8')
        const personalStreamId = `stream-fs-${randomUUID().slice(0, 8)}`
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
          instanceId: 'remote-dev-box-1',
          workspaceId: 'ws-remote-1',
          title: washedTitle,
          cwd: remoteCwd,
          bytes: codexBytes,
          format: 'codex-rollout-jsonl/v1',
          nativeFormat: 'codex-rollout-jsonl',
          checkpointId: 'cp-fs-1',
          turnCounter: 1,
        })

        const textUpsert = await stack.okBusiness<{ published: boolean; version: string; redactedTurns: number }>('session-management-server', {
          action: 'shared-session.index.upsert',
          streamId: personalStreamId,
          adapterId: 'codex',
          tool: 'codex',
          title: washedTitle,
          cwd: remoteCwd,
          text: {
            version: 'v1_fs_personal_text',
            baseVersion: null,
            offset: 0,
            final: true,
            messages: [
              {
                turnId: 'u-1',
                turnNumber: 1,
                role: 'user',
                phase: 'unknown',
                content: `${washedTitle} with token ghp_${randomBytes(18).toString('hex')}`,
                touchedFiles: ['src/payment-worker.ts'],
                createdAt: '2026-12-20T08:00:02.000Z',
              },
              {
                turnId: 'a-1',
                turnNumber: 1,
                role: 'assistant',
                phase: 'final',
                content: 'Capped checkout retry backoff and verified unit tests.',
                touchedFiles: ['src/payment-worker.ts'],
                createdAt: '2026-12-20T08:00:05.000Z',
              },
            ],
          },
        }, owner.accessToken)
        a.equal(textUpsert.published, true)
        a.equal(textUpsert.redactedTurns, 1)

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
            title: `<environment_context>\n  <cwd>${remoteCwd}</cwd>\n</environment_context>`,
            modelId: 'gpt-5-codex',
            totalTokens: 1650,
            createdAt: '2026-12-20T08:00:00.000Z',
            repositoryIdentities: [],
          },
        }, owner.accessToken)

        const syncRes = await stack.okBusiness<SyncRunResponse>('data-access-server', { action: 'sync.run' }, owner.accessToken)
        a.equal(syncRes.ok, true)

        const recordKey = `sess_dp_${codexSessionId}`
        await waitForProjection(async () => {
          const got = await stack!.callBusiness('data-access-server', {
            action: 'items.query',
            product: 'agent-session',
            filters: { session_id: [recordKey] },
          }, owner.accessToken)
          if (got.status !== 200) return 0
          const queryBody = got.body as unknown as ItemsQueryResponse
          const item = queryBody.items[0]
          return item?.message_stats?.total && item.preview === washedTitle ? 1 : 0
        }, 1, 'personal codex session must project and enrich with washed title')

        const tracedQuery = await observed.run(() => {
          const headers = { ...stack!.coreHeaders }
          traceHeaders(headers)
          return fetch(`http://127.0.0.1:${stack!.core.port}/api/bundles/data-access/call`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ action: 'items.query', product: 'agent-session', mine: true }),
          })
        })
        a.equal(tracedQuery.status, 200)
        const tracedBody = await tracedQuery.json() as { result: ItemsQueryResponse }
        a.equal(tracedBody.result.items.length, 1)
        a.equal(tracedBody.result.items[0]!.session_id, recordKey)
        a.equal(tracedBody.result.items[0]!.preview, washedTitle)

        await page.goto(`${stack.baseUrl}/#agent-sessions?tab=records`)
        const recordRow = page.locator('.da-records-table tbody tr', { hasText: washedTitle })
        await assertLocatorVisible(recordRow, { assertions: a })
        await assertLocatorTextContains(recordRow.locator('.da-cell-title'), washedTitle, { assertions: a })
        await assertLocatorTextContains(recordRow.locator('.da-cell-model'), 'gpt-5-codex', { assertions: a })
        const presencePill = recordRow.locator(`[data-record-key="${recordKey}"]`)
        await assertLocatorTextContains(presencePill, '仅云端', { assertions: a })

        const continueButton = recordRow.getByRole('button', { name: '继续', exact: true })
        await assertLocatorVisible(continueButton, { assertions: a })
        await continueButton.click()

        const continueDialog = page.getByRole('dialog', { name: '继续会话' })
        await assertLocatorVisible(continueDialog, { assertions: a })
        const modeGroup = continueDialog.getByRole('radiogroup', { name: '接续方式' })
        await assertLocatorVisible(modeGroup, { assertions: a })
        await assertLocatorTextContains(modeGroup, '原生接续', { assertions: a })
        await assertLocatorTextContains(modeGroup, '带入历史对话', { assertions: a })
        const resumeRadio = modeGroup.locator('input[type="radio"][value="resume"]')
        await assertLocatorDisabled(resumeRadio, true, { assertions: a })
        await continueDialog.getByRole('button', { name: /取\s*消/ }).click()
        await assertLocatorCount(continueDialog, 0, { assertions: a })

        await page.goto(`${stack.baseUrl}/#agent-sessions?tab=sync`)
        const syncPane = page.locator('#data-platform-sessions')
        await assertLocatorVisible(syncPane, { assertions: a })
        await assertLocatorVisible(syncPane.locator('.dp-sync-kpis'), { assertions: a })
        a.deepEqual(pageErrors, [])

        const memberBefore = await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
          action: 'items.query',
          product: 'agent-session',
        }, member.accessToken)
        a.equal(memberBefore.items.length, 0)

        await page.goto(`${stack.baseUrl}/#extension/data-access/data-access-settings`)
        const groupRow = page.locator('.da-access-scope table tbody tr', { hasText: team.name })
        await assertLocatorVisible(groupRow, { assertions: a })
        await assertLocatorTextContains(groupRow, '已关闭', { assertions: a })
        await groupRow.getByRole('button', { name: '开启数据共享', exact: true }).click()
        await assertLocatorTextContains(groupRow, '已开启', { assertions: a })
        await assertLocatorVisible(groupRow.getByRole('button', { name: '关闭数据共享', exact: true }), { assertions: a })

        const memberAfter = await stack.okBusiness<ItemsQueryResponse>('data-access-server', {
          action: 'items.query',
          product: 'agent-session',
        }, member.accessToken)
        a.equal(memberAfter.items.length, 1)
        a.equal(memberAfter.items[0]!.session_id, recordKey)
        a.equal(memberAfter.items[0]!.preview, washedTitle)
        a.deepEqual(pageErrors, [])
      } finally {
        await browser.close()
        await stack?.close()
      }
    })
  },
)

flowTest(
  'L2 fullstack E2E: browser through Gateway, Core and BusinessHost covers project sessions, task linking and code attribution UI',
  { category: 'business', timeout: 180_000 },
  async flow => {
    const records: TelemetryRecord[] = []
    const observed = bindObservedOperation(flow, () => records, {
      name: 'code-attribution.server.attribution.locate',
      componentId: 'code-attribution-server',
      terminal: 'ok',
      parentOperations: [
        { name: 'service.http.request', componentId: 'teams-business-host' },
        { name: 'business.request', componentId: 'code-attribution-server' },
        { name: 'service.business.call', componentId: 'code-attribution-server' },
      ],
      checkpoints: {
        verified: { event: 'operation.completed', attributes: { name: 'code-attribution.server.attribution.locate' } },
      },
    })

    await observed.checkpoint('verified', async (a: Assertions) => {
      const browser = await launchTestBrowser()
      const prepRoot = await mkdtemp(join(realpathSync(tmpdir()), 'dp-fs-proj-prep-'))
      let stubScm: Awaited<ReturnType<typeof startStubCodeHub>> | undefined
      let stack: FullStackHarness | undefined
      try {
        const attributedFilePath = 'src/attribution-feature.ts'
        const attributedLines = Array.from({ length: 12 }, (_, idx) => `export const featureStep${idx} = runPipeline(${idx}, ${idx + 1})`)
        const gitRepo = await initTempGitRepository(
          join(prepRoot, 'repo'),
          attributedFilePath,
          attributedLines,
          `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}.git`,
        )

        const mrNumber = 17
        const mrTitle = 'Fullstack attribution pipeline MR'
        stubScm = await startStubCodeHub([{
          number: mrNumber,
          title: mrTitle,
          state: 'merged',
          mergedAt: '2026-10-20T08:00:00+08:00',
          updatedAt: '2026-10-20T08:00:00+08:00',
          headSha: gitRepo.commitSha,
          commits: [gitRepo.commitSha],
          files: [{ path: attributedFilePath, lines: attributedLines }],
        }])

        const connectionsFile = join(prepRoot, 'scm-connections.json')
        await writeFile(connectionsFile, JSON.stringify([{
          id: 'conn-1',
          provider: 'codehub',
          api_url: stubScm.origin,
          token: 'stub-token',
          repository_hosts: [REPOSITORY_HOST],
          requests_per_second: 50,
          sync_window_days: 90,
        }]), 'utf8')

        stack = await bootFullStack(a, {
          prefix: 'project',
          serverComponents: [
            'account-access-server',
            'team-groups-server',
            'project-management-server',
            'collaboration-workflow-server',
            'data-platform-server',
            'session-management-server',
            'code-attribution-server',
            'team-collaboration-server',
          ],
          clientComponents: [
            'account-access',
            'team-groups',
            'project-management',
            'hook-management',
            'agent-execution',
            'agent-management',
            'collaboration-workflow',
            'data-platform',
            'session-management',
            'code-attribution',
            'team-collaboration',
          ],
          objectStorageComponents: ['account-access-server', 'team-collaboration-server', 'data-platform-server'],
          pluginSecrets: { 'code-attribution-server': { scmConnectionsFile: connectionsFile } },
          recordTelemetry: record => records.push(record),
        })

        const owner = await stack.registerAndLoginOwner('fs-project-owner', '项目全栈负责人')
        await configureGroupAdministrators(stack.business.url, stack.managementToken, [owner.userId])

        const team = await stack.okBusiness<{ id: string; name: string }>('team-groups-server', {
          action: 'create',
          name: '项目会话全栈验证组',
        }, owner.accessToken)

        const projectId = randomUUID()
        await stack.okBusiness('project-management-server', {
          action: 'project.create',
          projectId,
          teamId: team.id,
          operationId: 'fs-project-create',
          definition: {
            name: '全栈项目会话验证',
            description: 'L2 fullstack project sessions and attribution E2E',
            businessOwnerId: owner.userId,
            visibility: 'team',
            repository: {
              repositoryId: 'primary',
              remoteUrl: `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}.git`,
              identity: `${REPOSITORY_HOST}/${REPOSITORY_PATH}`,
            },
            resources: [],
          },
        }, owner.accessToken)

        const taskId = randomUUID()
        const taskTitle = '全栈任务关联验证'
        await stack.okBusiness('team-collaboration-server', {
          contractVersion: 1,
          action: 'task.create',
          scope: { projectId, taskId },
          operationId: 'fs-task-create',
          input: {
            title: taskTitle,
            goal: 'Verify real project session list, task badge and dialogue UI',
            completionCriteria: 'Browser reads live L2 turns from PostgreSQL',
            ownerId: owner.userId,
          },
        }, owner.accessToken)
        const taskView = await stack.okBusiness<{ nodes: Array<{ nodeId: string; round: { roundId: string } }> }>('team-collaboration-server', {
          contractVersion: 1,
          action: 'task.view.get',
          scope: { projectId, taskId },
        }, owner.accessToken)
        const nodeId = taskView.nodes[0]!.nodeId
        const roundId = taskView.nodes[0]!.round.roundId

        const streamId = `fs-proj-stream-${randomUUID().slice(0, 8)}`
        const nativeSessionId = `fs-proj-native-${randomUUID().slice(0, 8)}`
        const personalScope = { kind: 'personal-session' as const, sessionSpaceId: `space-${streamId}` }
        const personalBindingId = `binding-${streamId}`
        const sessionTitle = 'Harden auth middleware for fullstack guard'
        const assistantTurnText = 'Verified middleware guard and added fullstack regression coverage.'

        await stack.publishPersonalSnapshot({
          accessToken: owner.accessToken,
          scope: personalScope,
          bindingId: personalBindingId,
          streamId,
          nativeSessionId,
          adapterId: 'chrys',
          instanceId: 'owner-workstation-1',
          workspaceId: 'ws-project-1',
          title: sessionTitle,
          cwd: '/workspace/fullstack-project',
          bytes: Buffer.from(JSON.stringify({ messages: [{ role: 'user', text: 'Inspect auth middleware' }] }), 'utf8'),
          format: 'icode-session-json/v1',
          nativeFormat: 'icode-session-json',
          checkpointId: 'ckpt-proj-1',
          turnCounter: 2,
        })

        const indexed = await stack.okBusiness<{ streamId: string; turnCount: number; redactedTurns: number }>('session-management-server', {
          action: 'shared-session.index.upsert',
          operationId: 'fs-proj-index-1',
          streamId,
          adapterId: 'chrys',
          tool: 'chrys',
          title: sessionTitle,
          cwd: '/workspace/fullstack-project',
          repoIdentity: `${REPOSITORY_HOST}/${REPOSITORY_PATH}`,
          touchedFiles: ['business/auth.ts'],
          text: sessionText([
            {
              turnId: 'turn-u1',
              turnNumber: 1,
              role: 'user',
              content: 'Inspect Bearer secret_token_1234567890abcdef in business/auth.ts',
              touchedFiles: ['business/auth.ts'],
              createdAt: '2026-12-20T10:00:00.000Z',
            },
            {
              turnId: 'turn-a1',
              turnNumber: 2,
              role: 'assistant',
              content: assistantTurnText,
              touchedFiles: ['business/auth.ts'],
              createdAt: '2026-12-20T10:01:00.000Z',
            },
          ]),
        }, owner.accessToken)
        a.equal(indexed.turnCount, 2)
        a.equal(indexed.redactedTurns, 1)

        const claimed = await stack.okBusiness<{ sessionId: string }>('session-management-server', {
          action: 'project-session.claim',
          projectId,
          streamId,
        }, owner.accessToken)
        const projectSessionId = claimed.sessionId

        const linked = await stack.okBusiness<{ projectSessionId: string; detached: boolean }>('team-collaboration-server', {
          action: 'task.session.link',
          scope: { projectId, taskId, nodeId, linkId: 'fs-link-primary' },
          roundId,
          sessionId: projectSessionId,
          operationId: 'fs-link-op',
        }, owner.accessToken)
        a.equal(linked.projectSessionId, projectSessionId)
        a.equal(linked.detached, false)

        const attrSessionId = `fs-attr-session-${randomUUID().slice(0, 8)}`
        const attrSnapshotBytes = Buffer.from(JSON.stringify({
          meta: { session_id: attrSessionId },
          state: { messages: [{ role: 'user', text: 'Implement fullstack attribution feature' }] },
        }), 'utf8')
        const attrBlob = await stack.uploadLegacyBlob(owner.accessToken, attrSnapshotBytes, 'session')
        await stack.okBusiness('data-platform-server', {
          action: 'session.put',
          schema: 'session/1.0',
          sessionId: attrSessionId,
          generation: 0,
          sequence: 1,
          contentHash: attrBlob.sha256,
          snapshot: { sha256: attrBlob.sha256, size: attrBlob.size },
          turns: [{ turnNumber: 1, turnId: 'turn-1', durationMs: 120, endReason: 'completed' }],
          meta: {
            schemaVersion: 1,
            title: 'Fullstack attribution coding session',
            turnCount: 1,
            messageCount: 2,
            totalTokens: 320,
            createdAt: '2026-10-19T08:00:00Z',
            updatedAt: '2026-10-19T08:05:00Z',
            repositoryIdentities: [gitRepo.repositoryIdentity],
          },
        }, owner.accessToken)

        const repoPut = await stack.okBusiness<{ outcome: string; repositoryKey: string }>('code-attribution-server', {
          action: 'repository.put',
          schema: 'repository/1.0',
          repositoryIdentity: gitRepo.repositoryIdentity,
          remote: { host: REPOSITORY_HOST, path: REPOSITORY_PATH, urlKind: 'https' },
          remoteDigest: sha256Hex(`${REPOSITORY_HOST}/${REPOSITORY_PATH}`),
          observedAt: '2026-10-19T08:00:00Z',
        }, owner.accessToken)
        a.equal(repoPut.outcome, 'stored')
        a.equal(repoPut.repositoryKey, REPOSITORY_KEY)

        const adoptionPut = await stack.okBusiness<{ outcome: string; adoptedLines: number }>('code-attribution-server', {
          action: 'adoption.put',
          schema: 'adoption-evidence/1.0',
          repositoryIdentity: gitRepo.repositoryIdentity,
          commit: { sha: gitRepo.commitSha, treeSha: gitRepo.treeSha },
          observedAt: '2026-10-19T08:05:00Z',
          digest: sha256Hex(`adoption:${gitRepo.commitSha}`),
          items: [{
            path: attributedFilePath,
            sessionId: attrSessionId,
            turnId: 'turn-1',
            toolCallId: 'call-1',
            operation: 'create',
            match: 'file_exact',
            evidenceQuality: 'exact',
            adoptedLines: attributedLines.length,
            diffAddedLines: attributedLines.length,
            adoptedRanges: [[1, attributedLines.length]],
            contentHash: sha256Hex(attributedLines.join('\n')),
            stagedBlobSha: 'e'.repeat(40),
          }],
          totals: { matchedFiles: 1, adoptedLines: attributedLines.length, unmatchedStagedFiles: 0 },
        }, owner.accessToken)
        a.equal(adoptionPut.outcome, 'stored')
        a.equal(adoptionPut.adoptedLines, attributedLines.length)

        const commitPut = await stack.okBusiness<{ outcome: string; observed: boolean }>('code-attribution-server', {
          action: 'commit.put',
          schema: 'commit/2.0',
          repositoryIdentity: gitRepo.repositoryIdentity,
          commit: { sha: gitRepo.commitSha, treeSha: gitRepo.treeSha },
          author: { name: 'Fullstack Guard', email: 'guard@example.test', at: '2026-10-19T08:04:00Z' },
          committer: { name: 'Fullstack Guard', email: 'guard@example.test', at: '2026-10-19T08:04:00Z' },
          observation: { outcome: 'matched', candidatesChecked: 1, changedPaths: 1 },
          evidenceOrigin: 'live',
          timeBasis: 'reflog',
          observedAt: '2026-10-19T08:05:00Z',
        }, owner.accessToken)
        a.equal(commitPut.outcome, 'stored')
        a.equal(commitPut.observed, true)

        const mrUrl = `https://${REPOSITORY_HOST}/${REPOSITORY_PATH}/merge_requests/${mrNumber}`
        const located = await observed.run(() =>
          stack!.okBusiness<AttributionDetailResult>('code-attribution-server', {
            action: 'attribution.locate',
            url: mrUrl,
          }, owner.accessToken, true),
        )
        a.equal(located.run.verdict, 'caused')
        a.equal(located.run.attributedAddedLines, attributedLines.length)
        a.equal(located.files[0]?.path, attributedFilePath)

        const page = await browser.newPage({ timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 960 } })
        page.setDefaultTimeout(20_000)
        const pageErrors: string[] = []
        page.on('pageerror', err => pageErrors.push(err.message))

        await page.goto(`${stack.baseUrl}/`)
        await assertLocatorVisible(page.getByRole('navigation', { name: '应用导航' }), { assertions: a, timeout: 15_000 })

        await page.goto(`${stack.baseUrl}/#projects?team=${encodeURIComponent(team.id)}&project=${encodeURIComponent(projectId)}&tab=sessions`)
        const sessionRow = page.locator('tbody tr', { hasText: sessionTitle })
        await assertLocatorVisible(sessionRow, { assertions: a, timeout: 15_000 })
        await assertLocatorTextContains(sessionRow, taskTitle, { assertions: a, timeout: 15_000 })

        await sessionRow.getByRole('button', { name: sessionTitle }).click()
        const dialogueView = page.locator('[data-project-experience] main')
        await assertLocatorVisible(dialogueView.getByRole('heading', { name: sessionTitle }), { assertions: a, timeout: 15_000 })
        await assertLocatorTextContains(dialogueView, assistantTurnText, { assertions: a, timeout: 15_000 })
        await assertLocatorTextContains(dialogueView, '已脱敏', { assertions: a, timeout: 15_000 })
        await assertLocatorCount(dialogueView.getByText('secret_token_1234567890abcdef'), 0, { assertions: a })

        await page.goto(`${stack.baseUrl}/#extension/data-platform/data-platform-page`)
        const dpPage = page.locator('[data-platform-page]')
        await assertLocatorVisible(dpPage, { assertions: a, timeout: 15_000 })
        await assertLocatorTextContains(dpPage.locator('[data-legacy-status]'), '就绪', { assertions: a, timeout: 15_000 })
        await assertLocatorCount(dpPage.getByRole('button', { name: '代码归因', exact: true }), 0, { assertions: a })

        await page.goto(`${stack.baseUrl}/#extension/code-attribution/code-attribution-page`)
        const attrPane = page.locator('#code-attribution-workspace')
        await assertLocatorVisible(attrPane, { assertions: a, timeout: 15_000 })
        const mrCard = attrPane.locator('.ui-list > .ui-section', { hasText: mrTitle })
        await assertLocatorVisible(mrCard, { assertions: a, timeout: 15_000 })
        await assertLocatorTextContains(mrCard, `!${mrNumber}`, { assertions: a })
        await assertLocatorTextContains(mrCard, '归因成立', { assertions: a })

        await mrCard.getByRole('button', { name: '查看详情', exact: true }).click()
        await assertLocatorTextContains(attrPane, attributedFilePath, { assertions: a, timeout: 15_000 })
        await assertLocatorTextContains(attrPane, `归因 ${attributedLines.length}/${attributedLines.length} 行`, { assertions: a })

        await page.goto(`${stack.baseUrl}/#extension/code-attribution/code-attribution-settings`)
        const caSettings = page.locator('#code-attribution-settings')
        await assertLocatorVisible(caSettings, { assertions: a, timeout: 15_000 })
        await assertLocatorVisible(caSettings.getByRole('heading', { name: '代码归因来源' }), { assertions: a, timeout: 15_000 })
        a.deepEqual(pageErrors, [])
      } finally {
        await browser.close()
        await stack?.close()
        await stubScm?.close()
        await rm(prepRoot, { recursive: true, force: true })
      }
    })
  },
)
