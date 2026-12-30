// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertLocatorVisible, launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import type { DataRecordSummary } from '../../../domain/data-access/src/contract.js'

import { BUNDLE_VERSION_TEST, TEST_IDENTITY, LOCAL_SESSION_UUID, GROUP_UUID, makeStatusProjection, makeDataAccessRecord, openBoundaryPage } from '../../support/data-platform/boundary-ui.js'

caseTest('project-sessions, data-access-page, and data-access-settings mount cleanly and complete list/detail and sharing-toggle interactions', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Completes full browser mount coverage across all 12 UI contributions by verifying session-management project-sessions, data-access-page, and data-access-settings through their real bundled entrypoints.',
}, async () => {
  const browser = await launchTestBrowser()
  try {
    const projectSnapshot = {
      provider: 'data-platform-server',
      snapshotId: 'snap-proj-1',
      bindingId: 'proj-sess-1',
      scopeRevision: 1,
      streamId: 'stream-proj-1',
      sourceRevision: 4,
      root: { kind: 'page', sha256: 'c'.repeat(64), sizeBytes: 256 },
      descriptor: { selection: 'entire-session', complete: true, native: { format: 'icode-session-json' } },
    }
    const projectEntry = {
      sessionId: 'proj-sess-1',
      scope: { kind: 'project-session', projectId: 'project-alpha' },
      bindingId: 'proj-sess-1',
      scopeRevision: 1,
      streamId: 'stream-proj-1',
      title: '黑盒项目会话验证',
      ownerId: 'author-1',
      selection: 'entire-session',
      identity: { adapterId: 'chrys', instanceId: 'sender-1', nativeSessionId: LOCAL_SESSION_UUID, workspaceId: 'ws-1' },
      latestReadySnapshotRef: projectSnapshot,
      syncedAt: '2026-11-20T08:00:00.000Z',
      hasTextIndex: true,
      textVersion: 'qa-proj-1',
      textSyncedAt: '2026-11-20T08:00:00.000Z',
    }
    const { page: projectPage, pageErrors: projectErrors } = await openBoundaryPage(browser, {
      onProjectBlueprint(command) {
        if (command.action === 'project.blueprint.get') {
          return {
            contractVersion: 1,
            subject: 'alice',
            projectId: String(command.projectId),
            blueprint: { blueprintId: 'bp-1', domains: [{ key: 'core', title: '核心域' }] },
            permissions: { read: true, publish: true },
          }
        }
        throw Object.assign(new Error(`Unexpected blueprint command ${String(command.action)}`), { status: 400 })
      },
      onSessionManagement(command) {
        if (command.action === 'project-session.query') {
          return {
            contractVersion: 1,
            subject: 'alice',
            projectId: 'project-alpha',
            domainKey: null,
            activityIndexes: [],
            sessions: [{
              sessionId: 'proj-sess-1',
              projectSessionId: 'proj-sess-1',
              nativeSessionId: LOCAL_SESSION_UUID,
              title: '黑盒项目会话验证',
              authorId: 'author-1',
              adapterId: 'chrys',
              tool: 'chrys',
              sourceKind: 'shared-snapshot',
              snapshotState: 'synced',
              latestRevision: 4,
              turnCount: 2,
              cwd: '/work/alpha',
              latestPreview: '请确认外边界契约测试范围',
              touchedFiles: [],
              domainKey: 'core',
              relatedDomainKeys: [],
              attributionSource: 'manual',
              meaningful: true,
              taskRefs: [],
              claimedAt: '2026-11-20T08:00:00.000Z',
              syncedAt: '2026-11-20T08:00:00.000Z',
              updatedAt: '2026-11-20T08:00:00.000Z',
              createdAt: '2026-11-20T08:00:00.000Z',
            }],
            hasMore: false,
            nextCursor: null,
            facets: {
              total: 1,
              linkedCount: 0,
              unlinkedCount: 1,
              sharedSnapshotCount: 1,
              domainIndexedCount: 0,
              byDomain: { core: 1 },
              byAdapter: { chrys: 1 },
            },
          }
        }
        if (command.action === 'project-session.list') return { sessions: [projectEntry] }
        if (command.action === 'project-session.get') return projectEntry
        if (command.action === 'project-session.versions.list') {
          return { versions: [{ snapshotRef: projectSnapshot, syncedAt: '2026-11-20T08:00:00.000Z' }] }
        }
        if (command.action === 'project-session.children.get') return { children: [] }
        if (command.action === 'shared-session.lineage.origin.get') return { parent: null }
        if (command.action === 'project-session.text.read') {
          return {
            version: 'qa-proj-1',
            sourceRevision: 4,
            turns: [
              { role: 'user', turnNumber: 1, turnId: 'q1', content: '请确认外边界契约测试范围', phase: 'unknown' },
              { role: 'assistant', turnNumber: 1, turnId: 'a1', content: '项目会话详情回复内容', phase: 'final' },
            ],
          }
        }
        throw Object.assign(new Error(`Unexpected project-sessions command ${String(command.action)}`), { status: 400 })
      },
      onDataPlatform(command) {
        if (command.action === 'shared-session.queue.status') return { jobs: [], sources: {}, captures: {} }
        if (command.action === 'status') return makeStatusProjection()
        throw Object.assign(new Error(`Unexpected data-platform command ${String(command.action)}`), { status: 400 })
      },
    })
    await projectPage.evaluate(identity => {
      ;(globalThis as unknown as { __mountProjectSessions(id: unknown): void }).__mountProjectSessions(identity)
    }, TEST_IDENTITY)
    const projectRowButton = projectPage.getByRole('button', { name: '黑盒项目会话验证', exact: true })
    await assertLocatorVisible(projectRowButton)
    await projectRowButton.click()
    await assertLocatorVisible(projectPage.getByText('项目会话详情回复内容', { exact: true }))
    checkpoint.deepEqual(projectErrors, [])

    const sharedRecord = makeDataAccessRecord({
      session_id: 'sess_shared_1',
      preview: '团队共享会话样本',
      total_tokens: 4500,
    })
    const { page: daPage, pageErrors: daPageErrors } = await openBoundaryPage(browser, {
      onDataAccess(command) {
        if (command.action === 'options.list') {
          return { teams: [{ id: 'team-platform', name: '平台组' }], users: [{ id: 'user-alice', username: '张工' }] }
        }
        if (command.action === 'access.list') {
          return {
            revision: 1,
            groups: [{ id: GROUP_UUID, name: '核心研发群', ownerUserId: 'user-alice', userIds: ['user-alice'], sharing: true, manageable: true }],
            usernames: { 'user-alice': '张工' },
          }
        }
        if (command.action === 'products.list') {
          return {
            products: [{
              id: 'agent-session',
              version: 1,
              display_name: 'Agent 会话数据',
              description: '共享会话清单',
              filters: ['started_at'],
              schema_ref: 'docs/specs/data-opening.md',
              data_form: 'session-tree',
              data_origin: 'data-platform',
              stats: { records: 1, objects: 1 },
            }],
          }
        }
        if (command.action === 'items.query') {
          return { items: [sharedRecord], data_fresh_through: '2026-11-20T09:00:00.000Z', projection_lag_seconds: 0, stale: false }
        }
        if (command.action === 'session.tree') {
          return {
            recordKey: sharedRecord.session_id,
            summary: sharedRecord,
            children: [{ kind: 'content', channel: 'session', sha256: sharedRecord.object.sha256, bytes: 128 }],
            truncated: false,
          }
        }
        if (command.action === 'objects.get') {
          return {
            object_id: sharedRecord.object.ref,
            sha256: sharedRecord.object.sha256,
            bytes: 128,
            content: {
              state: {
                messages: [
                  { role: 'user', contents: [{ type: 'text', text: '团队共享问题内容' }] },
                  { role: 'assistant', contents: [{ type: 'text', text: '团队共享回复内容' }] },
                ],
              },
            },
          }
        }
        throw Object.assign(new Error(`Unexpected data-access-page action ${String(command.action)}`), { status: 400 })
      },
    }, '#extension/data-access/data-access-page')
    await daPage.evaluate(() => {
      const host = globalThis as unknown as {
        __daUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('data-access-page')
      host.__daUi.mount(document.querySelector('#root')!, context)
    })
    await assertLocatorVisible(daPage.getByText('团队共享会话样本', { exact: true }))
    await assertLocatorVisible(daPage.getByText('平台组', { exact: true }))
    await daPage.getByText('团队共享会话样本', { exact: true }).click()
    await assertLocatorVisible(daPage.locator('.da-msg-row .ui-msg-body').getByText('团队共享回复内容', { exact: true }))
    checkpoint.deepEqual(daPageErrors, [])

    let groupSharing = false
    const sharingCalls: Array<Record<string, unknown>> = []
    const { page: daSettingsPage, pageErrors: daSettingsErrors } = await openBoundaryPage(browser, {
      onDataAccess(command) {
        if (command.action === 'options.list') return { teams: [], users: [{ id: 'user-alice', username: '张工' }] }
        if (command.action === 'access.list') {
          return {
            revision: groupSharing ? 2 : 1,
            groups: [{ id: GROUP_UUID, name: '核心研发群', ownerUserId: 'user-alice', userIds: ['user-alice'], sharing: groupSharing, manageable: true }],
            usernames: { 'user-alice': '张工' },
          }
        }
        if (command.action === 'sharing.set') {
          sharingCalls.push(command)
          groupSharing = Boolean(command.enabled)
          return { sharing: groupSharing }
        }
        throw Object.assign(new Error(`Unexpected data-access-settings action ${String(command.action)}`), { status: 400 })
      },
    })
    await daSettingsPage.evaluate(() => {
      const host = globalThis as unknown as {
        __daUi: { mount(container: HTMLElement, context: Record<string, unknown>): () => void }
        __makeShellContext(id: string): { context: Record<string, unknown> }
      }
      const { context } = host.__makeShellContext('data-access-settings')
      host.__daUi.mount(document.querySelector('#root')!, context)
    })
    await assertLocatorVisible(daSettingsPage.getByText('核心研发群', { exact: true }))
    await assertLocatorVisible(daSettingsPage.getByText('已关闭', { exact: true }))
    await daSettingsPage.getByRole('button', { name: '开启数据共享', exact: true }).click()
    await assertLocatorVisible(daSettingsPage.getByText('已开启', { exact: true }))
    await assertLocatorVisible(daSettingsPage.getByRole('button', { name: '关闭数据共享', exact: true }))
    checkpoint.deepEqual(sharingCalls, [{ action: 'sharing.set', group_id: GROUP_UUID, enabled: true }])
    checkpoint.deepEqual(daSettingsErrors, [])
  } finally {
    await browser.close()
  }
})

