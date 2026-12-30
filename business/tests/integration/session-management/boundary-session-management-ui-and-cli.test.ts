// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertLocatorChecked, assertLocatorCount, assertLocatorDisabled, assertLocatorEnabled, assertLocatorText, assertLocatorTextContains, assertLocatorVisible, launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import type { DataRecordSummary } from '../../../domain/data-access/src/contract.js'
import type { SessionManagementClientService } from '../../../domain/session-management/src/client/index.js'

import { BUNDLE_VERSION_TEST, BUSINESS_URL, TEST_IDENTITY, LOCAL_SESSION_UUID, CLOUD_SESSION_UUID, GROUP_UUID, makeDataAccessRecord, openBoundaryPage } from '../../support/data-platform/boundary-ui.js'

caseTest('session-management session-records integrates personal-records queries with embedded personal-session-continue modal across local-synced and cloud-only rows', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Mounts the real bundled session-management session-records UI in Chromium so personal-records queries, presence resolution, and the embedded continue modal execute end to end without cross-plugin region indirection.',
}, async () => {
  const smCommands: Array<Record<string, unknown>> = []
  let identityReads = 0
  const localRecord = makeDataAccessRecord({
    session_id: `sess_dp_${LOCAL_SESSION_UUID}`,
    preview: '排查个人会话本地接续链路',
    agent_tool: 'icode',
    source_format: 'icode-session-json',
    total_tokens: 12_500,
    index: {
      agent_profile: 'icode',
      model: 'deepseek-reasoner',
      tools: ['read_file'],
      skills: [],
      mcps: [],
      sub_agents: [],
      commits: [],
      pull_requests: [],
      diffs: [],
    },
  })
  const cloudRecord = makeDataAccessRecord({
    session_id: `sess_dp_${CLOUD_SESSION_UUID}`,
    preview: '其他设备同步到云端的 Codex 会话',
    agent_tool: 'codex',
    source_format: 'codex-rollout-jsonl/v1',
    total_tokens: 48_200,
    index: {
      agent_profile: 'codex',
      model: 'gpt-5-codex',
      tools: ['shell_command'],
      skills: [],
      mcps: [],
      sub_agents: [],
      commits: [],
      pull_requests: [],
      diffs: [],
    },
  })

  const browser = await launchTestBrowser()
  try {
    const { page, pageErrors } = await openBoundaryPage(
      browser,
      {
        onAccountAccess(command) {
          if (command.action === 'request-identity') {
            identityReads += 1
            return TEST_IDENTITY
          }
          return { account: { userId: 'alice', username: 'alice' } }
        },
        onSessionManagement(command) {
          smCommands.push(command)
          if (command.action === 'personal-records.products.list') {
            return {
              products: [{
                id: 'agent-session',
                version: 1,
                display_name: 'Agent 会话数据',
                description: '个人会话记录',
                filters: ['started_at'],
                schema_ref: 'docs/specs/data-opening.md',
                data_form: 'session-tree',
                data_origin: 'data-platform',
                stats: { records: 2, objects: 2 },
              }],
            }
          }
          if (command.action === 'personal-records.items.query') {
            return {
              items: [localRecord, cloudRecord],
              data_fresh_through: '2026-11-20T09:00:00.000Z',
              projection_lag_seconds: 0,
              stale: false,
            }
          }
          if (command.action === 'personal-session.presence') {
            return {
              derivedAt: { [CLOUD_SESSION_UUID]: '2026-11-21T09:00:00.000Z' },
              locations: {
                [LOCAL_SESSION_UUID]: 'local',
                [CLOUD_SESSION_UUID]: 'cloud',
              },
            }
          }
          if (command.action === 'personal-session.resume') {
            return {
              status: 'opened',
              cwd: String(command.cwd),
              message: '已在终端恢复原会话',
            }
          }
          if (command.action === 'personal-session.inspect') {
            if (command.sessionId === LOCAL_SESSION_UUID) {
              return {
                sessionId: LOCAL_SESSION_UUID,
                title: '排查个人会话本地接续链路',
                localResume: {
                  available: true,
                  cwd: '/work/local-repo',
                  instanceName: '本机 iCode',
                  owner: { adapterId: 'chrys', instanceId: 'local-icode', environment: 'local' },
                },
                cloud: {
                  snapshot: {
                    provider: 'data-platform-server',
                    snapshotId: 'snap-local-1',
                    bindingId: 'bind-local-1',
                    scopeRevision: 1,
                    streamId: 'stream-local-1',
                    sourceRevision: 5,
                    root: { kind: 'page', sha256: 'a'.repeat(64), sizeBytes: 512 },
                    descriptor: { selection: 'entire-session', complete: true, native: { format: 'icode-session-json' } },
                  },
                  nativeFormat: 'icode-session-json',
                  syncedAt: '2026-11-20T09:00:00.000Z',
                  hasTextIndex: true,
                  textVersion: 'qa-local-1',
                  textSyncedAt: '2026-11-20T09:00:00.000Z',
                },
                instances: [{
                  owner: { adapterId: 'chrys', instanceId: 'local-icode', environment: 'local' },
                  name: '本机 iCode',
                  nativeFormats: ['icode-session-json'],
                  selected: true,
                  configuration: { role: 'agent', model: 'deepseek', roleLabel: 'Code', modelLabel: 'DeepSeek' },
                }],
                directories: [{ path: '/work/local-repo', source: 'original' }],
              }
            }
            if (command.sessionId === CLOUD_SESSION_UUID) {
              return {
                sessionId: CLOUD_SESSION_UUID,
                title: '其他设备同步到云端的 Codex 会话',
                localResume: {
                  available: false,
                  reason: '本机未找到原会话，可能来自其他设备',
                },
                cloud: {
                  snapshot: {
                    provider: 'data-platform-server',
                    snapshotId: 'snap-cloud-2',
                    bindingId: 'bind-cloud-2',
                    scopeRevision: 1,
                    streamId: 'stream-cloud-2',
                    sourceRevision: 9,
                    root: { kind: 'page', sha256: 'b'.repeat(64), sizeBytes: 1024 },
                    descriptor: { selection: 'entire-session', complete: true, native: { format: 'codex-rollout-jsonl' } },
                  },
                  nativeFormat: 'codex-rollout-jsonl',
                  syncedAt: '2026-11-20T09:30:00.000Z',
                  hasTextIndex: true,
                  textVersion: 'qa-cloud-2',
                  textSyncedAt: '2026-11-20T09:30:00.000Z',
                },
                instances: [{
                  owner: { adapterId: 'codex', instanceId: 'local-codex', environment: 'local' },
                  name: '本机 Codex',
                  nativeFormats: ['codex-rollout-jsonl'],
                  selected: true,
                  configuration: { role: 'agent', model: 'gpt-5-codex', roleLabel: 'Codex', modelLabel: 'GPT-5 Codex' },
                }],
                directories: [{ path: '/work/cloud-target', source: 'repository' }],
              }
            }
          }
          throw Object.assign(new Error(`Unexpected session-management action ${String(command.action)}`), { status: 400 })
        },
      },
      '#agent-sessions?tab=records',
    )

    await page.evaluate(() => {
      ;(globalThis as unknown as { __mountSessionRecords(): void }).__mountSessionRecords()
    })

    const localRow = page.locator('tbody tr').nth(0)
    const cloudRow = page.locator('tbody tr').nth(1)

    await assertLocatorTextContains(localRow, '排查个人会话本地接续链路')
    await assertLocatorText(localRow.locator('.da-cell-model'), 'deepseek-reasoner')
    await assertLocatorText(localRow.locator('.da-cell-tokens'), '12.5k')
    await assertLocatorText(localRow.locator('.da-cell-stage'), '本机 · 已同步')

    await assertLocatorTextContains(cloudRow, '其他设备同步到云端的 Codex 会话')
    await assertLocatorText(cloudRow.locator('.da-cell-model'), 'gpt-5-codex')
    await assertLocatorText(cloudRow.locator('.da-cell-tokens'), '48.2k')
    await assertLocatorText(cloudRow.locator('.da-cell-stage'), '仅云端')
    await assertLocatorTextContains(cloudRow.locator('time.da-cell-continued'), '接续于 2026')
    await assertLocatorCount(localRow.locator('time.da-cell-continued'), 0)

    await localRow.getByRole('button', { name: '继续', exact: true }).click()
    const modal = page.getByRole('dialog')
    await assertLocatorVisible(modal)
    await assertLocatorTextContains(modal, '排查个人会话本地接续链路')
    const resumeRadio = modal.getByRole('radio', { name: /恢复原会话/ })
    const nativeRadio = modal.getByRole('radio', { name: /原生接续/ })
    const qaRadio = modal.getByRole('radio', { name: /带入历史对话/ })
    await assertLocatorEnabled(resumeRadio)
    await assertLocatorChecked(resumeRadio, true)
    await assertLocatorEnabled(nativeRadio)
    await assertLocatorEnabled(qaRadio)
    const resumeButton = modal.getByRole('button', { name: '恢复原会话', exact: true })
    await assertLocatorEnabled(resumeButton)
    await resumeButton.click()
    await assertLocatorTextContains(modal, '已发送恢复原会话请求')
    await modal.getByRole('button', { name: /^完\s*成$/ }).click()
    await assertLocatorCount(modal, 0)
    checkpoint.equal(
      smCommands.filter(item => item.action === 'personal-session.resume' && item.sessionId === LOCAL_SESSION_UUID).length,
      1,
    )

    await cloudRow.getByRole('button', { name: '继续', exact: true }).click()
    await assertLocatorVisible(modal)
    await assertLocatorTextContains(modal, '其他设备同步到云端的 Codex 会话')
    await assertLocatorDisabled(resumeRadio, true)
    await assertLocatorTextContains(modal, '本机未找到原会话，可能来自其他设备')
    await assertLocatorEnabled(nativeRadio)
    await assertLocatorChecked(nativeRadio, true)
    await assertLocatorEnabled(qaRadio)
    await assertLocatorCount(modal.getByRole('button', { name: '恢复原会话', exact: true }), 0)
    await assertLocatorEnabled(modal.getByRole('button', { name: '创建独立会话', exact: true }))
    await modal.getByText('带入历史对话', { exact: true }).click()
    await assertLocatorChecked(qaRadio, true)
    await modal.getByRole('button', { name: /^取\s*消$/ }).click()
    await assertLocatorCount(modal, 0)

    checkpoint.equal(smCommands.filter(item => item.action === 'personal-records.products.list').length, 1)
    checkpoint.equal(smCommands.filter(item => item.action === 'personal-records.items.query').length, 1)
    checkpoint.equal(smCommands.filter(item => item.action === 'personal-session.presence').length, 1)
    checkpoint.equal(smCommands.filter(item => item.action === 'personal-session.inspect').length, 2)
    checkpoint.equal(identityReads, 1)
    checkpoint.deepEqual(pageErrors, [])
  } finally {
    await browser.close()
  }
})