caseTest('real data-access client dispatches public CLI and direct action envelopes with idempotency and invalid-input guards', {
  category: 'unit',
  reason: 'Exercises the real data-access client public entrypoint across products.list, items.query, stats.query, sharing.set, and sync.run via both CLI and direct action envelopes.',
}, async () => {
  interface DataAccessProvided {
    version: string
    health(): boolean
    call(input: unknown, callPlugin?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown>
  }
  let provided: DataAccessProvided | undefined
  const ctx = {
    provide(_name: string, service: DataAccessProvided) {
      provided = service
    },
    observe: {
      run(_name: string, _attributes: unknown, fn: (operation: { event(): void; result(): void }) => unknown) {
        return fn({ event() {}, result() {} })
      },
    },
  }

  const globalRef = globalThis as { BUNDLE_VERSION?: string }
  const previousBundleVersion = globalRef.BUNDLE_VERSION
  globalRef.BUNDLE_VERSION = BUNDLE_VERSION_TEST
  try {
    const { default: dataAccessClient } = await import('../../../domain/data-access/src/client/index.js')
    dataAccessClient(ctx as unknown as Parameters<typeof dataAccessClient>[0])
  } finally {
    if (previousBundleVersion === undefined) delete globalRef.BUNDLE_VERSION
    else globalRef.BUNDLE_VERSION = previousBundleVersion
  }

  checkpoint.ok(provided)
  checkpoint.equal(provided.health(), true)

  const forwarded: Array<Record<string, unknown>> = []
  let failNextSync = false
  let failWithStatus: number | undefined
  const record = makeDataAccessRecord({ session_id: 'sess_cli_1', preview: 'CLI 契约测试会话', total_tokens: 1500 })

  const channel = async (_pluginId: string, envelope: unknown): Promise<unknown> => {
    const inner = (envelope as { input: Record<string, unknown> }).input
    forwarded.push(inner)
    if (failWithStatus !== undefined) {
      const status = failWithStatus
      failWithStatus = undefined
      throw Object.assign(new Error(`business request failed (${status})`), { status })
    }
    switch (inner.action) {
      case 'products.list':
        return {
          products: [{
            id: 'agent-session',
            version: 1,
            display_name: 'Agent 会话数据',
            description: '会话产品',
            filters: ['started_at'],
            schema_ref: 'docs/specs/data-opening.md',
            data_form: 'session-tree',
            data_origin: 'data-platform',
            stats: { records: 1, objects: 1 },
          }],
        }
      case 'items.query':
        return {
          items: [record],
          data_fresh_through: '2026-11-20T09:00:00.000Z',
          projection_lag_seconds: 0,
          stale: false,
        }
      case 'stats.query':
        return {
          records: 1,
          objects: 1,
          users: 1,
          teams: 1,
          by_dimension: { model: [{ value: 'deepseek-reasoner', records: 1 }] },
          messages: { total: 4, input: 2, thinking: 0, output: 2, tool_call: 0, tool_result: 0, other: 0, turns: 2, enriched_records: 1 },
          data_fresh_through: '2026-11-20T09:00:00.000Z',
          projection_lag_seconds: 0,
          stale: false,
        }
      case 'sharing.set':
        return { sharing: Boolean(inner.enabled) }
      case 'sync.run':
        if (failNextSync) {
          failNextSync = false
          return { action: 'sync.run', ok: false, lastError: 'upstream timeout' }
        }
        return { action: 'sync.run', ok: true }
      default:
        throw Object.assign(new Error(`Unexpected data-access backend action ${String(inner.action)}`), { status: 400 })
    }
  }

  type DaCliResult = { status: 'ok'; value: Record<string, unknown> } | { status: 'rejected' | 'unknown'; error: { code: string; message: string } }

  const directProducts = await provided.call({ action: 'products.list', mine: true }, channel) as { products: Array<{ id: string }> }
  checkpoint.equal(directProducts.products[0]?.id, 'agent-session')
  checkpoint.deepEqual(forwarded.at(-1), { action: 'products.list', mine: true })

  const directItems = await provided.call({ action: 'items.query', product: 'agent-session', mine: true, limit: 10 }, channel) as { items: DataRecordSummary[] }
  checkpoint.equal(directItems.items[0]?.session_id, 'sess_cli_1')

  const directStats = await provided.call({ action: 'stats.query', product: 'agent-session', mine: true, dimensions: ['model'], messages: true }, channel) as { records: number }
  checkpoint.equal(directStats.records, 1)

  const cliProducts = await provided.call({ action: 'data-cli.products.list', values: {} }, channel) as DaCliResult
  checkpoint.equal(cliProducts.status, 'ok')
  if (cliProducts.status === 'ok') checkpoint.equal((cliProducts.value.products as Array<{ id: string }>)[0]?.id, 'agent-session')

  const cliItems = await provided.call({
    action: 'data-cli.items.query',
    values: { product: 'agent-session', 'team-id': ['team-platform'], limit: 10 },
  }, channel) as DaCliResult
  checkpoint.equal(cliItems.status, 'ok')
  checkpoint.deepEqual(forwarded.at(-1), { action: 'items.query', product: 'agent-session', filters: { team_id: ['team-platform'] }, limit: 10 })

  const cliItemsJsonMine = await provided.call({
    action: 'data-cli.items.query',
    values: { input: JSON.stringify({ product: 'agent-session', mine: true, limit: 5 }) },
  }, channel) as DaCliResult
  checkpoint.equal(cliItemsJsonMine.status, 'ok')
  checkpoint.deepEqual(forwarded.at(-1), { action: 'items.query', product: 'agent-session', mine: true, limit: 5 })

  const cliStats = await provided.call({
    action: 'data-cli.stats.query',
    values: { product: 'agent-session', dimension: ['model'], messages: true },
  }, channel) as DaCliResult
  checkpoint.equal(cliStats.status, 'ok')
  if (cliStats.status === 'ok') checkpoint.equal(cliStats.value.records, 1)

  const cliSharing = await provided.call({
    action: 'data-cli.sharing.set',
    values: { group: GROUP_UUID, enabled: true, 'operation-id': 'da-share-1' },
  }, channel) as DaCliResult
  checkpoint.deepEqual(cliSharing, { status: 'ok', value: { sharing: true } })

  const forwardedAfterShare = forwarded.length
  const cliSharingReplay = await provided.call({
    action: 'data-cli.sharing.set',
    values: { group: GROUP_UUID, enabled: true, 'operation-id': 'da-share-1' },
  }, channel) as DaCliResult
  checkpoint.deepEqual(cliSharingReplay, cliSharing)
  checkpoint.equal(forwarded.length, forwardedAfterShare)

  const cliSharingConflict = await provided.call({
    action: 'data-cli.sharing.set',
    values: { group: GROUP_UUID, enabled: false, 'operation-id': 'da-share-1' },
  }, channel) as DaCliResult
  checkpoint.equal(cliSharingConflict.status, 'rejected')
  checkpoint.equal(cliSharingConflict.error.code, 'revision-conflict')
  checkpoint.equal(forwarded.length, forwardedAfterShare)

  failNextSync = true
  const failedSync = await provided.call({
    action: 'data-cli.sync.run',
    values: { 'operation-id': 'da-sync-1' },
  }, channel) as DaCliResult
  checkpoint.deepEqual(failedSync, { status: 'ok', value: { action: 'sync.run', ok: false, lastError: 'upstream timeout' } })

  const retriedSync = await provided.call({
    action: 'data-cli.sync.run',
    values: { 'operation-id': 'da-sync-1' },
  }, channel) as DaCliResult
  checkpoint.deepEqual(retriedSync, { status: 'ok', value: { action: 'sync.run', ok: true } })

  const forwardedAfterSync = forwarded.length
  const replayedSync = await provided.call({
    action: 'data-cli.sync.run',
    values: { 'operation-id': 'da-sync-1' },
  }, channel) as DaCliResult
  checkpoint.deepEqual(replayedSync, retriedSync)
  checkpoint.equal(forwarded.length, forwardedAfterSync)

  const forwardedBeforeInvalid = forwarded.length
  for (const invalidCli of [
    { action: 'data-cli.unknown', values: {} },
    { action: 'data-cli.items.query', values: {} },
    { action: 'data-cli.items.query', values: { product: 'agent-session', input: '{"product":"agent-session"}' } },
    { action: 'data-cli.stats.query', values: { product: 'agent-session', dimension: ['invalid-dim'] } },
    { action: 'data-cli.sharing.set', values: { group: GROUP_UUID, enabled: true } },
    { action: 'data-cli.sharing.set', values: { group: 'not-a-uuid', enabled: true, 'operation-id': 'da-bad-group' } },
    { action: 'data-cli.items.query', values: { product: 'agent-session', mine: true } },
  ]) {
    const rejected = await provided.call(invalidCli, channel) as DaCliResult
    checkpoint.equal(rejected.status, 'rejected')
    checkpoint.equal(rejected.error.code, 'invalid-input')
  }
  checkpoint.equal(forwarded.length, forwardedBeforeInvalid)

  failWithStatus = 401
  const authRejected = await provided.call({ action: 'data-cli.products.list', values: {} }, channel) as DaCliResult
  checkpoint.equal(authRejected.status, 'rejected')
  checkpoint.equal(authRejected.error.code, 'permission-denied')

  failWithStatus = 404
  const notFoundRejected = await provided.call({ action: 'data-cli.items.query', values: { product: 'agent-session' } }, channel) as DaCliResult
  checkpoint.equal(notFoundRejected.status, 'rejected')
  checkpoint.equal(notFoundRejected.error.code, 'not-found')

  await checkpoint.rejects(() => provided!.call({ action: 'products.list' }), /data service channel is required/)
  await checkpoint.rejects(() => provided!.call({ action: 'unknown.direct' }, channel), /unsupported data-access action/)
})