caseTest('real sessionManagementClient dispatches CLI envelopes across project-session and fork commands with operation-id idempotency, personal-records forwarding, and structured validation rejections', {
  category: 'unit',
  reason: 'Exercises the real session-management client public entrypoint across project-session.* and fork CLI envelopes, operation-id caching, personal-records.* mine-forced forwarding, and structured validation rejections.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'sm-boundary-cli-'))
  const dataDir = join(root, 'data')
  const workDir = join(root, 'project-repo')
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workDir, { recursive: true })])

  const observed = observedTestContext('sm-boundary-cli')
  const globalRef = globalThis as { BUNDLE_VERSION?: string }
  const previousBundleVersion = globalRef.BUNDLE_VERSION
  globalRef.BUNDLE_VERSION = BUNDLE_VERSION_TEST
  test.after(async () => {
    if (previousBundleVersion === undefined) delete globalRef.BUNDLE_VERSION
    else globalRef.BUNDLE_VERSION = previousBundleVersion
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })

  const { default: sessionManagementClient } = await import('../../../domain/session-management/src/client/index.js')
  await sessionManagementClient(observed.context as unknown as Parameters<typeof sessionManagementClient>[0], {
    dataDir,
    businessUrl: BUSINESS_URL,
    lifecycle: 'installation-validation',
  })

  const service = observed.context.get('session-management') as SessionManagementClientService
  checkpoint.ok(service)
  checkpoint.equal(service.health(), true)

  const peerCalls: Array<{ pluginId: string; input: Record<string, unknown> }> = []
  const dataAccessCalls: Array<Record<string, unknown>> = []
  let claimCalls = 0
  const fakeCallPlugin = async (pluginId: string, rawInput: unknown): Promise<unknown> => {
    const input = rawInput as Record<string, unknown>
    peerCalls.push({ pluginId, input })
    if (pluginId === 'account-access') {
      if (input.action === 'status') return { account: { userId: 'alice', username: 'alice' } }
      if (input.action === 'request-identity') return TEST_IDENTITY
      if (input.action === 'invoke' || input.action === 'invoke-bound') {
        const inner = input.input as Record<string, unknown>
        if (input.componentId === 'data-access-server') {
          dataAccessCalls.push(inner)
          if (inner.action === 'products.list') {
            return { products: [{ id: 'agent-session', version: 1 }] }
          }
          if (inner.action === 'items.query') {
            return { items: [makeDataAccessRecord({ session_id: `sess_dp_${LOCAL_SESSION_UUID}` })], stale: false }
          }
          throw Object.assign(new Error(`Unexpected data-access-server action ${String(inner.action)}`), { status: 400 })
        }
        checkpoint.equal(input.componentId, 'session-management-server')
        switch (inner.action) {
          case 'project-session.list':
            return {
              sessions: [{
                sessionId: 'ps-boundary-1',
                scope: { kind: 'project-session', projectId: 'proj-1' },
                bindingId: 'ps-boundary-1',
                scopeRevision: 1,
                streamId: 'stream-1',
                title: '外边界项目会话',
                ownerId: 'alice',
                selection: 'entire-session',
                identity: { adapterId: 'chrys', instanceId: 'inst-1', nativeSessionId: LOCAL_SESSION_UUID, workspaceId: 'ws-1' },
              }],
            }
          case 'project-session.get':
            return {
              sessionId: 'ps-boundary-1',
              scope: { kind: 'project-session', projectId: 'proj-1' },
              bindingId: 'ps-boundary-1',
              scopeRevision: 1,
              streamId: 'stream-1',
              title: '外边界项目会话',
              ownerId: 'alice',
              selection: 'entire-session',
              hasTextIndex: true,
              textVersion: 'qa-v1',
              identity: { adapterId: 'chrys', instanceId: 'inst-1', nativeSessionId: LOCAL_SESSION_UUID, workspaceId: 'ws-1' },
            }
          case 'project-session.text.read':
            return {
              version: 'qa-v1',
              sourceRevision: 3,
              turns: [{ role: 'user', turnNumber: 1, turnId: 't1', content: '历史问题', phase: 'unknown' }],
            }
          case 'project-session.claim':
            claimCalls += 1
            return {
              sessionId: 'ps-claimed-1',
              projectId: String(inner.projectId),
              scope: { kind: 'project-session', projectId: String(inner.projectId) },
              bindingId: 'ps-claimed-1',
              scopeRevision: 1,
              streamId: String(inner.streamId),
            }
          case 'shared-session.lineage.origin.get':
            return { parent: null }
          default:
            throw Object.assign(new Error(`Unexpected session-management-server action ${String(inner.action)}`), { status: 400 })
        }
      }
    }
    if (pluginId === 'project-management') {
      if (input.action === 'binding.list') {
        return {
          bindings: [{ projectId: 'proj-1', bindingId: 'bind-1', revision: 1, root: workDir }],
          selection: { bindingId: 'bind-1' },
        }
      }
      if (input.action === 'binding.resolve') {
        return { valid: true, projectId: 'proj-1', bindingId: 'bind-1', revision: 1, root: workDir }
      }
    }
    if (pluginId === 'agent-management') {
      if (input.action === 'work.instances') {
        return {
          instances: [{
            owner: { adapterId: 'chrys', instanceId: 'local-icode', environment: 'local' },
            name: '本机 iCode',
            selected: true,
          }],
        }
      }
      if (input.action === 'work.defaults') {
        return { role: 'agent', model: 'deepseek', roleLabel: 'Code', modelLabel: 'DeepSeek' }
      }
      if (input.action === 'session.import.capabilities') {
        return { supported: true, format: 'icode-session-json' }
      }
      if (input.action === 'work.native.list') {
        return { sessions: [{ id: LOCAL_SESSION_UUID, title: '本机源会话' }] }
      }
      if (input.action === 'context.prepare' || input.action === 'context.get') {
        return {
          contractVersion: 1,
          requestId: String(input.requestId),
          preparation: 'prepared',
          context: 'pending',
          start: 'not-started',
        }
      }
    }
    throw Object.assign(new Error(`Unexpected peer call ${pluginId}:${String(input.action)}`), { status: 400 })
  }

  type CliEnvelopeResult = { status: 'ok'; value: Record<string, unknown> } | { status: 'rejected' | 'unknown'; error: { code: string; message: string } }

  const projListRes = await service.call({ action: 'project-session.list', values: { project: 'proj-1', limit: 10 } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(projListRes.status, 'ok')
  if (projListRes.status === 'ok') checkpoint.equal((projListRes.value.sessions as Array<{ sessionId: string }>)[0]?.sessionId, 'ps-boundary-1')

  const projGetRes = await service.call({ action: 'project-session.get', values: { project: 'proj-1', 'session-id': 'ps-boundary-1' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(projGetRes.status, 'ok')
  if (projGetRes.status === 'ok') checkpoint.equal(projGetRes.value.sessionId, 'ps-boundary-1')

  const projOptionsRes = await service.call({ action: 'project-session.options', values: { project: 'proj-1' } }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(projOptionsRes.status, 'ok')
  if (projOptionsRes.status === 'ok') {
    checkpoint.equal((projOptionsRes.value.instances as unknown[]).length, 1)
    checkpoint.equal((projOptionsRes.value.bindings as unknown[]).length, 1)
    checkpoint.equal((projOptionsRes.value.sources as Array<{ sessionId: string }>)[0]?.sessionId, LOCAL_SESSION_UUID)
  }

  const claimRes = await service.call({
    action: 'project-session.claim',
    values: { 'operation-id': 'sm-claim-1', project: 'proj-1', 'stream-id': 'stream-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(claimRes.status, 'ok')
  checkpoint.equal(claimCalls, 1)

  const claimReplay = await service.call({
    action: 'project-session.claim',
    values: { 'operation-id': 'sm-claim-1', project: 'proj-1', 'stream-id': 'stream-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.deepEqual(claimReplay, claimRes)
  checkpoint.equal(claimCalls, 1)

  const claimConflict = await service.call({
    action: 'project-session.claim',
    values: { 'operation-id': 'sm-claim-1', project: 'proj-1', 'stream-id': 'stream-2' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(claimConflict.status, 'rejected')
  checkpoint.equal(claimConflict.error.code, 'revision-conflict')

  const forkPrepareRes = await service.call({
    action: 'project-session.fork.prepare',
    values: {
      'operation-id': 'fork-qa-1',
      project: 'proj-1',
      'session-id': 'ps-boundary-1',
      mode: 'qa',
      'text-version': 'qa-v1',
      'instance-id': 'local-icode',
      'binding-id': 'bind-1',
      'directory-revision': 1,
      role: 'agent',
      model: 'deepseek',
    },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(forkPrepareRes.status, 'ok')
  if (forkPrepareRes.status === 'ok') {
    checkpoint.equal(forkPrepareRes.value.requestId, 'fork-qa-1')
    checkpoint.equal(forkPrepareRes.value.stage, 'prepared')
  }

  const forkGetRes = await service.call({
    action: 'project-session.fork.get',
    values: { project: 'proj-1', 'request-id': 'fork-qa-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(forkGetRes.status, 'ok')
  if (forkGetRes.status === 'ok') {
    checkpoint.equal(forkGetRes.value.requestId, 'fork-qa-1')
    checkpoint.equal(forkGetRes.value.stage, 'prepared')
  }

  const forkMissingRes = await service.call({
    action: 'project-session.fork.get',
    values: { project: 'proj-1', 'request-id': 'req-unprepared-1' },
  }, fakeCallPlugin) as CliEnvelopeResult
  checkpoint.equal(forkMissingRes.status, 'rejected')
  checkpoint.equal(forkMissingRes.error.code, 'not-found')

  const personalProducts = await service.call({
    action: 'personal-records.products.list',
    group_ids: [GROUP_UUID],
    expectedIdentity: TEST_IDENTITY,
  }, fakeCallPlugin) as { products: Array<{ id: string }> }
  checkpoint.equal(personalProducts.products[0]?.id, 'agent-session')
  checkpoint.deepEqual(dataAccessCalls.at(-1), { action: 'products.list', mine: true })

  const personalItems = await service.call({
    action: 'personal-records.items.query',
    product: 'agent-session',
    group_ids: [GROUP_UUID],
    limit: 5,
    expectedIdentity: TEST_IDENTITY,
  }, fakeCallPlugin) as { items: DataRecordSummary[] }
  checkpoint.equal(personalItems.items.length, 1)
  checkpoint.deepEqual(dataAccessCalls.at(-1), { action: 'items.query', product: 'agent-session', limit: 5, mine: true })

  const peerCallsBeforeInvalid = peerCalls.length
  for (const invalidEnvelope of [
    { action: 'project-session.get', values: {} },
    { action: 'project-session.list', values: { project: 'proj-1', bogus: true } },
    { action: 'project-session.claim', values: { project: 'proj-1', 'stream-id': 'stream-1' } },
    { action: 'project-session.claim', values: { 'operation-id': 'bad id', project: 'proj-1', 'stream-id': 'stream-1' } },
  ]) {
    const rejected = await service.call(invalidEnvelope, fakeCallPlugin) as CliEnvelopeResult
    checkpoint.equal(rejected.status, 'rejected')
    checkpoint.equal(rejected.error.code, 'invalid-input')
  }
  checkpoint.equal(peerCalls.length, peerCallsBeforeInvalid)

  await checkpoint.rejects(
    () => service.call({ action: 'unknown.sm.action', values: {} }, fakeCallPlugin),
    /unsupported session-management action/,
  )
})
