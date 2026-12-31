// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { SessionMaterializer } from '../../../domain/session-management/src/client/materialize.js'
import { UiOperations } from '../../../domain/session-management/src/client/ui-operations.js'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { assertLocatorCount, assertLocatorDisabled, assertLocatorEnabled, launchTestBrowser, openAntdSelectDropdown } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { personalUiFixtureIdentity } from '../data-platform/personal-share-ui.fixture.js'

async function launchReader(server: ReturnType<typeof createServer>, errors: string[]) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  async function newPage() {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    page.on('pageerror', error => errors.push(error.message))
    return page
  }
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    page: await newPage(),
    newPage,
    async close() {
      await browser.close()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

let cachedPersonalBundle: Promise<{ outputFiles: [{ text: string }] }> | undefined
async function setup(initialMessages?: unknown[], options?: { adapterId?: string; touchedFiles?: string[]; withText?: boolean; multiTask?: boolean; nativeDisabled?: boolean; pendingSnapshot?: boolean }) {
  cachedPersonalBundle ??= build({ stdin: { contents: 'import { mountPersonalUiFixture } from "./business/tests/integration/data-platform/personal-share-ui.fixture.ts"; mountPersonalUiFixture();', resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { BUNDLE_VERSION: '"test"', 'process.env.NODE_ENV': '"test"' } }).then(res => ({ outputFiles: [{ text: res.outputFiles[0].text }] }))
  const bundle = await cachedPersonalBundle
  const state = { calls: [] as Array<Record<string, unknown>>, errors: [] as string[], losePrepare: false, requestId: '', stage: 'prepared', taskMode: false, contextConfirmed: false, confirmedContext: 'loaded' as 'loaded' | 'inherited' }
  const sessionAdapterId = options?.adapterId ?? 'chrys'
  const snapshotV12 = { provider: 'data-platform-server', snapshotId: 'fixed-version-v12', bindingId: 'cloud-one', scopeRevision: 1, streamId: 'stream-one', sourceRevision: 12, root: { kind: 'page', sha256: 'c'.repeat(64), sizeBytes: 180 }, descriptor: { selection: 'entire-session', complete: true, native: { format: 'icode-session-json' } } }
  const snapshot = { provider: 'data-platform-server', snapshotId: 'fixed-version', bindingId: 'cloud-one', scopeRevision: 1, streamId: 'stream-one', sourceRevision: 13, root: { kind: 'page', sha256: 'b'.repeat(64), sizeBytes: 200 }, descriptor: { selection: 'entire-session', complete: true, native: { format: 'icode-session-json' } } }
  const session = { sessionId: 'cloud-one', scope: { kind: 'project-session', projectId: 'project-one' }, bindingId: 'cloud-one', scopeRevision: 1, streamId: 'stream-one', title: '排查结论', ownerId: 'author', selection: 'entire-session', identity: { adapterId: sessionAdapterId, instanceId: 'sender', nativeSessionId: 'native-one', workspaceId: 'workspace' }, ...(options?.pendingSnapshot ? { pendingPublication: { state: 'pending' } } : { latestReadySnapshotRef: snapshot, syncedAt: '2026-11-15T00:00:00Z' }), ...(options?.withText ? { hasTextIndex: true, textVersion: 'qa-1', textSyncedAt: '2026-11-16T08:00:00Z' } : {}), ...(options?.multiTask ? { taskRefs: [
    { taskId: 'task-1', taskTitle: '验证任务', nodeId: 'first', nodeTitle: '开发' },
    { taskId: 'task-2', taskTitle: '接收任务', nodeId: 'second', nodeTitle: '测试', taskUpdatedAt: '2026-11-17T08:00:00Z' },
  ] } : {}), ...(options?.touchedFiles ? { touchedFiles: options.touchedFiles } : {}) }
  const defaultDomainSessions: Array<Record<string, unknown>> = [
    {
      sessionId: 'cloud-one',
      projectSessionId: 'cloud-one',
      nativeSessionId: 'native-one',
      title: '排查结论',
      authorId: 'author',
      adapterId: sessionAdapterId,
      tool: sessionAdapterId,
      sourceKind: 'shared-snapshot',
      snapshotState: 'synced',
      latestRevision: 13,
      turnCount: 13,
      cwd: '/work/project',
      latestPreview: '继承的第 1 轮历史',
      touchedFiles: options?.touchedFiles ?? [],
      domainKey: null,
      relatedDomainKeys: [],
      attributionSource: 'project-fallback',
      meaningful: true,
      taskRefs: [],
      claimedAt: '2026-11-15T00:00:00Z',
      syncedAt: '2026-11-15T00:00:00Z',
      updatedAt: '2026-11-15T00:00:00Z',
      createdAt: '2026-11-15T00:00:00Z',
    },
  ]
  const unsyncedSession = { sessionId: 'cloud-unsynced', scope: { kind: 'project-session', projectId: 'project-one' }, bindingId: 'cloud-unsynced', scopeRevision: 1, streamId: 'stream-unsynced', title: '同步失败会话', ownerId: personalUiFixtureIdentity.subject, selection: 'entire-session', identity: { adapterId: 'chrys', instanceId: 'sender', nativeSessionId: 'native-unsynced', workspaceId: 'workspace' } }
  const owner = { adapterId: 'chrys', instanceId: 'local-instance', environment: 'local' }
  const receipt = () => ({ requestId: state.requestId, stage: state.stage, historyLoaded: ['loaded', 'opened'].includes(state.stage), native: { sessionId: 'new-native', cwd: '/work/project' }, ...(state.taskMode && state.stage === 'loaded' ? { taskContext: { preparation: 'prepared', context: state.contextConfirmed ? state.confirmedContext : 'awaiting-read', start: 'started', association: { status: state.contextConfirmed ? 'linked' : 'not-linked' } } } : {}) })
  function reply(command: Record<string, unknown>): unknown {
    switch (command.action) {
      case 'project.list': return { projects: [
        { project: { projectId: 'project-one', name: '企业级全链路研发协作与发布管控平台' } },
        { project: { projectId: 'project-two', name: '多团队智能体工作流治理中心' } },
      ] }
      case 'project.blueprint.get': return {
        contractVersion: 1,
        subject: 'reader',
        projectId: String(command.projectId),
        blueprint: {
          blueprintId: 'bp-1',
          domains: [
            { key: 'pay-domain', title: '支付网关' },
            { key: 'auth-domain', title: '认证与账号' },
          ],
        },
        permissions: { read: true, publish: true },
      }
      case 'project-session.query': return {
        contractVersion: 1,
        subject: 'reader',
        projectId: String(command.projectId),
        domainKey: command.domainKey ?? null,
        activityIndexes: [],
        sessions: defaultDomainSessions,
        hasMore: false,
        nextCursor: null,
        facets: {
          total: defaultDomainSessions.length,
          mineCount: 0,
          linkedCount: 0,
          unlinkedCount: defaultDomainSessions.length,
          sharedSnapshotCount: defaultDomainSessions.length,
          domainIndexedCount: 0,
          byDomain: {},
          byAdapter: { icode: defaultDomainSessions.length },
        },
      }
      case 'project-session.list': return { sessions: [session] }
      case 'project-session.get': return command.sessionId === 'cloud-unsynced' ? unsyncedSession : session
      case 'project-session.versions.list': return {
        versions: [
          { snapshotRef: snapshot, syncedAt: '2026-11-15T00:00:00Z' },
          { snapshotRef: snapshotV12, syncedAt: '2026-11-14T23:00:00Z' },
        ],
      }
      case 'shared-session.queue.status': return { jobs: [{ bindingId: 'cloud-unsynced', streamId: 'stream-unsynced', lastError: 'network-upload-failed' }], sources: {}, captures: {} }
      case 'status': return { consent: { enabled: true }, auth: 'ready', server: 'ready', sync: { running: false }, queue: { prepared: 0, sending: 0, failed: 1, conflict: 0 } }
      case 'project-session.text.read': {
        const question = { role: 'user', turnNumber: 1, turnId: 'question', content: '继承的第 1 轮历史', phase: 'unknown' }
        const progress = { role: 'assistant', turnNumber: 1, turnId: 'progress', content: '排查中间步骤', phase: 'progress' }
        if (command.cursor === 'progress') return { version: 'qa-1', sourceRevision: 1, turns: [progress] }
        if (command.cursor === 'earlier') return { version: 'qa-1', sourceRevision: 1, turns: [{ ...question, turnId: 'earlier', content: '更早的问题' }] }
        if (command.view !== 'qa') return { version: 'qa-1', sourceRevision: 1, turns: [question, progress] }
        return { version: 'qa-1', sourceRevision: 1, turns: [{ ...question, progressCount: 1, progressCursor: 'progress' }, { role: 'assistant', turnNumber: 1, turnId: 'final', content: '本轮最终答复', phase: 'final' }], nextCursor: 'earlier' }
      }
      case 'project-session.read': return { state: 'ready', messages: command.offset ? [{ role: 'assistant', content: '接收者新增的第 13 轮' }] : initialMessages ?? [{ role: 'user', content: '继承的第 1 轮历史' }], total: 13, ...(command.offset ? {} : { next: 12 }) }
      case 'project-session.children.get': return { children: [] }
      case 'shared-session.lineage.origin.get': return { parent: null }
      case 'project-session.options': return { instances: [{ owner, nativeFormats: options?.nativeDisabled ? [] : ['icode-session-json'], name: '本机 iCode', selected: true, configuration: { role: 'agent', model: 'model', roleLabel: 'Code', modelLabel: 'DeepSeek' } }], bindings: [{ projectId: 'project-one', bindingId: 'binding-one', revision: 1, root: '/work/project' }], selection: { bindingId: 'binding-one' }, sources: [{ sessionId: 'local-one', title: '本地独立会话', owner, workspaceId: 'binding-one' }] }
      case 'project-session.assign': return { scope: session.scope, bindingId: 'local-one', scopeRevision: 1 }
      case 'task.summary.get': return {
        subject: 'reader', task: { ...(command.scope as object), title: '接收任务', updatedAt: '2026-11-19T08:00:00Z' },
        nodes: [{ nodeId: 'second', title: '测试' }],
      }
      case 'task.session.fork.prepare':
      case 'project-session.fork.prepare':
        state.taskMode = command.action === 'task.session.fork.prepare'
        if (state.requestId && state.requestId !== command.requestId) throw new Error('Fork identity changed after retry')
        if (command.mode === 'qa') {
          if (command.textVersion !== 'qa-1' || 'snapshotId' in command) throw new Error('Failed to pin QA version')
        } else if (command.mode !== 'native' || command.snapshotId !== 'fixed-version' || 'textVersion' in command) throw new Error('Fork did not pin displayed version')
        if (Object.keys(command.configuration as Record<string, unknown>).sort().join(',') !== 'model,role') throw Object.assign(new Error('Invalid project session fields'), { status: 400 })
        state.requestId = String(command.requestId)
        if (state.losePrepare) { state.losePrepare = false; throw Object.assign(new Error('Response lost after session creation'), { status: 503 }) }
        return receipt()
      case 'task.session.fork.get':
      case 'project-session.fork.get': return receipt()
      case 'task.session.fork.load':
      case 'project-session.fork.load': state.stage = 'loaded'; return receipt()
      case 'task.session.fork.open': return receipt()
      case 'project-session.fork.open': state.stage = 'opened'; return receipt()
      default: throw new Error(`Unexpected project session command ${String(command.action)}`)
    }
  }
  const operations = new UiOperations()
  const server = createServer((request, response) => {
    if (request.url === '/fixture.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].text); return }
    if (request.url?.startsWith('/api/otlp/')) { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (request.url?.startsWith('/api/bundles/')) { let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => { try { const wire = JSON.parse(body); if (JSON.parse(String(request.headers['x-icode-expected-identity'])).subject !== 'reader') throw new Error('Identity not pinned'); const perform = (command: Record<string, unknown>) => { state.calls.push(command); return reply(command) }; const result = wire.action === 'ui.submit' ? operations.submit(async () => perform(wire.command)) : wire.action === 'ui.result' ? operations.read(wire.id) : perform(wire); response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result })) } catch (error) { response.writeHead((error as { status?: number }).status ?? 400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) })) } }); return }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  })
  return { state, ...await launchReader(server, state.errors) }
}
async function openNative(page: Awaited<ReturnType<typeof setup>>['page']) {
  await page.getByRole('button', { name: '更多会话操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '查看原生记录', exact: true }).click()
}

caseTest('project session reader keeps business replies visible and technical message parts available on demand', { category: 'unit', reason: 'The native reader preserves content types so reasoning and tool payloads do not displace the shared business conversation; expanding details must retain their complete text.' }, async () => {
  const fixture = await setup([{ role: 'assistant', content: '完整记录中的思考、工具与结论', parts: [
    { type: 'text_reasoning', text: 'Internal reasoning retained for inspection.' },
    { type: 'function_call', name: 'read_fixed_context', text: 'read_fixed_context({"operation":"bind"})' },
    { type: 'text', text: '业务结论：交付已核验，可以继续验收。' },
  ] }, { role: 'tool', content: 'Tool result: {"requestId":"original-request","sha256":"original-sha"}' }, { role: 'user', content: '原始长会话内容完整保留。'.repeat(1000) }])
  try {
    await fixture.page.goto(fixture.url)
    await fixture.page.getByRole('button', { name: '排查结论', exact: true }).click()
    await fixture.page.getByText('业务结论：交付已核验，可以继续验收。', { exact: true }).waitFor()
    for (const text of ['Internal reasoning retained for inspection.', 'read_fixed_context({"operation":"bind"})', 'Tool result: {"requestId":"original-request","sha256":"original-sha"}']) checkpoint.equal(await fixture.page.getByText(text, { exact: true }).isVisible(), false)
    await fixture.page.getByRole('button', { name: '思考过程', exact: true }).click()
    await fixture.page.getByText('Internal reasoning retained for inspection.', { exact: true }).waitFor()
    await fixture.page.getByRole('button', { name: '工具调用：read_fixed_context', exact: true }).click()
    await fixture.page.getByText('read_fixed_context({"operation":"bind"})', { exact: true }).waitFor()
    await fixture.page.getByRole('button', { name: '工具结果', exact: true }).click()
    await fixture.page.getByText('Tool result: {"requestId":"original-request","sha256":"original-sha"}', { exact: true }).waitFor()
    const continuation = await fixture.page.getByRole('button', { name: '从此会话继续', exact: true }).boundingBox()
    checkpoint.ok(continuation && continuation.y >= 0 && continuation.y + continuation.height <= fixture.page.viewportSize()!.height, 'long shared history scrolls within the reader while its continuation action stays in the viewport')
    checkpoint.deepEqual(fixture.state.errors, [])
  } finally { await fixture.close() }
})
caseTest('project session UI reads inherited history and forks the displayed fixed version without sharing authorization', { category: 'unit', timeout: 60_000, reason: 'Browser contract integration validates full-history navigation and independent continuation.' }, async () => {
  const fixture = await setup()
  try {
    await fixture.page.goto(fixture.url)
    await fixture.page.getByRole('button', { name: '排查结论', exact: true }).click({ timeout: 5000 }).catch(async cause => { throw new Error(`${cause} BODY:${await fixture.page.locator('body').innerText()} ERRORS:${JSON.stringify(fixture.state.errors)} CALLS:${JSON.stringify(fixture.state.calls)}`) })
    await fixture.page.getByText('继承的第 1 轮历史', { exact: true }).waitFor()
    await fixture.page.getByRole('button', { name: '继续阅读', exact: true }).click()
    await fixture.page.getByText('接收者新增的第 13 轮', { exact: true }).waitFor()
    await fixture.page.getByRole('button', { name: '从此会话继续', exact: true }).click()
    checkpoint.equal(await fixture.page.getByRole('radio', { name: /带入历史对话/ }).isDisabled(), true)
    checkpoint.equal(await fixture.page.getByRole('radio', { name: /原生接续/ }).isChecked(), false)
    checkpoint.equal(await fixture.page.getByRole('button', { name: '创建独立会话' }).isDisabled(), true)
    await fixture.page.getByText('原生接续', { exact: true }).click()
    await fixture.page.getByRole('button', { name: '创建独立会话', exact: true }).click()
    await fixture.page.getByRole('button', { name: /^完\s*成$/ }).waitFor({ timeout: 20_000 })
    checkpoint.equal(fixture.state.errors.length, 0); checkpoint.equal(fixture.state.calls.some(call => String(call.action).startsWith('session-share.')), false); checkpoint.equal(fixture.state.calls.filter(call => call.action === 'project-session.fork.prepare').length, 1); checkpoint.equal(fixture.state.stage, 'opened')
  } finally { await fixture.close() }
})
caseTest('project session UI preserves fork identity after lost response and page reload', { category: 'unit', timeout: 60_000, reason: 'Browser recovery must not create a second native session.' }, async () => {
  const fixture = await setup(); fixture.state.losePrepare = true
  try {
    await fixture.page.goto(fixture.url); await fixture.page.getByRole('button', { name: '排查结论', exact: true }).click({ timeout: 5000 }).catch(async cause => { throw new Error(`${cause} BODY:${await fixture.page.locator('body').innerText()} ERRORS:${JSON.stringify(fixture.state.errors)} CALLS:${JSON.stringify(fixture.state.calls)}`) }); await fixture.page.getByRole('button', { name: '从此会话继续', exact: true }).click(); await fixture.page.getByText('原生接续', { exact: true }).click(); await fixture.page.getByRole('button', { name: '创建独立会话', exact: true }).click()
    await fixture.page.getByText('Error: Response lost after session creation', { exact: true }).waitFor()
    const requestId = fixture.state.requestId
    await fixture.page.reload(); await fixture.page.getByRole('button', { name: '刷新启动状态', exact: true }).click()
    await fixture.page.getByRole('button', { name: /^完\s*成$/ }).waitFor({ timeout: 20_000 })
    checkpoint.equal(fixture.state.requestId, requestId); checkpoint.equal(fixture.state.calls.filter(call => call.action === 'project-session.fork.prepare').length, 1); checkpoint.equal(fixture.state.errors.length, 0)
  } finally { await fixture.close() }
})

caseTest('project session membership loss preserves the denial and hides internal error text', {
  category: 'unit', timeout: 30_000, reason: 'Both 403 envelopes should show the same translated error without exposing any conversation.',
}, async () => {
  const fixture = await setup(undefined, { withText: true })
  try {
    for (const code of ['permission-denied', 'forbidden']) {
      await fixture.page.route('**/api/bundles/**', async route => {
        const wire = route.request().postDataJSON()
        if ((wire.command ?? wire).action !== 'project-session.get') return route.continue()
        await route.fulfill({ status: 403, json: { code, error: 'internal membership required' } })
      })
      await fixture.page.goto(`${fixture.url}/#projects?project=project-one&tab=sessions&session=cloud-one`)
      await fixture.page.getByText(/当前账号无权访问此内容。/).first().waitFor({ timeout: 5000 })
      await fixture.page.getByText(/internal membership required|继承的第 1 轮历史/).waitFor({ state: 'detached' })
      await fixture.page.unroute('**/api/bundles/**')
      await fixture.page.goto('about:blank')
    }
  } finally { await fixture.close() }
})

caseTest('project session link opens the cloud conversation directly and survives reload without native setup', { category: 'unit', timeout: 30_000, reason: 'A recipient can open a normal project session link and read the synchronized history without a sender share action or local iCode.' }, async () => {
  const fixture = await setup(undefined, { withText: true })
  try {
    await fixture.page.goto(`${fixture.url}/#projects?project=project-one&tab=sessions&session=cloud-one`)
    await fixture.page.getByText('继承的第 1 轮历史', { exact: true }).waitFor()
    await fixture.page.reload()
    await fixture.page.getByText('继承的第 1 轮历史', { exact: true }).waitFor()
    checkpoint.equal(fixture.state.calls.filter(call => call.action === 'project-session.get').length, 2)
    checkpoint.equal(fixture.state.calls.some(call => call.action === 'project-session.options' || call.action === 'project-session.read' || String(call.action).startsWith('session-share.')), false)
    checkpoint.equal(fixture.state.errors.length, 0)
  } finally { await fixture.close() }
})

caseTest('QA reader pins one version across paging, progress, search and a selected task continuation', {
  category: 'unit', timeout: 30_000, reason: 'Browser interactions with a dual-format session must keep the chosen task target and never request the native snapshot for QA.',
}, async () => {
  const fixture = await setup(undefined, { withText: true, multiTask: true })
  const { page, state } = fixture
  state.contextConfirmed = true
  page.setDefaultTimeout(5000)
  try {
    await page.goto(fixture.url)
    await page.getByRole('button', { name: '排查结论', exact: true }).click()
    await page.getByText('本轮最终答复', { exact: true }).waitFor()
    checkpoint.equal(await page.getByText('排查中间步骤').count(), 0)
    const reads = () => state.calls.filter(call => call.action === 'project-session.text.read')
    checkpoint.equal(reads().length, 1)
    checkpoint.equal(reads()[0]?.view, 'qa')
    checkpoint.equal(reads()[0]?.lastTurns, 30)
    checkpoint.equal(reads()[0]?.version, 'qa-1')
    await page.getByRole('button', { name: '中间进展（1）' }).click()
    await page.getByText('排查中间步骤').waitFor()
    checkpoint.equal(reads()[1]?.cursor, 'progress')
    await page.getByRole('button', { name: '查看更早的对话' }).click()
    await page.getByText('更早的问题').waitFor()
    checkpoint.equal(reads()[2]?.cursor, 'earlier')
    checkpoint.equal(reads().slice(1).some(item => 'view' in item || 'version' in item || 'lastTurns' in item), false)
    const search = page.getByPlaceholder('查找本次对话')
    checkpoint.equal(await search.count(), 0)
    await page.getByRole('button', { name: '查找对话' }).click()
    await search.fill('中间步骤')
    await search.press('Enter')
    await page.getByText('本轮最终答复').waitFor({ state: 'hidden' })
    await page.getByText('排查中间步骤').waitFor()
    checkpoint.equal(reads()[3]?.version, 'qa-1')
    await page.getByRole('button', { name: '结束查找' }).click()
    await page.getByText('本轮最终答复').waitFor()
    checkpoint.equal(state.calls.some(call => String(call.action).includes('.fork.')), false)
    await page.getByRole('button', { name: '从此会话继续', exact: true }).click()
    checkpoint.equal(await page.getByRole('radio', { name: /带入历史对话/ }).isChecked(), true)
    const create = page.getByRole('button', { name: '创建独立会话' })
    checkpoint.equal(await create.isDisabled(), true)
    checkpoint.equal(state.calls.some(call => call.action === 'task.summary.get'), false)
    const dropdown = await openAntdSelectDropdown(page, page.getByRole('combobox', { name: '选择接续目标' }))
    await dropdown.getByText('接收任务 / 测试').click()
    await page.getByText(/任务更新于 2026-11-/).waitFor()
    checkpoint.deepEqual(state.calls.filter(call => call.action === 'task.summary.get').map(call => call.scope), [{ projectId: 'project-one', taskId: 'task-2' }])
    await page.getByText(/会话同步于/).waitFor()
    await create.click()
    await page.getByRole('button', { name: /^完\s*成$/ }).waitFor()
    const command = state.calls.find(call => call.action === 'task.session.fork.prepare')!
    checkpoint.equal(command.mode, 'qa')
    checkpoint.equal(command.textVersion, 'qa-1')
    checkpoint.equal('snapshotId' in command, false)
    const target = command.targetScope as Record<string, string>
    checkpoint.equal(target.taskId, 'task-2')
    checkpoint.equal(target.nodeId, 'second')
    checkpoint.equal(state.calls.some(call => call.action === 'project-session.read' || call.action === 'project-session.versions.list'), false)
    checkpoint.deepEqual(state.errors, [])
  } finally { await fixture.close() }
})

caseTest('pending native upload or incompatible Agent leaves QA available and native disabled', {
  category: 'unit', timeout: 30_000, reason: 'A readable QA version does not imply access to native data or import capability.',
}, async () => {
  for (const pendingSnapshot of [true, false]) {
    const fixture = await setup(undefined, { withText: true, pendingSnapshot, nativeDisabled: !pendingSnapshot })
    const { page, state } = fixture
    page.setDefaultTimeout(5000)
    try {
      await page.goto(fixture.url)
      await page.getByRole('button', { name: /^继\s*续$/ }).click()
      await page.getByText(pendingSnapshot ? '原生记录尚未就绪' : '所选 Agent 不支持导入此原生记录').waitFor()
      checkpoint.equal(await page.getByRole('radio', { name: /原生接续/ }).isDisabled(), true)
      checkpoint.equal(await page.getByRole('radio', { name: /带入历史对话/ }).isChecked(), true)
      await page.getByRole('button', { name: '创建独立会话' }).click()
      await page.getByRole('button', { name: /^完\s*成$/ }).waitFor()
      checkpoint.equal(state.calls.find(call => call.action === 'project-session.fork.prepare')?.mode, 'qa')
      checkpoint.equal(state.calls.some(call => call.action === 'project-session.read'), false)
      checkpoint.deepEqual(state.errors, [])
    } finally { await fixture.close() }
  }
})

caseTest('task continuation waits for current context and task association after native history loads', {category:'unit',timeout:30000,reason:'The shared reader must preserve the target node and must not claim task continuation complete merely because native history has loaded.'}, async () => {
  const fixture = await setup()
  try {
    await fixture.page.goto(`${fixture.url}/?task=1`)
    await fixture.page.getByText('继承的第 1 轮历史',{exact:true}).waitFor()
    await fixture.page.getByRole('button',{name:'从此会话继续',exact:true}).click()
    await fixture.page.getByText('原生接续', { exact: true }).click()
    await fixture.page.getByRole('button',{name:'创建独立会话',exact:true}).click()
    await fixture.page.getByText('任务上下文需要处理',{exact:true}).waitFor()
    checkpoint.equal(await fixture.page.getByRole('button',{name:/^完\s*成$/}).count(),0)
    const original=fixture.state.calls.find(call=>call.action==='task.session.fork.prepare')!
    checkpoint.equal((original.targetScope as Record<string,unknown>).nodeId,'node-one')
    checkpoint.equal(fixture.state.calls.some(call=>call.action==='project-session.fork.open'),false)
    fixture.state.contextConfirmed=true
    await fixture.page.getByRole('button',{name:'打开新会话',exact:true}).click()
    await fixture.page.getByRole('button',{name:/^完\s*成$/}).waitFor()
    checkpoint.equal(fixture.state.calls.find(call=>call.action==='task.session.fork.open')?.requestId,original.requestId)
    checkpoint.equal(fixture.state.errors.length,0)
  } finally {await fixture.close()}
})

caseTest('task fork completion keeps its durable receipt until native startup is confirmed', {category:'unit',reason:'Loaded history and a task association alone cannot erase the recovery operation before the task context native startup is confirmed.'},async()=>{
  const {ProjectForkOperation}=await import('../../../domain/session-management/src/client/ui/project-session-operation.js')
  const values=new Map<string,string>(), storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>{values.set(key,value)},removeItem:(key:string)=>{values.delete(key)}}
  let started=false
  const operation=new ProjectForkOperation('task-fork',storage,async command=>({requestId:command.requestId,stage:'opened',taskContext:{context:'loaded',start:started?'started':'unknown',association:{status:'linked'}}}),'p','task.session.fork')
  await operation.prepare({sessionId:'source',snapshotId:'fixed'})
  checkpoint.throws(()=>operation.finish(),/尚未完成/);checkpoint.equal(values.size,1)
  started=true;await operation.observe('open');operation.finish();checkpoint.equal(values.size,0)
})

caseTest('project fork discardFailed clears only terminal failed receipts while protecting unknown states', {
  category: 'unit',
  reason: 'Verifies users can recover from terminal fork stage=failed receipts while load-unknown/open-unknown/preparing receipts remain protected from duplicate creation.',
}, async () => {
  const { ProjectForkOperation } = await import('../../../domain/session-management/src/client/ui/project-session-operation.js')
  const values = new Map<string, string>()
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  let stage = 'load-unknown'
  const operation = new ProjectForkOperation('fork-discard', storage, async command => ({ requestId: command.requestId, stage }), 'p', 'task.session.fork')
  await operation.prepare({ sessionId: 'source', snapshotId: 'fixed' })
  checkpoint.throws(() => operation.discardFailed(), /仅已明确失败/)
  checkpoint.equal(values.size, 1)
  stage = 'failed'
  await operation.observe('get')
  operation.discardFailed()
  checkpoint.equal(values.size, 0)
  checkpoint.equal(operation.value, undefined)
})

caseTest('P0-2: project session picker auto-selects project and uses wide popup without severe truncation', {
  category: 'unit',
  timeout: 30_000,
  reason: 'Verifies ProjectSessionEntryPoint pre-selects the first available project and renders an untruncated dropdown popup (>= 300px) with search.',
}, async () => {
  const fixture = await setup()
  try {
    await fixture.page.goto(`${fixture.url}/?picker=1`)
    await fixture.page.getByText('排查结论', { exact: true }).waitFor()
    const select = fixture.page.locator('.ant-select').first()
    const triggerBox = await select.boundingBox()
    checkpoint.ok(triggerBox && triggerBox.width >= 260, `project select trigger too narrow: ${triggerBox?.width}`)
    const dropdown = await openAntdSelectDropdown(fixture.page, select)
    await dropdown.getByText('多团队智能体工作流治理中心', { exact: true }).waitFor()
    const popupBox = await dropdown.boundingBox()
    checkpoint.ok(popupBox && popupBox.width >= 300, `project dropdown popup truncated: ${popupBox?.width}`)
    checkpoint.equal(fixture.state.errors.length, 0)
  } finally { await fixture.close() }
})

caseTest('P1-1: unsynced project session detail surfaces sync failure and disables latest-version action without stuck loading', {
  category: 'unit',
  timeout: 30_000,
  reason: 'Verifies SessionDetail without a synced snapshot shows sync failure summary and sync-management link, disables 查看最新版本, and does not leave action buttons stuck in loading state.',
}, async () => {
  const fixture = await setup()
  try {
    await fixture.page.goto(`${fixture.url}/?unsynced=1`)
    await fixture.page.getByText('会话同步失败', { exact: true }).waitFor()
    await fixture.page.getByText('network-upload-failed', { exact: true }).waitFor()
    checkpoint.ok(await fixture.page.locator('a[href="#agent-sessions?tab=sync"]').count() >= 1)
    const latestBtn = fixture.page.getByRole('button', { name: '查看最新版本', exact: true })
    checkpoint.equal(await latestBtn.count(), 0)
    await fixture.page.getByRole('button', { name: '更多会话操作' }).click()
    const revokeBtn = fixture.page.getByRole('menuitem', { name: '移出项目（转为个人）', exact: true })
    checkpoint.equal((await revokeBtn.getAttribute('class') ?? '').includes('ant-btn-loading'), false)
    const continueBtn = fixture.page.getByRole('button', { name: '从此会话继续', exact: true })
    checkpoint.equal(await continueBtn.isDisabled(), true)
    checkpoint.equal(fixture.state.errors.length, 0)
  } finally { await fixture.close() }
})

caseTest('Track B: fork UI auto-progresses across preparing/load-unknown/open-unknown without false warnings, overlapping buttons, or 30s timeout', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Verifies one-click cross-machine fork smoothly advances through async background stages with widened long-call timeout headers, zero false orange alerts, and renders lineage badges in project sessions.',
}, async () => {
  const { resolveForkProgress, FORK_STAGE_POLL_INTERVAL_MS } = await import('../../../domain/session-management/src/client/ui/project-session-operation.js')
  checkpoint.equal(FORK_STAGE_POLL_INTERVAL_MS, 200)
  checkpoint.deepEqual(resolveForkProgress({ hasPending: true, stage: 'load-unknown', done: false, isFailed: false, taskBlocked: false, error: '', activeFlow: true, pollExhausted: false }), { mode: 'creating', autoStep: { kind: 'observe', step: 'get', delayMs: FORK_STAGE_POLL_INTERVAL_MS } })
  checkpoint.deepEqual(resolveForkProgress({ hasPending: true, stage: 'load-unknown', done: false, isFailed: false, taskBlocked: false, error: '', activeFlow: false, pollExhausted: false }), { mode: 'unknown' })
  checkpoint.deepEqual(resolveForkProgress({ hasPending: true, stage: 'open-unknown', done: false, isFailed: false, taskBlocked: false, error: '', activeFlow: true, pollExhausted: false }), { mode: 'creating', autoStep: { kind: 'observe', step: 'get', delayMs: FORK_STAGE_POLL_INTERVAL_MS } })
  checkpoint.deepEqual(resolveForkProgress({ hasPending: true, stage: 'preparing', done: false, isFailed: false, taskBlocked: false, error: '', activeFlow: true, pollExhausted: true }), { mode: 'unknown' })

  const bundle = await cachedPersonalBundle!
  const calls: Array<{ action: string; timeoutHeader?: string }> = []
  const errors: string[] = []
  let requestId = ''
  let stage = 'preparing'
  let preparePolls = 0
  let loadPolls = 0
  let confirmOpen = false
  const snapshot = { provider: 'data-platform-server', snapshotId: 'fixed-version', bindingId: 'cloud-one', scopeRevision: 1, streamId: 'stream-one', sourceRevision: 13, root: { kind: 'page', sha256: 'b'.repeat(64), sizeBytes: 200 }, descriptor: { selection: 'entire-session', complete: true, native: { format: 'icode-session-json' } } }
  const parentSession = { sessionId: 'cloud-one', scope: { kind: 'project-session', projectId: 'project-one' }, bindingId: 'cloud-one', scopeRevision: 1, streamId: 'stream-one', title: '原始排查会话', ownerId: 'author', selection: 'entire-session', identity: { adapterId: 'chrys', instanceId: 'sender', nativeSessionId: 'native-one', workspaceId: 'workspace' }, latestReadySnapshotRef: snapshot, syncedAt: '2026-11-15T00:00:00Z' }
  const derivedSession = {
    sessionId: 'cloud-derived',
    scope: { kind: 'project-session', projectId: 'project-one' },
    bindingId: 'cloud-derived',
    scopeRevision: 1,
    streamId: 'stream-derived',
    title: '续作分析会话',
    ownerId: personalUiFixtureIdentity.subject,
    selection: 'entire-session',
    identity: { adapterId: 'chrys', instanceId: 'receiver', nativeSessionId: 'native-derived', workspaceId: 'workspace' },
    latestReadySnapshotRef: snapshot,
    syncedAt: '2026-11-15T01:00:00Z',
    continuedFrom: { sessionId: 'cloud-one', snapshotId: 'fixed-version', streamId: 'stream-one', sourceRevision: 13, originAuthorId: 'author', originTitle: '原始排查会话', origin: 'import' as const },
  }
  const owner = { adapterId: 'chrys', instanceId: 'local-instance', environment: 'local' }
  const receipt = () => ({ requestId, stage, historyLoaded: ['loaded', 'opened', 'open-unknown'].includes(stage), native: { sessionId: 'new-native', cwd: '/work/project' } })
  const operations = new UiOperations()
  const server = createServer((request, response) => {
    if (request.url === '/fixture.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].text); return }
    if (request.url?.startsWith('/api/otlp/')) { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (request.url?.startsWith('/api/bundles/')) {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', async () => {
        try {
          const wire = JSON.parse(body)
          const perform = async (command: Record<string, unknown>) => {
            const action = String(command.action)
            calls.push({ action, timeoutHeader: typeof request.headers['x-icode-business-call-timeout-ms'] === 'string' ? request.headers['x-icode-business-call-timeout-ms'] : undefined })
            let result: unknown
            if (action === 'project.blueprint.get') result = { contractVersion: 1, subject: 'reader', projectId: 'project-one', blueprint: null, permissions: { read: true, publish: true } }
            else if (action === 'project-session.query') result = {
              contractVersion: 1,
              subject: 'reader',
              projectId: 'project-one',
              domainKey: null,
              activityIndexes: [],
              sessions: [
                {
                  sessionId: 'cloud-one',
                  projectSessionId: 'cloud-one',
                  nativeSessionId: 'native-one',
                  title: '原始排查会话',
                  authorId: 'author',
                  adapterId: 'icode',
                  tool: 'chrys',
                  sourceKind: 'shared-snapshot',
                  snapshotState: 'synced',
                  latestRevision: 13,
                  turnCount: 8,
                  latestPreview: '',
                  touchedFiles: [],
                  domainKey: null,
                  relatedDomainKeys: [],
                  attributionSource: 'project-fallback',
                  meaningful: true,
                  taskRefs: [],
                  lineage: { childCount: 1 },
                  syncedAt: '2026-11-15T00:00:00Z',
                  updatedAt: '2026-11-15T00:00:00Z',
                  createdAt: '2026-11-15T00:00:00Z',
                },
                {
                  sessionId: 'cloud-derived',
                  projectSessionId: 'cloud-derived',
                  nativeSessionId: 'native-derived',
                  title: '派生排查会话',
                  authorId: 'reader',
                  adapterId: 'icode',
                  tool: 'chrys',
                  sourceKind: 'shared-snapshot',
                  snapshotState: 'synced',
                  latestRevision: 13,
                  turnCount: 3,
                  latestPreview: '',
                  touchedFiles: [],
                  domainKey: null,
                  relatedDomainKeys: [],
                  attributionSource: 'project-fallback',
                  meaningful: true,
                  taskRefs: [],
                  lineage: { parentSessionId: 'cloud-one', parentAuthorId: 'author', parentTitle: '原始排查会话', parentRevision: 13, childCount: 0 },
                  syncedAt: '2026-11-15T01:00:00Z',
                  updatedAt: '2026-11-15T01:00:00Z',
                  createdAt: '2026-11-15T01:00:00Z',
                },
              ],
              hasMore: false,
              nextCursor: null,
            }
            else if (action === 'project-session.list') result = { sessions: [parentSession, derivedSession] }
            else if (action === 'project-session.get') result = command.sessionId === 'cloud-derived' ? derivedSession : parentSession
            else if (action === 'project-session.read') result = { state: 'ready', messages: [{ role: 'user', content: '历史消息' }], total: 1 }
            else if (action === 'project-session.children.get') result = { children: [] }
            else if (action === 'shared-session.lineage.origin.get') result = { parent: null }
            else if (action === 'project-session.options') result = { instances: [{ owner, nativeFormats: ['icode-session-json'], name: '本机 iCode', selected: true, configuration: { role: 'agent', model: 'model', roleLabel: 'Code', modelLabel: 'DeepSeek' } }], bindings: [{ projectId: 'project-one', bindingId: 'binding-one', revision: 1, root: '/work/project' }], selection: { bindingId: 'binding-one' }, sources: [] }
            else if (action === 'project-session.fork.prepare') { requestId = String(command.requestId); stage = 'preparing'; result = receipt() }
            else if (action === 'project-session.fork.load') { stage = 'load-unknown'; result = receipt() }
            else if (action === 'project-session.fork.open') { stage = 'open-unknown'; result = receipt() }
            else if (action === 'project-session.fork.get') {
              if (stage === 'preparing' && ++preparePolls >= 1) stage = 'prepared'
              else if (stage === 'load-unknown' && ++loadPolls >= 1) stage = 'loaded'
              else if (stage === 'open-unknown' && confirmOpen) stage = 'opened'
              result = receipt()
            } else throw new Error(`Unexpected action ${action}`)
            return result
          }
          const result = wire.action === 'ui.submit'
            ? operations.submit(() => perform(wire.command))
            : wire.action === 'ui.result'
              ? operations.read(wire.id)
              : await perform(wire)
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
        } catch (error) {
          response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }))
        }
      })
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  })
  const reader = await launchReader(server, errors)
  const { page } = reader
  try {
    await page.goto(reader.url)
    await page.getByText('派生自 成员 A', { exact: true }).waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: '原始排查会话' }).click()
    await page.getByRole('button', { name: '从此会话继续', exact: true }).click()
    await page.getByText('原生接续', { exact: true }).click()
    await page.getByRole('button', { name: '创建独立会话', exact: true }).click()
    await page.getByText(/正在打开窗口，已等待 [1-9]\d* 秒/).waitFor({ timeout: 15_000 })
    await assertLocatorDisabled(page.getByRole('button', { name: '正在打开…', exact: true }))
    confirmOpen = true
    await page.getByRole('button', { name: /^完\s*成$/ }).waitFor({ timeout: 15_000 })
    await assertLocatorCount(page.getByText(/正在打开窗口，已等待/), 0)
    await assertLocatorCount(page.getByText('暂未收到启动确认'), 0)
    await assertLocatorCount(page.getByRole('button', { name: '继续准备' }), 0)
    const prepareCall = calls.find(item => item.action === 'project-session.fork.prepare')
    const loadCall = calls.find(item => item.action === 'project-session.fork.load')
    const openCall = calls.find(item => item.action === 'project-session.fork.open')
    const getCalls = calls.filter(item => item.action === 'project-session.fork.get')
    checkpoint.equal(prepareCall?.timeoutHeader, undefined)
    checkpoint.equal(loadCall?.timeoutHeader, undefined)
    checkpoint.equal(openCall?.timeoutHeader, undefined)
    checkpoint.ok(getCalls.length >= 3 && getCalls.every(item => item.timeoutHeader === undefined))
    checkpoint.equal(errors.length, 0)
  } finally {
    await reader.close()
  }
})

const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex')

caseTest('Track B: SessionMaterializer downloads multi-chunk snapshots concurrently in one shot with strict digest and release cleanup', {
  category: 'unit',
  reason: 'Verifies concurrent chunk downloads (<= 3), single-shot materialization without artificial preparing pause, exact SHA-256 checks, and guaranteed content.release cleanup on partial failure.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'track-b-materialize-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const doc = {
    meta: { schema_version: 1, session_id: 'native-multi', kind: 'chat', primary_cwd: '/work/src' },
    session_checkpoint_id: 'cp-multi',
    state: { turn_counter: 2, messages: [{ contents: [{ type: 'text', text: 'payload-'.repeat(400) }] }], compressed_msgs: [] },
  }
  const fullBytes = Buffer.from(JSON.stringify(doc), 'utf8')
  const chunkSize = Math.ceil(fullBytes.length / 5)
  const chunkBuffers: Buffer[] = []
  for (let offset = 0; offset < fullBytes.length; offset += chunkSize) chunkBuffers.push(fullBytes.subarray(offset, offset + chunkSize))
  const children = chunkBuffers.map(buf => ({ kind: 'chunk' as const, sha256: sha(buf), sizeBytes: buf.length }))
  const pageObj = { schema: 'shared-session.page.v1', level: 0, children }
  const pageBytes = Buffer.from(JSON.stringify(pageObj), 'utf8')
  const rootRef = { kind: 'page' as const, sha256: sha(pageBytes), sizeBytes: pageBytes.length }
  const objectsBySha = new Map<string, Buffer>([[rootRef.sha256, pageBytes], ...children.map((c, idx) => [c.sha256, chunkBuffers[idx]!] as const)])
  const identity = { contractVersion: 1 as const, subject: 'member-b', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const snapshotRef = {
    provider: 'data-platform-server' as const,
    snapshotId: 'snap-multi',
    bindingId: 'ps-1',
    scopeRevision: 1,
    streamId: 'stream-1',
    sourceRevision: 1,
    root: rootRef,
    descriptor: {
      mode: 'full-stream' as const,
      format: 'icode-session-json/v1',
      checkpoint: 'cp-multi',
      branchId: 'cp-multi',
      selection: 'entire-session' as const,
      complete: true as const,
      native: { format: 'icode-session-json' as const, schemaVersion: 1 as const, sessionId: 'native-multi', checkpoint: 'cp-multi', sha256: sha(fullBytes), bytes: fullBytes.length, turnCounter: 2, completeness: 'saved-native-state' as const, history: 'current-saved-branch' as const },
      source: { cwd: '/work/src', deviceId: 'dev-1' },
    },
  }
  const context = { scope: { kind: 'project-session' as const, projectId: 'proj-1' }, bindingId: 'ps-1', scopeRevision: 1 }
  let inFlight = 0, maxInFlight = 0, downloadSeq = 0, identityChecks = 0, failChunkSha = ''
  const activeDownloads = new Set<string>()
  const call = async (_component: string, raw: unknown): Promise<unknown> => {
    const cmd = raw as Record<string, any>
    if (cmd.action === 'request-identity') { identityChecks++; return identity }
    if (cmd.action === 'invoke-bound') {
      if (cmd.componentId === 'session-management-server' && cmd.input.action === 'shared-session.snapshot.get') {
        return { snapshotRef, contributorId: 'author-a', transferGrant: { grantId: 'grant-multi', expiresAt: new Date(Date.now() + 60_000).toISOString() } }
      }
      if (cmd.componentId === 'data-platform-server' && cmd.input.action === 'shared-session.manifest.page.get') {
        checkpoint.equal(cmd.input.grantId, 'grant-multi')
        return { object: rootRef, page: pageObj }
      }
    }
    if (cmd.action === 'content.transfer.download') {
      checkpoint.equal(cmd.componentId, 'data-platform-server')
      checkpoint.equal(cmd.reference?.grantId, 'grant-multi')
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 15))
      inFlight--
      if (failChunkSha && cmd.sha256 === failChunkSha) throw new Error('simulated-chunk-download-error')
      const id = `dl-${++downloadSeq}`
      const filePath = join(root, `${id}.bin`)
      await writeFile(filePath, objectsBySha.get(cmd.sha256)!, { mode: 0o600 })
      activeDownloads.add(id)
      return { downloadId: id, path: filePath }
    }
    if (cmd.action === 'content.release') {
      activeDownloads.delete(cmd.downloadId)
      await rm(join(root, `${cmd.downloadId}.bin`), { force: true })
      return { released: true }
    }
    if (cmd.action === 'session.snapshot.verify') {
      const actual = await readFile(cmd.filePath)
      const actualSha = sha(actual)
      if (actualSha !== cmd.expected.sha256 || actual.length !== cmd.expected.bytes) {
        throw new Error('digest-mismatch')
      }
      return { ok: true, format: cmd.format, sha256: actualSha, bytes: actual.length }
    }
    throw new Error(`Unexpected call ${String(cmd.action)}`)
  }
  const materializer = new SessionMaterializer(join(root, 'fresh-session-data'))
  const ready = await materializer.prepare({ action: 'shared-session.materialize', requestId: 'req-fast', snapshotRef, context, expectedIdentity: identity }, call)
  checkpoint.equal(ready.state, 'ready', '5-chunk snapshot should materialize completely in a single prepare call')
  checkpoint.ok(maxInFlight >= 2 && maxInFlight <= 3, `expected bounded chunk concurrency 2..3, got ${maxInFlight}`)
  checkpoint.equal(activeDownloads.size, 0, 'all downloaded chunk receipts must be released')
  checkpoint.ok(identityChecks <= 3, `expected minimal request-identity IPC calls (<= 3), got ${identityChecks}`)
  checkpoint.deepEqual(JSON.parse(await readFile(ready.snapshot.path, 'utf8')), doc)

  failChunkSha = children[1]!.sha256
  await checkpoint.rejects(materializer.prepare({ action: 'shared-session.materialize', requestId: 'req-fail-batch', snapshotRef: { ...snapshotRef, descriptor: { ...snapshotRef.descriptor, native: { ...snapshotRef.descriptor.native, sha256: 'c'.repeat(64) } } }, context, expectedIdentity: identity }, call), /Fixed snapshot identity|simulated-chunk-download-error/)
  checkpoint.equal(activeDownloads.size, 0, 'sibling downloaded receipts must be released on failure')
})

function quotaSnapshot(id: string, bindingId: string, text: string) {
  const doc = {
    meta: { schema_version: 1, session_id: `native-${id}`, kind: 'chat', primary_cwd: '/work/src' },
    session_checkpoint_id: `cp-${id}`,
    state: { turn_counter: 1, messages: [{ contents: [{ type: 'text', text }] }], compressed_msgs: [] },
  }
  const fullBytes = Buffer.from(JSON.stringify(doc), 'utf8')
  const chunk = { kind: 'chunk' as const, sha256: sha(fullBytes), sizeBytes: fullBytes.length }
  const pageObj = { schema: 'shared-session.page.v1', level: 0, children: [chunk] }
  const pageBytes = Buffer.from(JSON.stringify(pageObj), 'utf8')
  const rootRef = { kind: 'page' as const, sha256: sha(pageBytes), sizeBytes: pageBytes.length }
  const snapshotRef = {
    provider: 'data-platform-server' as const,
    snapshotId: `snap-${id}`,
    bindingId,
    scopeRevision: 1,
    streamId: `stream-${id}`,
    sourceRevision: 1,
    root: rootRef,
    descriptor: {
      mode: 'full-stream' as const,
      format: 'icode-session-json/v1',
      checkpoint: `cp-${id}`,
      branchId: `cp-${id}`,
      selection: 'entire-session' as const,
      complete: true as const,
      native: { format: 'icode-session-json' as const, schemaVersion: 1 as const, sessionId: `native-${id}`, checkpoint: `cp-${id}`, sha256: sha(fullBytes), bytes: fullBytes.length, turnCounter: 1, completeness: 'saved-native-state' as const, history: 'current-saved-branch' as const },
      source: { cwd: '/work/src', deviceId: 'dev-1' },
    },
  }
  return { doc, fullBytes, pageObj, pageBytes, rootRef, snapshotRef }
}

type MaterializationIdentity = { subject: string; serviceBindingId: string; contractVersion: 1 }

function quotaTransfers(root: string, identity: MaterializationIdentity, contributorId: string, allSnaps: ReturnType<typeof quotaSnapshot>[]) {
  const snapshots = new Map(allSnaps.map(s => [s.snapshotRef.snapshotId, s]))
  const objectsBySha = new Map<string, Buffer>()
  for (const s of allSnaps) {
    objectsBySha.set(s.rootRef.sha256, s.pageBytes)
    objectsBySha.set(s.snapshotRef.descriptor.native.sha256, s.fullBytes)
  }
  let downloadSeq = 0
  const call = async (_component: string, raw: unknown): Promise<unknown> => {
    const cmd = raw as Record<string, any>
    if (cmd.action === 'request-identity') return identity
    if (cmd.action === 'invoke-bound') {
      const target = snapshots.get(String(cmd.input.snapshotId))
      if (!target) throw new Error(`Unknown snapshot ${String(cmd.input.snapshotId)}`)
      if (cmd.componentId === 'session-management-server' && cmd.input.action === 'shared-session.snapshot.get') {
        return { snapshotRef: target.snapshotRef, contributorId, transferGrant: { grantId: `grant-${target.snapshotRef.snapshotId}`, expiresAt: new Date(Date.now() + 60_000).toISOString() } }
      }
      if (cmd.componentId === 'data-platform-server' && cmd.input.action === 'shared-session.manifest.page.get') {
        checkpoint.equal(cmd.input.grantId, `grant-${target.snapshotRef.snapshotId}`)
        return { object: target.rootRef, page: target.pageObj }
      }
    }
    if (cmd.action === 'content.transfer.download') {
      const id = `dl-${++downloadSeq}`
      const filePath = join(root, `${id}.bin`)
      await writeFile(filePath, objectsBySha.get(cmd.sha256)!, { mode: 0o600 })
      return { downloadId: id, path: filePath }
    }
    if (cmd.action === 'content.release') {
      await rm(join(root, `${cmd.downloadId}.bin`), { force: true })
      return { released: true }
    }
    if (cmd.action === 'session.snapshot.verify') {
      const actual = await readFile(cmd.filePath)
      const actualSha = sha(actual)
      if (actualSha !== cmd.expected.sha256 || actual.length !== cmd.expected.bytes) throw new Error('digest-mismatch')
      return { ok: true, format: cmd.format, sha256: actualSha, bytes: actual.length }
    }
    throw new Error(`Unexpected call ${String(cmd.action)}`)
  }
  return { call, get downloadCalls() { return downloadSeq } }
}

caseTest('SessionMaterializer evicts oldest completed request dirs above 64, preserves cached objects, and enforces in-flight quota', {
  category: 'unit',
  reason: 'Verifies >64 sequential completed materializations evict oldest completed request directories while preserving objects/<sha256>.json cache hits, whereas >64 in-flight or locked requests still fail with Materialization cache quota exceeded.',
}, async t => {
  const { acquireProcessLock } = await import('../../../../framework/shared/async-control/async-control.js')
  const root = await mkdtemp(join(tmpdir(), 'materialize-quota-count-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const canonical = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x)
  const snapA = quotaSnapshot('a', 'ps-quota', 'snapshot-a-content')
  const snapB = quotaSnapshot('b', 'ps-quota', 'snapshot-b-content')
  const identity = { contractVersion: 1 as const, subject: 'member-quota', serviceBindingId: 'sha256:' + 'b'.repeat(64) }
  const context = { scope: { kind: 'project-session' as const, projectId: 'proj-quota' }, bindingId: 'ps-quota', scopeRevision: 1 }
  const transfers = quotaTransfers(root, identity, 'author-q', [snapA, snapB])
  const { call } = transfers
  const materializer = new SessionMaterializer(root)
  const materializedRoot = join(await realpath(root), 'shared-session', 'materialized', sha(JSON.stringify([identity.subject, identity.serviceBindingId])))
  const listRequestDirs = async () => (await readdir(materializedRoot)).filter(name => /^[a-f0-9]{64}$/.test(name))
  const baseEpochSec = 1_700_000_000

  for (let i = 0; i < 69; i++) {
    const requestId = `req-${String(i).padStart(3, '0')}`
    const target = i === 0 ? snapA : snapB
    const ready = await materializer.prepare({ action: 'shared-session.materialize', requestId, snapshotRef: target.snapshotRef, context, expectedIdentity: identity }, call)
    checkpoint.equal(ready.state, 'ready')
    const statePath = join(materializedRoot, sha(requestId), 'state.json')
    const ts = baseEpochSec + i * 10
    await utimes(statePath, ts, ts)
  }
  const dirsAfter69 = await listRequestDirs()
  checkpoint.equal(dirsAfter69.length, 64, 'completed request directories must be capped at 64 on disk')
  for (let i = 0; i < 5; i++) {
    checkpoint.equal(dirsAfter69.includes(sha(`req-${String(i).padStart(3, '0')}`)), false, `oldest completed request req-${String(i).padStart(3, '0')} must be evicted`)
  }
  checkpoint.equal(dirsAfter69.includes(sha('req-005')), true, 'newest 64 completed requests must remain')
  checkpoint.equal(dirsAfter69.includes(sha('req-068')), true, 'latest completed request must remain')

  const downloadsBeforeReuse = transfers.downloadCalls
  const reusedA = await materializer.prepare({ action: 'shared-session.materialize', requestId: 'req-reuse-a', snapshotRef: snapA.snapshotRef, context, expectedIdentity: identity }, call)
  checkpoint.equal(reusedA.state, 'ready')
  checkpoint.equal(transfers.downloadCalls, downloadsBeforeReuse, 'cached immutable object must be reused without re-downloading after old request dir eviction')
  checkpoint.deepEqual(JSON.parse(await readFile(reusedA.snapshot.path, 'utf8')), snapA.doc)
  checkpoint.equal((await listRequestDirs()).length, 64, 'request directory count must remain <= 64 after reuse')

  const lockedDirName = sha('req-006')
  const releaseLock = await acquireProcessLock(join(materializedRoot, lockedDirName, 'prepare.lock'))
  try {
    const res = await materializer.prepare({ action: 'shared-session.materialize', requestId: 'req-skip-locked', snapshotRef: snapB.snapshotRef, context, expectedIdentity: identity }, call)
    checkpoint.equal(res.state, 'ready')
    const dirsWithLock = await listRequestDirs()
    checkpoint.equal(dirsWithLock.includes(lockedDirName), true, 'actively locked completed dir must be skipped during eviction')
    checkpoint.equal(dirsWithLock.includes(sha('req-007')), false, 'next oldest unlocked completed dir must be evicted instead')
  } finally {
    releaseLock()
  }

  const inflightRoot = await mkdtemp(join(tmpdir(), 'materialize-quota-inflight-'))
  t.after(() => rm(inflightRoot, { recursive: true, force: true }))
  const inflightMaterializer = new SessionMaterializer(inflightRoot)
  const inflightMatRoot = join(await realpath(inflightRoot), 'shared-session', 'materialized', sha(JSON.stringify([identity.subject, identity.serviceBindingId])))
  await mkdir(join(inflightMatRoot, 'objects'), { recursive: true, mode: 0o700 })
  for (let i = 0; i < 64; i++) {
    const reqId = `inflight-${i}`
    const dir = join(inflightMatRoot, sha(reqId))
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const input = { action: 'shared-session.materialize', requestId: reqId, snapshotRef: snapA.snapshotRef, context, expectedIdentity: identity }
    await writeFile(join(dir, 'state.json'), JSON.stringify({
      fingerprint: sha(canonical(input)),
      snapshotRef: snapA.snapshotRef,
      contributorId: 'author-q',
      entries: [{ object: snapA.rootRef, path: [snapA.rootRef.sha256] }],
      pages: 0,
      chunks: 0,
      bytes: 0,
      file: join(dir, 'snapshot.json'),
    }), { mode: 0o600 })
  }
  await checkpoint.rejects(
    inflightMaterializer.prepare({ action: 'shared-session.materialize', requestId: 'inflight-overflow', snapshotRef: snapA.snapshotRef, context, expectedIdentity: identity }, call),
    /Materialization cache quota exceeded/,
  )
  const inflightDirsAfterReject = (await readdir(inflightMatRoot)).filter(name => /^[a-f0-9]{64}$/.test(name))
  checkpoint.equal(inflightDirsAfterReject.length, 64, 'rejected overflow request must not leak an empty directory')
})

caseTest('SessionMaterializer enforces byte quota by evicting unreferenced objects first, then oldest completed dirs, while respecting in-flight budgets and safety checks', {
  category: 'unit',
  reason: 'Verifies byte quota eviction order (unreferenced objects first, then oldest completed request dirs and their objects), refusal when in-flight requests pin bytes over budget, and strict rejection of invalid cache entries.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'materialize-quota-bytes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const makeSnapshot = (id: string) => quotaSnapshot(id, 'ps-bytes', `${id}-${'x'.repeat(200)}`)
  const snap1 = makeSnapshot('1')
  const snap2 = makeSnapshot('2')
  const snap3 = makeSnapshot('3')
  const snap4 = makeSnapshot('4')
  const snap5 = makeSnapshot('5')
  const identity = { contractVersion: 1 as const, subject: 'member-bytes', serviceBindingId: 'sha256:' + 'c'.repeat(64) }
  const context = { scope: { kind: 'project-session' as const, projectId: 'proj-bytes' }, bindingId: 'ps-bytes', scopeRevision: 1 }
  const { call } = quotaTransfers(root, identity, 'author-b', [snap1, snap2, snap3, snap4, snap5])
  const oneSize = snap1.fullBytes.length
  const maxCacheBytes = oneSize * 2 + 100
  const materializer = new SessionMaterializer(root, { maxCacheBytes })
  const materializedRoot = join(await realpath(root), 'shared-session', 'materialized', sha(JSON.stringify([identity.subject, identity.serviceBindingId])))
  const objectsDir = join(materializedRoot, 'objects')

  checkpoint.equal((await materializer.prepare({ action: 'shared-session.materialize', requestId: 'byte-1', snapshotRef: snap1.snapshotRef, context, expectedIdentity: identity }, call)).state, 'ready')
  checkpoint.equal((await materializer.prepare({ action: 'shared-session.materialize', requestId: 'byte-2', snapshotRef: snap2.snapshotRef, context, expectedIdentity: identity }, call)).state, 'ready')
  await utimes(join(materializedRoot, sha('byte-1'), 'state.json'), 1_700_000_010, 1_700_000_010)
  await utimes(join(materializedRoot, sha('byte-2'), 'state.json'), 1_700_000_020, 1_700_000_020)
  await utimes(join(objectsDir, `${snap1.snapshotRef.descriptor.native.sha256}.json`), 1_700_000_010, 1_700_000_010)
  await utimes(join(objectsDir, `${snap2.snapshotRef.descriptor.native.sha256}.json`), 1_700_000_020, 1_700_000_020)

  await rm(join(materializedRoot, sha('byte-1')), { recursive: true, force: true })
  checkpoint.equal((await materializer.prepare({ action: 'shared-session.materialize', requestId: 'byte-3', snapshotRef: snap3.snapshotRef, context, expectedIdentity: identity }, call)).state, 'ready')
  await utimes(join(materializedRoot, sha('byte-3'), 'state.json'), 1_700_000_030, 1_700_000_030)
  const objectsAfter3 = await readdir(objectsDir)
  checkpoint.equal(objectsAfter3.includes(`${snap1.snapshotRef.descriptor.native.sha256}.json`), false, 'unreferenced snap1 object must be evicted to fit snap3')
  checkpoint.equal(objectsAfter3.includes(`${snap2.snapshotRef.descriptor.native.sha256}.json`), true, 'referenced snap2 object must remain')
  checkpoint.equal(objectsAfter3.includes(`${snap3.snapshotRef.descriptor.native.sha256}.json`), true, 'newly materialized snap3 object must exist')

  checkpoint.equal((await materializer.prepare({ action: 'shared-session.materialize', requestId: 'byte-4', snapshotRef: snap4.snapshotRef, context, expectedIdentity: identity }, call)).state, 'ready')
  const objectsAfter4 = await readdir(objectsDir)
  const dirsAfter4 = (await readdir(materializedRoot)).filter(name => /^[a-f0-9]{64}$/.test(name))
  checkpoint.equal(dirsAfter4.includes(sha('byte-2')), false, 'oldest completed dir byte-2 must be evicted to free bytes for snap4')
  checkpoint.equal(objectsAfter4.includes(`${snap2.snapshotRef.descriptor.native.sha256}.json`), false, 'snap2 object must be evicted once unreferenced')
  checkpoint.equal(objectsAfter4.includes(`${snap3.snapshotRef.descriptor.native.sha256}.json`), true, 'newer snap3 object must remain')
  checkpoint.equal(objectsAfter4.includes(`${snap4.snapshotRef.descriptor.native.sha256}.json`), true, 'snap4 object must exist')

  const inflightDir = join(materializedRoot, sha('byte-inflight'))
  await mkdir(inflightDir, { recursive: true, mode: 0o700 })
  const pinnedSnap = { ...snap5.snapshotRef, descriptor: { ...snap5.snapshotRef.descriptor, native: { ...snap5.snapshotRef.descriptor.native, bytes: maxCacheBytes } } }
  await writeFile(join(inflightDir, 'state.json'), JSON.stringify({
    fingerprint: sha('pinned'),
    snapshotRef: pinnedSnap,
    contributorId: 'author-b',
    entries: [{ object: snap5.rootRef, path: [snap5.rootRef.sha256] }],
    pages: 0,
    chunks: 0,
    bytes: 0,
    file: join(inflightDir, 'snapshot.json'),
  }), { mode: 0o600 })
  await checkpoint.rejects(
    materializer.prepare({ action: 'shared-session.materialize', requestId: 'byte-5', snapshotRef: snap5.snapshotRef, context, expectedIdentity: identity }, call),
    /Materialization cache byte quota exceeded/,
  )

  await writeFile(join(objectsDir, 'unexpected.txt'), 'bad', { mode: 0o600 })
  await checkpoint.rejects(
    materializer.prepare({ action: 'shared-session.materialize', requestId: 'byte-invalid-obj', snapshotRef: snap5.snapshotRef, context, expectedIdentity: identity }, call),
    /Invalid immutable cache entry/,
  )
})

caseTest('Track B: ProjectSessionClient serves fork.get via background watcher without synchronous import/binding calls and enriches continuedFrom lineage', {
  category: 'unit',
  reason: 'Verifies fork status polling skips repeated session.import.get and binding.resolve while preserving live snapshot authorization and projecting derivation lineage onto project-session.list/get.',
}, async t => {
  const { ProjectSessionClient } = await import('../../../domain/session-management/src/client/project-client.js')
  const root = await mkdtemp(join(tmpdir(), 'track-b-proj-client-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const businessUrl = 'http://service.local/'
  const identity = { contractVersion: 1 as const, subject: 'owner-b', serviceBindingId: 'sha256:' + createHash('sha256').update(businessUrl).digest('hex') }
  const nativeOwner = { adapterId: 'chrys' as const, instanceId: '/local/icode', environment: 'local' as const }
  const snapshotRef = {
    provider: 'data-platform-server' as const,
    snapshotId: 'snap-1',
    bindingId: 'ps-parent',
    scopeRevision: 1,
    streamId: 'stream-parent',
    sourceRevision: 3,
    root: { kind: 'page' as const, sha256: 'a'.repeat(64), sizeBytes: 128 },
    descriptor: {
      mode: 'full-stream' as const,
      format: 'icode-session-json/v1',
      checkpoint: 'cp-1',
      branchId: 'cp-1',
      selection: 'entire-session' as const,
      complete: true as const,
      native: { format: 'icode-session-json' as const, schemaVersion: 1 as const, sessionId: 'native-parent', checkpoint: 'cp-1', sha256: 'b'.repeat(64), bytes: 256, turnCounter: 1, completeness: 'saved-native-state' as const, history: 'current-saved-branch' as const },
      source: { cwd: '/src/work', deviceId: 'dev-src' },
    },
  }
  const parentEntry = { sessionId: 'ps-parent', scope: { kind: 'project-session' as const, projectId: 'p1' }, bindingId: 'ps-parent', scopeRevision: 1, streamId: 'stream-parent', ownerId: 'member-a', selection: 'entire-session' as const, identity: { adapterId: 'agent-adapter-chrys', instanceId: 'inst-a', nativeSessionId: 'native-parent', workspaceId: 'ws-a' }, title: '成员 A 的排查会话', latestReadySnapshotRef: snapshotRef }
  const childEntry = { sessionId: 'ps-child', scope: { kind: 'project-session' as const, projectId: 'p1' }, bindingId: 'ps-child', scopeRevision: 1, streamId: 'stream-child', ownerId: 'owner-b', selection: 'entire-session' as const, identity: { adapterId: 'agent-adapter-chrys', instanceId: 'inst-b', nativeSessionId: 'native-child', workspaceId: 'ws-b' }, title: 'Owner 派生会话' }
  let nativeStage: 'preparing' | 'prepared' = 'preparing'
  let syncImportGetCalls = 0, syncBindingResolveCalls = 0, bgImportGetCalls = 0
  const makeReceipt = () => ({
    contractVersion: 1,
    requestId: 'fork-fast-1',
    authority: { subject: identity.subject, serviceBinding: businessUrl, deviceId: 'dev-owner' },
    owner: nativeOwner,
    source: { snapshotId: 'snap-1', streamId: 'stream-parent', contributorId: 'member-a', deviceId: 'dev-src', cwd: '/src/work' },
    snapshot: snapshotRef.descriptor.native,
    mapping: [{ sourceRoot: '/src/work', targetRoot: '/dst/work' }],
    configuration: { role: 'Code', model: 'model-1' },
    native: { sessionId: 'native-child', cwd: '/dst/work' },
    stage: nativeStage,
    updatedAt: new Date().toISOString(),
  })
  const bgCall = async (component: string, raw: unknown): Promise<unknown> => {
    const cmd = raw as Record<string, any>
    if (component === 'account-access' && cmd.action === 'request-identity') return identity
    if (component === 'agent-management' && cmd.action === 'session.import.get') {
      bgImportGetCalls++
      nativeStage = 'prepared'
      return makeReceipt()
    }
    throw new Error(`Unexpected bg call ${component}:${String(cmd.action)}`)
  }
  const reqCall = async (component: string, raw: unknown): Promise<unknown> => {
    const cmd = raw as Record<string, any>
    if (component === 'account-access' && cmd.action === 'request-identity') return identity
    if (component === 'account-access' && cmd.action === 'invoke-bound') {
      const input = cmd.input as Record<string, any>
      if (input.action === 'project-session.list') return { sessions: [parentEntry, childEntry] }
      if (input.action === 'project-session.get') return input.sessionId === 'ps-child' ? childEntry : parentEntry
      if (input.action === 'shared-session.snapshot.get') return { snapshotRef, contributorId: 'member-a' }
      if (input.action === 'shared-session.lineage.origin.get') {
        if (input.child.nativeSessionId === 'native-child') {
          return { child: input.child, parent: { sessionId: 'ps-parent', snapshotId: 'snap-1', streamId: 'stream-parent', sourceRevision: 3 }, origin: 'import', recordedAt: '2026-11-27T01:00:00Z' }
        }
        return { child: input.child, parent: null }
      }
    }
    if (component === 'project-management' && cmd.action === 'binding.resolve') { syncBindingResolveCalls++; return { valid: true, root: '/dst/work' } }
    if (component === 'agent-management' && cmd.action === 'session.import.capabilities') return { contractVersion: 1, supported: true, format: 'icode-session-json' }
    if (component === 'agent-management' && cmd.action === 'session.import.prepare') return makeReceipt()
    if (component === 'agent-management' && cmd.action === 'session.import.get') { syncImportGetCalls++; return makeReceipt() }
    throw new Error(`Unexpected req call ${component}:${String(cmd.action)}`)
  }
  const materializer = new SessionMaterializer(root)
  materializer.prepare = async () => ({ state: 'ready', requestId: 'fork-fast-1', snapshot: { path: join(root, 'snap.json'), metadata: snapshotRef.descriptor.native }, source: { snapshotId: 'snap-1', streamId: 'stream-parent', contributorId: 'member-a', deviceId: 'dev-src', cwd: '/src/work' }, snapshotRef })
  const client = new ProjectSessionClient({ dataDir: root, businessUrl, dependencies: { call: bgCall } }, materializer, () => true)

  const prepared = await client.call({
    action: 'project-session.fork.prepare',
    projectId: 'p1',
    sessionId: 'ps-parent',
    snapshotId: 'snap-1',
    requestId: 'fork-fast-1',
    owner: nativeOwner,
    directory: { bindingId: 'dir-1', expectedRevision: 1 },
    configuration: { role: 'Code', model: 'model-1' },
  }, reqCall) as { stage: string }
  checkpoint.equal(prepared.stage, 'preparing')
  syncBindingResolveCalls = 0
  syncImportGetCalls = 0

  const poll1 = await client.call({ action: 'project-session.fork.get', projectId: 'p1', requestId: 'fork-fast-1' }, reqCall) as { stage: string }
  checkpoint.equal(poll1.stage, 'preparing')
  checkpoint.equal(syncBindingResolveCalls, 0)
  checkpoint.equal(syncImportGetCalls, 0)

  await new Promise(resolve => setTimeout(resolve, 550))
  const poll2 = await client.call({ action: 'project-session.fork.get', projectId: 'p1', requestId: 'fork-fast-1' }, reqCall) as { stage: string }
  checkpoint.equal(poll2.stage, 'prepared')
  checkpoint.ok(bgImportGetCalls >= 1)
  checkpoint.equal(syncBindingResolveCalls, 0)
  checkpoint.equal(syncImportGetCalls, 0)

  const listed = await client.call({ action: 'project-session.list', projectId: 'p1', limit: 50 }, reqCall) as { sessions: Array<Record<string, any>> }
  const listedParent = listed.sessions.find(item => item.sessionId === 'ps-parent')!
  const listedChild = listed.sessions.find(item => item.sessionId === 'ps-child')!
  checkpoint.equal(listedParent.continuedFrom, undefined)
  checkpoint.deepEqual(listedChild.continuedFrom, {
    sessionId: 'ps-parent',
    snapshotId: 'snap-1',
    streamId: 'stream-parent',
    sourceRevision: 3,
    originAuthorId: 'member-a',
    originTitle: '成员 A 的排查会话',
    origin: 'import',
    recordedAt: '2026-11-27T01:00:00Z',
  })
})

caseTest('D10-B/D11: task fork operation and modal require current task context to be loaded', {
  category: 'unit',
  timeout: 30_000,
  reason: 'Verifies completion requires current context, confirmed startup and linking even when native history is inherited.',
}, async () => {
  const { ProjectForkOperation, isTaskContextComplete } = await import('../../../domain/session-management/src/client/ui/project-session-operation.js')
  checkpoint.equal(isTaskContextComplete({ context: 'loaded', start: 'started', association: { status: 'linked' } }), true)
  checkpoint.equal(isTaskContextComplete({ context: 'inherited', start: 'started', association: { status: 'linked' } }), false)
  checkpoint.equal(isTaskContextComplete({ context: 'inherited', start: 'unknown', association: { status: 'linked' } }), false)
  checkpoint.equal(isTaskContextComplete({ context: 'inherited', start: 'started', association: { status: 'not-linked' } }), false)

  const values = new Map<string, string>()
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  let startState: 'unknown' | 'started' = 'unknown'
  const operation = new ProjectForkOperation(
    'task-fork-inherited',
    storage,
    async command => ({ requestId: command.requestId, stage: 'loaded', taskContext: { context: startState === 'started' ? 'loaded' : 'inherited', start: startState, association: { status: 'linked' } } }),
    'p',
    'task.session.fork',
  )
  await operation.prepare({ sessionId: 'source', snapshotId: 'fixed' })
  checkpoint.throws(() => operation.finish(), /尚未完成/)
  startState = 'started'
  await operation.observe('open')
  operation.finish()
  checkpoint.equal(values.size, 0)

  const fixture = await setup()
  fixture.state.contextConfirmed = true
  fixture.state.confirmedContext = 'loaded'
  try {
    await fixture.page.goto(`${fixture.url}/?task=1`)
    await fixture.page.getByText('继承的第 1 轮历史', { exact: true }).waitFor()
    await fixture.page.getByRole('button', { name: '从此会话继续', exact: true }).click()
    await fixture.page.getByText('原生接续', { exact: true }).click()
    await fixture.page.getByRole('button', { name: '创建独立会话', exact: true }).click()
    await fixture.page.getByRole('button', { name: /^完\s*成$/ }).waitFor({ timeout: 15_000 })
    await assertLocatorCount(fixture.page.getByText('任务上下文需要处理'), 0)
    await fixture.page.getByRole('button', { name: /^完\s*成$/ }).click()
    checkpoint.equal(fixture.state.errors.length, 0)
  } finally {
    await fixture.close()
  }
})

caseTest('unified project sessions page renders task and domain associations, identifies unlinked sessions, filters server-side, reads index-only sessions and switches versions', {
  category: 'unit',
  timeout: 45_000,
  reason: 'Verifies unified L2 sessions table UI: task & domain display, explicit unlinked task labels and blank unassigned domains, server-side presets, index-only conversation reader, set-domain guard, and lazy snapshot version switching.',
}, async () => {
  cachedPersonalBundle ??= build({ stdin: { contents: 'import { mountPersonalUiFixture } from "./business/tests/integration/data-platform/personal-share-ui.fixture.ts"; mountPersonalUiFixture();', resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { BUNDLE_VERSION: '"test"', 'process.env.NODE_ENV': '"test"' } }).then(res => ({ outputFiles: [{ text: res.outputFiles[0].text }] }))
  const bundle = await cachedPersonalBundle
  const calls: Array<Record<string, unknown>> = []
  const errors: string[] = []
  const snap13 = { provider: 'data-platform-server', snapshotId: 'snap-v13', bindingId: 'sess-linked', scopeRevision: 1, streamId: 'stream-linked', sourceRevision: 13, root: { kind: 'page', sha256: 'b'.repeat(64), sizeBytes: 200 }, descriptor: { selection: 'entire-session', complete: true, native: { format: 'icode-session-json' } } }
  const snap12 = { provider: 'data-platform-server', snapshotId: 'snap-v12', bindingId: 'sess-linked', scopeRevision: 1, streamId: 'stream-linked', sourceRevision: 12, root: { kind: 'page', sha256: 'c'.repeat(64), sizeBytes: 180 }, descriptor: { selection: 'entire-session', complete: true, native: { format: 'icode-session-json' } } }
  const linkedProjectSession = {
    sessionId: 'sess-linked',
    scope: { kind: 'project-session', projectId: 'project-one' },
    bindingId: 'sess-linked',
    scopeRevision: 1,
    streamId: 'stream-linked',
    title: '支付幂等改造排查',
    ownerId: 'author',
    selection: 'entire-session',
    identity: { adapterId: 'chrys', instanceId: 'dev', nativeSessionId: 'native-linked', workspaceId: 'ws' },
    latestReadySnapshotRef: snap13,
    syncedAt: '2026-12-08T09:00:00Z',
    hasTextIndex: true,
    textVersion: 'text-1',
    canContinue: true,
    domainKey: 'pay-domain',
    relatedDomainKeys: ['auth-domain'],
    attributionSource: 'task-inherited',
    touchedFiles: ['packages/payment/retry.ts'],
    taskRefs: [
      { referenceId: 'ref-1', linkId: 'lnk-1', taskId: 'task-pay-1', displayKey: 'T-101', label: '支付幂等改造', taskTitle: '支付幂等改造', nodeId: 'node-dev', nodeTitle: '开发验证', primaryDomain: 'pay-domain', relatedDomains: ['auth-domain'], createdBy: 'author', createdAt: '2026-12-08T08:00:00Z' },
    ],
  }
  const codexTextSession = {
    sessionId: 'sess-codex-idx',
    scope: { kind: 'project-session', projectId: 'project-one' },
    bindingId: 'sess-codex-idx',
    scopeRevision: 1,
    streamId: 'stream-codex-idx',
    title: 'Codex 领域排查摘要',
    ownerId: 'reader',
    selection: 'entire-session',
    identity: { adapterId: 'agent-adapter-codex', instanceId: 'dev', nativeSessionId: 'codex-native-9', workspaceId: 'ws-codex' },
    claimedAt: '2026-12-08T08:00:00Z',
    hasTextIndex: true,
    textVersion: 'text-1',
    canContinue: true,
    domainKey: null,
    relatedDomainKeys: [],
    attributionSource: 'project-fallback',
    touchedFiles: ['business/domain/project-management/src/client/domain-cli.ts'],
    taskRefs: [],
  }
  const rows: Array<Record<string, unknown>> = [
    {
      sessionId: 'sess-linked',
      projectSessionId: 'sess-linked',
      nativeSessionId: 'native-linked',
      title: '支付幂等改造排查',
      authorId: 'author',
      adapterId: 'icode',
      tool: 'chrys',
      sourceKind: 'shared-snapshot',
      snapshotState: 'synced',
      hasTextIndex: true,
      canContinue: true,
      latestRevision: 13,
      turnCount: 10,
      cwd: '/work/repo/payment',
      latestPreview: '确认支付幂等键生成策略',
      touchedFiles: ['packages/payment/retry.ts'],
      domainKey: 'pay-domain',
      relatedDomainKeys: ['auth-domain'],
      attributionSource: 'task-inherited',
      meaningful: true,
      taskRefs: [
        { linkId: 'lnk-1', taskId: 'task-pay-1', displayKey: 'T-101', taskTitle: '支付幂等改造', taskStatus: 'in-progress', nodeId: 'node-dev', nodeTitle: '开发验证', primaryDomain: 'pay-domain', relatedDomains: ['auth-domain'] },
      ],
      syncedAt: '2026-12-08T09:00:00Z',
      updatedAt: '2026-12-08T10:45:00Z',
      createdAt: '2026-12-08T08:00:00Z',
    },
    {
      sessionId: 'sess-codex-idx',
      projectSessionId: 'sess-codex-idx',
      nativeSessionId: 'codex-native-9',
      title: 'Codex 领域排查摘要',
      authorId: 'reader',
      adapterId: 'codex',
      tool: 'codex',
      sourceKind: 'shared-snapshot',
      snapshotState: 'text-ready',
      hasTextIndex: true,
      canContinue: true,
      turnCount: 4,
      cwd: '/work/repo/cli',
      latestPreview: '已完成索引查询分析',
      touchedFiles: ['business/domain/project-management/src/client/domain-cli.ts'],
      domainKey: null,
      relatedDomainKeys: [],
      attributionSource: 'project-fallback',
      meaningful: true,
      taskRefs: [],
      updatedAt: '2026-12-08T08:30:00Z',
      createdAt: '2026-12-08T08:00:00Z',
    },
    {
      sessionId: 'sess-codex-short',
      projectSessionId: 'sess-codex-short',
      nativeSessionId: 'codex-short-1',
      title: '短寒暄噪声会话',
      authorId: 'reader',
      adapterId: 'codex',
      tool: 'codex',
      sourceKind: 'shared-snapshot',
      snapshotState: 'text-ready',
      hasTextIndex: true,
      canContinue: true,
      turnCount: 1,
      latestPreview: 'hi',
      touchedFiles: [],
      domainKey: null,
      relatedDomainKeys: [],
      attributionSource: 'project-fallback',
      meaningful: false,
      taskRefs: [],
      updatedAt: '2026-12-08T08:00:00Z',
      createdAt: '2026-12-08T08:00:00Z',
    },
  ]
  const operations = new UiOperations()
  let latestSnapshotRef = snap13
  const snap14 = { ...snap13, snapshotId: 'snap-v14', sourceRevision: 14 }
  const server = createServer((request, response) => {
    if (request.url === '/fixture.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].text); return }
    if (request.url?.startsWith('/api/otlp/')) { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (request.url?.startsWith('/api/bundles/')) {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        try {
          const wire = JSON.parse(body)
          const perform = (command: Record<string, unknown>): unknown => {
            calls.push({ ...command, __url: request.url })
            switch (command.action) {
              case 'project.blueprint.get':
                return { contractVersion: 1, subject: 'reader', projectId: 'project-one', blueprint: { blueprintId: 'bp-1', domains: [{ key: 'pay-domain', title: '支付网关' }, { key: 'auth-domain', title: '认证与账号' }] }, permissions: { read: true, publish: true } }
              case 'project-session.query': {
                let filtered = command.visibilityMode === 'all' ? rows : rows.filter(r => r.meaningful === true || r.snapshotState === 'synced')
                if (command.taskLinkState === 'linked') filtered = filtered.filter(r => (r.taskRefs as unknown[]).length > 0)
                if (command.taskLinkState === 'unlinked') filtered = filtered.filter(r => (r.taskRefs as unknown[]).length === 0)
                if (typeof command.domainKey === 'string') filtered = filtered.filter(r => r.domainKey === command.domainKey || (r.relatedDomainKeys as string[]).includes(String(command.domainKey)))
                return {
                  contractVersion: 1,
                  subject: 'reader',
                  projectId: 'project-one',
                  domainKey: command.domainKey ?? null,
                  activityIndexes: [],
                  sessions: filtered,
                  hasMore: false,
                  nextCursor: null,
                  facets: { total: rows.length, mineCount: rows.filter(item => item.authorId === 'reader').length, linkedCount: 1, unlinkedCount: 1, sharedSnapshotCount: 2, domainIndexedCount: 0, byDomain: { 'pay-domain': 1, 'auth-domain': 1 }, byAdapter: { icode: 1, codex: 1 } },
                }
              }
              case 'project-session.text.read': {
                const matched = rows.find(r => r.sessionId === command.sessionId || r.projectSessionId === command.sessionId) ?? rows[1]
                return {
                  contractVersion: 1,
                  subject: 'reader',
                  projectId: 'project-one',
                  session: matched,
                  version: 'text-1', sourceRevision: 1,
                  turns: matched.sessionId === 'sess-codex-idx' ? [
                    { turnId: 't1', turnNumber: 1, role: 'user', content: '请检查 Codex 会话索引逻辑', touchedFiles: ['business/domain/project-management/src/client/domain-cli.ts'], redacted: false, createdAt: '2026-12-08T08:00:00Z' },
                    { turnId: 't2', turnNumber: 2, role: 'assistant', content: 'L3 索引正文可读，无需完整快照。', touchedFiles: [], redacted: false, createdAt: '2026-12-08T08:10:00Z' },
                  ] : [],
                  totalTurns: matched.sessionId === 'sess-codex-idx' ? 2 : 0,
                  returnedBytes: matched.sessionId === 'sess-codex-idx' ? 120 : 0,
                  truncated: false,
                  nextFromTurn: null,
                }
              }
              case 'project-session.domain.set': {
                const target = rows.find(r => r.sessionId === command.sessionId)
                if (target) {
                  target.domainKey = command.domainKey ?? null
                  target.attributionSource = command.domainKey ? 'explicit' : 'project-fallback'
                }
                return { contractVersion: 1, subject: 'reader', projectId: 'project-one', sessionId: command.sessionId, domainKey: command.domainKey ?? null, attributionSource: command.domainKey ? 'explicit' : 'project-fallback' }
              }
              case 'project-session.get':
                if (command.sessionId === 'broken-snap-500') {
                  throw Object.assign(new Error('backend-storage-500'), { status: 500 })
                }
                if (command.sessionId === 'sess-codex-idx') {
                  return codexTextSession
                }
                return { ...linkedProjectSession, latestReadySnapshotRef: latestSnapshotRef }
              case 'project-session.versions.list':
                return { versions: [{ snapshotRef: latestSnapshotRef, syncedAt: '2026-12-08T09:30:00Z' }, { snapshotRef: snap13, syncedAt: '2026-12-08T09:00:00Z' }, { snapshotRef: snap12, syncedAt: '2026-12-08T08:00:00Z' }] }
              case 'project-session.read':
                return {
                  state: 'ready',
                  messages: [{
                    role: 'assistant',
                    content: command.snapshotId === 'snap-v14'
                      ? '最新版本 14 的快照正文'
                      : command.snapshotId === 'snap-v12'
                        ? '历史版本 12 的只读快照正文'
                        : '最新版本 13 的快照正文',
                  }],
                  total: 1,
                }
              case 'project-session.children.get': return { children: [] }
              case 'shared-session.lineage.origin.get': return { parent: null }
              default: throw new Error(`Unexpected command ${String(command.action)}`)
            }
          }
          const result = wire.action === 'ui.submit' ? operations.submit(async () => perform(wire.command)) : wire.action === 'ui.result' ? operations.read(wire.id) : perform(wire)
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
        } catch (error) {
          const status = error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number' ? Number((error as { status: number }).status) : 400
          response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ status, error: error instanceof Error ? error.message : String(error) }))
        }
      })
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  })
  const reader = await launchReader(server, errors)
  const { page } = reader
  try {
    await page.goto(reader.url)
    await page.getByText('支付幂等改造排查', { exact: true }).waitFor()
    await page.getByText('Codex 领域排查摘要', { exact: true }).waitFor()
    await page.getByRole('button', { name: '支付幂等改造 / 开发验证', exact: true }).waitFor()
    await page.getByText(/^我的\s*\d+$/).waitFor()
    await page.getByText(/^未关联\s*\d+$/).waitFor()
    await page.getByText('支付网关', { exact: true }).waitFor()
    await assertLocatorCount(page.getByText('已同步', { exact: true }), 0)
    await assertLocatorCount(page.getByText('版本 13', { exact: true }), 0)
    await assertLocatorCount(page.getByRole('columnheader', { name: /状态|可用内容/ }), 0)
    await assertLocatorCount(page.getByRole('button', { name: /^查\s*看$/ }), 0)

    const verifyUnifiedSessionsTheme = async (expected: 'light' | 'dark') => {
      const result = await page.evaluate(`(() => {
        function parseRgba(str) {
          const m = str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
          return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : [0, 0, 0, 0];
        }
        function composite(fg, bg) {
          return [
            fg[0] * fg[3] + bg[0] * (1 - fg[3]),
            fg[1] * fg[3] + bg[1] * (1 - fg[3]),
            fg[2] * fg[3] + bg[2] * (1 - fg[3]),
          ];
        }
        function effectiveBg(el) {
          let cur = el;
          const layers = [];
          while (cur) {
            const bg = parseRgba(getComputedStyle(cur).backgroundColor);
            if (bg[3] > 0) layers.push(bg);
            if (bg[3] === 1) break;
            cur = cur.parentElement;
          }
          let rgb = [255, 255, 255];
          for (let i = layers.length - 1; i >= 0; i--) rgb = composite(layers[i], rgb);
          return rgb;
        }
        function lum(rgb) {
          const ch = rgb.map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.722 * 0 + 0.0722 * ch[2];
        }
        function sample(el, label) {
          if (!el) throw new Error('Missing element: ' + label);
          const cs = getComputedStyle(el);
          const bg = effectiveBg(el);
          const fg = composite(parseRgba(cs.color), bg);
          const l1 = lum(fg), l2 = lum(bg);
          return { bgLum: l2, contrast: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
        }
        const tagByText = (text) => [...document.querySelectorAll('.ant-tag')].find(el => el.textContent?.trim() === text);
        return {
          tableHeader: sample(document.querySelector('.ant-table-thead th'), 'tableHeader'),
          fixedHeader: sample(document.querySelector('.ant-table-thead th.ant-table-cell-fix-end'), 'fixedHeader'),
          fixedCell: sample(document.querySelector('.ant-table-tbody td.ant-table-cell-fix-end'), 'fixedCell'),
          segmentedTrack: sample(document.querySelector('.ant-segmented'), 'segmentedTrack'),
          searchInput: sample(document.querySelector('.ant-input'), 'searchInput'),
          domainSelect: sample(document.querySelector('.ant-select'), 'domainSelect'),
          domainBadge: sample(tagByText('支付网关'), 'domainBadge'),
          taskLink: sample(document.querySelector('tbody td:nth-child(2) button'), 'taskLink'),
          adapterBadge: sample(tagByText('Codex'), 'adapterBadge'),
        };
      })()`) as Record<string, { bgLum: number; contrast: number }>
      for (const [name, sample] of Object.entries(result)) {
        checkpoint.ok(sample.contrast >= 4.5, `${expected} ${name} contrast ${sample.contrast.toFixed(2)} < 4.5`)
        if (expected === 'dark') {
          checkpoint.ok(sample.bgLum < 0.08, `dark ${name} leaked light surface (bgLum=${sample.bgLum.toFixed(3)})`)
        } else {
          checkpoint.ok(sample.bgLum > 0.75, `light ${name} retained dark surface (bgLum=${sample.bgLum.toFixed(3)})`)
        }
      }
    }
    const switchFixtureTheme = async (next: 'light' | 'dark') => {
      await page.evaluate(mode => {
        const root = document.documentElement
        root.classList.add('theme-switching')
        root.dataset.theme = mode
        window.dispatchEvent(new Event('theme-changed'))
        requestAnimationFrame(() => requestAnimationFrame(() => {
          void root.offsetWidth
          root.classList.remove('theme-switching')
        }))
      }, next)
      await page.waitForFunction(mode => document.documentElement.dataset.theme === mode && !document.documentElement.classList.contains('theme-switching'), next)
    }
    await verifyUnifiedSessionsTheme('light')
    await switchFixtureTheme('dark')
    await verifyUnifiedSessionsTheme('dark')
    const started = await page.evaluate(() => performance.now())
    await page.waitForFunction(start => {
      const root = document.documentElement
      if (root.dataset.theme !== 'dark' || root.classList.contains('theme-switching')) throw new Error('Dark theme changed during contrast sampling')
      return performance.now() - start >= 45
    }, started)
    await verifyUnifiedSessionsTheme('dark')
    await switchFixtureTheme('light')
    await verifyUnifiedSessionsTheme('light')
    await assertLocatorCount(page.getByText('短寒暄噪声会话', { exact: true }), 0)
    await page.getByRole('button', { name: /筛\s*选/ }).click()
    await page.getByRole('switch', { name: '包含短对话' }).click()
    await page.getByText('短寒暄噪声会话', { exact: true }).waitFor()
    const shortRow = page.locator('tr', { hasText: '短寒暄噪声会话' })
    await assertLocatorDisabled(shortRow.getByRole('button', { name: '短寒暄噪声会话' }))
    await page.getByRole('switch', { name: '包含短对话' }).click()
    await page.getByText('短寒暄噪声会话', { exact: true }).waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: /筛\s*选/ }).click()
    const headers = await page.getByRole('columnheader').allInnerTexts()
    const unlinkedCells = await page.locator('tr', { hasText: 'Codex 领域排查摘要' }).getByRole('cell').allInnerTexts()
    checkpoint.equal(unlinkedCells[headers.indexOf('任务 / 节点')]?.trim(), '未关联')
    checkpoint.equal(unlinkedCells[headers.indexOf('所属领域')]?.trim(), '未关联')
    checkpoint.equal((await page.locator('tbody').innerText()).includes('未归属'), false)
    checkpoint.ok(calls.some(c => c.action === 'project.blueprint.get' && c.__url === '/api/bundles/project-blueprint/call-bound'))

    const codexRowForBackfill = page.locator('tr', { hasText: 'Codex 领域排查摘要' })
    await codexRowForBackfill.getByRole('button', { name: '更多操作' }).click()
    await page.getByRole('menuitem', { name: '调整领域' }).click()
    const domainModal = page.getByRole('dialog').filter({ hasText: '调整会话所属领域' })
    await domainModal.waitFor()
    const domainDropdown = await openAntdSelectDropdown(page, domainModal.locator('.ant-select'))
    await domainDropdown.getByText('支付网关', { exact: true }).click()
    await domainModal.getByRole('button', { name: /保\s*存/ }).click()
    await domainModal.waitFor({ state: 'hidden' })
    checkpoint.ok(calls.some(c => c.action === 'project-session.domain.set' && c.sessionId === 'sess-codex-idx' && c.domainKey === 'pay-domain'))
    await codexRowForBackfill.getByText('支付网关', { exact: true }).waitFor()

    await page.getByText(/^已关联任务/).click()
    await page.getByText('Codex 领域排查摘要', { exact: true }).waitFor({ state: 'hidden' })
    checkpoint.ok(calls.some(c => c.action === 'project-session.query' && c.taskLinkState === 'linked'))

    await page.getByText(/^全部/).first().click()
    await page.getByText('Codex 领域排查摘要', { exact: true }).waitFor()
    const codexRow = page.locator('tr', { hasText: 'Codex 领域排查摘要' })
    await assertLocatorEnabled(codexRow.getByRole('button', { name: /^继\s*续$/ }), 'text-ready Codex session must have enabled Continue button')
    await codexRow.getByRole('button', { name: 'Codex 领域排查摘要' }).click()
    await page.getByText('L3 索引正文可读，无需完整快照。', { exact: true }).waitFor()
    await assertLocatorCount(page.getByText('阶段未知', { exact: true }), 0)
    await assertLocatorEnabled(page.getByRole('button', { name: '从此会话继续', exact: true }), 'text-ready session detail must enable 从此会话继续')
    await page.getByRole('button', { name: 'Close', exact: true }).click()

    const linkedRow = page.locator('tr', { hasText: '支付幂等改造排查' })
    await linkedRow.getByRole('button', { name: '支付幂等改造排查' }).click()
    await openNative(page)
    await page.getByText('最新版本 13 的快照正文', { exact: true }).waitFor()
    await page.getByRole('button', { name: '刷新最新版本', exact: true }).waitFor()
    checkpoint.equal(calls.some(c => c.action === 'project-session.versions.list'), false, 'versions.list is lazy-loaded only on open')
    await page.locator('[aria-label="选择云端版本"]').click()
    await page.getByText(/版本 12/).click()
    await page.getByText('历史版本 12 的只读快照正文', { exact: true }).waitFor()
    checkpoint.ok(calls.some(c => c.action === 'project-session.versions.list'))
    checkpoint.ok(calls.some(c => c.action === 'project-session.read' && c.snapshotId === 'snap-v12'))

    latestSnapshotRef = snap14
    await page.getByRole('button', { name: '查看最新版本', exact: true }).click()
    await page.getByText('最新版本 14 的快照正文', { exact: true }).waitFor()
    checkpoint.ok(calls.some(c => c.action === 'project-session.read' && c.snapshotId === 'snap-v14'))

    const pageDirect = await reader.newPage()
    try {
      await pageDirect.goto(`${reader.url}/#?session=sess-linked`)
      await openNative(pageDirect)
      await pageDirect.getByText('最新版本 14 的快照正文', { exact: true }).waitFor()
      await pageDirect.getByRole('button', { name: '支付幂等改造 / 开发验证', exact: true }).waitFor()
      await pageDirect.locator('[aria-label="选择云端版本"]').click()
      await pageDirect.getByText(/版本 12/).click()
      await pageDirect.getByText('历史版本 12 的只读快照正文', { exact: true }).waitFor()
      await pageDirect.getByRole('button', { name: '查看最新版本', exact: true }).click()
      await pageDirect.getByText('最新版本 14 的快照正文', { exact: true }).waitFor()
      await pageDirect.getByRole('button', { name: '支付幂等改造 / 开发验证', exact: true }).waitFor()
    } finally {
      await pageDirect.close()
    }

    const textReadsBefore = calls.filter(c => c.action === 'project-session.text.read').length
    const page2 = await reader.newPage()
    try {
      await page2.goto(`${reader.url}/#?session=broken-snap-500`)
      await page2.getByText('backend-storage-500', { exact: false }).waitFor()
      checkpoint.equal(calls.filter(c => c.action === 'project-session.text.read').length, textReadsBefore, '500 error must not fall back to project-session.text.read')
    } finally {
      await page2.close()
    }
    checkpoint.equal(errors.length, 0)
  } finally {
    await reader.close()
  }
})

async function withForkModal(contents: string, pageBody: string, test: (page: Page) => Promise<void>, dark = false) {
  const { designSystemCss } = await import('../../../../framework/client/ui/src/design-system.js')
  const bundle = await build({
    stdin: {
      contents: `
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SharedSessionForkModal } from './business/domain/session-management/src/client/ui/project-session-fork-modal.tsx'
import { mountConsentNotice } from './business/domain/data-platform/src/client/ui/consent-notice.tsx'
${contents}`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
  })
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(`<!doctype html><html${dark ? ' data-theme="dark"' : ''}><head><style>${designSystemCss}</style></head><body>${pageBody}</body></html>`)
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await test(page)
  } finally {
    await browser.close()
  }
}

caseTest('cross-adapter fork modal shows non-conflicting context-package guidance and consent notice stays non-blocking', {
  category: 'unit',
  reason: 'Regression for uc-e2e-02 fork modal load-unknown conflict/instructions/dark badge and uc-res-06/07 non-blocking first-launch consent notice.',
}, async () => {
  const contents = `
window.mountLaneAFixture = () => {
  const forkHost = document.getElementById('fork-host')
  const fakeOp = {
    value: {
      requestId: 'req-cross-adapter-1',
      command: { configuration: { role: 'default', model: 'deepseek-flash' } },
    },
  }
  const forkRoot = createRoot(forkHost)
  window.__unmountFork = () => forkRoot.unmount()
  forkRoot.render(React.createElement(SharedSessionForkModal, {
    mode: 'qa', targets: [], onTargetChange: () => {}, onModeChange: () => {}, onRefreshTarget: () => {},
    projectId: 'proj-1',
    source: {
      sessionId: 'sess-codex-1',
      title: '排查跨端 Fork 链路',
      ownerName: 'e2e-member',
      snapshot: { snapshotId: 'snap-1', sourceRevision: 1 },
    },
    options: {
      bindings: [{ bindingId: 'b1', revision: 1, root: 'C:\\\\work\\\\repo' }],
      instances: [{ instanceId: 'i1', name: 'iCode', configuration: { role: 'default', model: 'deepseek-flash' } }],
    },
    bindingId: 'b1',
    instanceId: 'i1',
    operation: fakeOp,
    receipt: {
      forkMode: 'context-package',
      stage: 'load-unknown',
      historyLoaded: false,
      handoff: {
        message: '已请求在所选终端启动当前 Agent。',
        instructions: 'icode-teams business agent-work context-package --json --operation-id req-cross-adapter-1',
      },
    },
    busy: false,
    error: '',
    activeFlow: false,
    pollExhausted: true,
    dismissed: false,
    onDismissedChange: () => {},
    onBindingChange: () => {},
    onInstanceChange: () => {},
    onStartFork: () => {},
    onObserve: () => {},
    onContinuePrepare: () => {},
    onFinish: () => {},
    onClose: () => {},
  }))
}

window.mountLaneAConsentNotice = function () {
  const noticeHost = document.getElementById('notice-host')
  const calls = []
  const pendingResults = new Map()
  let nextTaskId = 1
  window.__noticeCalls = calls
  mountConsentNotice(noticeHost, {
    preview: false,
    signal: new AbortController().signal,
    appearance: { mode: () => 'dark', subscribe: () => () => {} },
    reportError: err => { throw err },
    observation: {
      observeBrowserOperation: async (_name, _attrs, fn) => fn({ event: () => {} }),
      tracedJson: async (_name, _url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (body.action === 'status') {
          calls.push(body)
          return { response: { ok: true, status: 200 }, value: { result: { consent: { enabled: true, bindingState: 'bound' }, remoteEndpoint: 'https://teams.example.test' } } }
        }
        if (body.action === 'ui.submit') {
          const cmd = body.command || {}
          calls.push(cmd)
          const id = 't-' + (nextTaskId++)
          if (cmd.action === 'status') {
            pendingResults.set(id, { consent: { enabled: true, bindingState: 'bound' }, remoteEndpoint: 'https://teams.example.test' })
          } else if (cmd.action === 'consent.acknowledgeNotice') {
            pendingResults.set(id, { consent: { enabled: true, noticeAcknowledgedAt: '2026-12-10T12:00:00Z' } })
          } else {
            pendingResults.set(id, {})
          }
          return { response: { ok: true, status: 200 }, value: { result: { state: 'accepted', id } } }
        }
        if (body.action === 'ui.result') {
          return { response: { ok: true, status: 200 }, value: { result: { state: 'completed', result: pendingResults.get(body.id) } } }
        }
        return { response: { ok: true, status: 200 }, value: { result: {} } }
      },
    },
  })
}
`
  await withForkModal(contents, `<button id="nav-target" onclick="window.__navClicked = (window.__navClicked || 0) + 1">我的发布</button><div id="fork-host"></div><div id="notice-host"></div>`, async page => {
    await page.evaluate('window.mountLaneAFixture()')

    await page.getByText('等待目标 Agent 确认上下文', { exact: true }).waitFor()
    await page.getByText('终端接续指令', { exact: true }).waitFor()
    await page.getByText('icode-teams business agent-work context-package --json --operation-id req-cross-adapter-1', { exact: true }).waitFor()
    await assertLocatorCount(page.getByText('本机独立会话处理中', { exact: true }), 0)
    await assertLocatorCount(page.getByText('已请求在所选终端启动当前 Agent。', { exact: true }), 1, 'handoff message must appear once without duplicate alert')

    await page.evaluate('window.__unmountFork(); window.mountLaneAConsentNotice()')
    const notice = page.getByRole('status', { name: '会话与数据上报已默认开启' })
    await notice.waitFor()
    await assertLocatorCount(page.locator('.ant-modal-mask'), 0, 'consent notice must not render a blocking full-screen modal mask')
    await page.locator('#nav-target').click()
    checkpoint.equal(await page.evaluate('window.__navClicked'), 1, 'sibling navigation remains clickable while consent notice is visible')
    await notice.getByRole('button', { name: '我知道了' }).click()
    await notice.waitFor({ state: 'hidden' })
  }, true)
})

caseTest('completed shared-session fork modal closes cleanly via header close button while in-progress fork collapses to background card', {
  category: 'unit',
  reason: 'Regression for completed SharedSessionForkModal header close button: clicking X when done must finish and close the modal instead of leaving pending state stuck open; in-progress close must still dismiss to the background progress card.',
}, async () => {
  const contents = `
function Harness({ initialStage }) {
  const [source, setSource] = useState({
    sessionId: 'sess-fork-close',
    title: '共享历史会话',
    ownerName: 'e2e-owner',
    snapshot: { snapshotId: 'snap-4', sourceRevision: 4 },
  })
  const [pending, setPending] = useState({
    requestId: 'req-fork-close-' + initialStage,
    command: { configuration: { role: 'default', model: 'qwen4-max' } },
  })
  const [dismissed, setDismissed] = useState(false)
  const op = { value: pending }
  return React.createElement(SharedSessionForkModal, {
    mode: 'qa', targets: [], onTargetChange: () => {}, onModeChange: () => {}, onRefreshTarget: () => {},
    projectId: 'proj-close',
    source,
    options: {
      bindings: [{ bindingId: 'b1', revision: 1, root: 'D:\\\\AI\\\\AITeam' }],
      instances: [{ instanceId: 'i1', name: 'iCode · 0.39.0', configuration: { role: 'default', model: 'qwen4-max', roleLabel: 'Code Agent', modelLabel: 'codeagent-qwen4-max' } }],
    },
    bindingId: 'b1',
    instanceId: 'i1',
    operation: op,
    receipt: {
      stage: initialStage,
      historyLoaded: initialStage === 'opened',
      native: { cwd: 'D:\\\\AI\\\\AITeam' },
    },
    busy: false,
    error: '',
    activeFlow: initialStage !== 'opened',
    pollExhausted: false,
    dismissed,
    onDismissedChange: value => {
      window.__dismissCalls = (window.__dismissCalls || 0) + 1
      setDismissed(value)
    },
    onBindingChange: () => {},
    onInstanceChange: () => {},
    onStartFork: () => {},
    onObserve: () => {},
    onContinuePrepare: () => {},
    onFinish: () => {
      window.__finishCalls = (window.__finishCalls || 0) + 1
      setPending(undefined)
      setSource(undefined)
    },
    onClose: () => {
      window.__closeCalls = (window.__closeCalls || 0) + 1
      setSource(undefined)
    },
  })
}

let root
window.mountForkCloseHarness = initialStage => {
  window.__finishCalls = 0
  window.__closeCalls = 0
  window.__dismissCalls = 0
  if (root) root.unmount()
  root = createRoot(document.getElementById('host'))
  root.render(React.createElement(Harness, { initialStage }))
}
`
  await withForkModal(contents, `<div id="host"></div>`, async page => {
    await page.evaluate('window.mountForkCloseHarness("opened")')
    const doneDialog = page.getByRole('dialog', { name: '从此会话继续', exact: true })
    await doneDialog.getByText('独立新会话已准备完成并打开。', { exact: true }).waitFor()
    await doneDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await doneDialog.waitFor({ state: 'hidden' })
    await assertLocatorCount(page.getByRole('dialog', { name: '从此会话继续', exact: true }), 0, 'completed fork modal must disappear after clicking header Close')
    checkpoint.equal(await page.evaluate('window.__finishCalls'), 1, 'completed fork header Close must invoke onFinish to clear persisted pending state')
    checkpoint.equal(await page.evaluate('window.__dismissCalls'), 0, 'completed fork header Close must not collapse into background card')

    await page.evaluate('window.mountForkCloseHarness("preparing")')
    const busyDialog = page.getByRole('dialog', { name: '从此会话继续', exact: true })
    await busyDialog.waitFor()
    await busyDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await busyDialog.waitFor({ state: 'hidden' })
    await page.getByText('独立会话仍在后台准备或待确认', { exact: true }).waitFor()
    checkpoint.equal(await page.evaluate('window.__finishCalls'), 0, 'in-progress fork header Close must not finish pending operation')
    checkpoint.equal(await page.evaluate('window.__dismissCalls'), 1, 'in-progress fork header Close must collapse to background progress card')
  })
})

caseTest('Codex shared SessionDetail shows Codex assistant label, collapsible tool calls, and touchedFiles summary', {
  category: 'unit',
  timeout: 30_000,
  reason: 'Verifies SessionDetail renders the actual session adapter label (Codex instead of hardcoded iCode) on assistant cards, displays touchedFiles collapse when present, and collapses function_call parts.',
}, async () => {
  const fixture = await setup(
    [
      { role: 'user', content: '请记录核验暗号 RECALL-UI-TEST' },
      { role: 'assistant', content: 'exec_command({"cmd":"echo ok"})', parts: [{ type: 'function_call', name: 'exec_command', text: 'exec_command({"cmd":"echo ok"})' }], compressed: false },
      { role: 'assistant', content: '已写入 agt06-recall-note.txt', compressed: false },
    ],
    { adapterId: 'agent-adapter-codex', touchedFiles: ['/repo/agt06-recall-note.txt'] },
  )
  try {
    await fixture.page.goto(fixture.url)
    await fixture.page.getByRole('button', { name: '排查结论', exact: true }).click()
    const dialog = fixture.page.getByRole('dialog')
    await dialog.getByText('已写入 agt06-recall-note.txt', { exact: true }).waitFor()
    checkpoint.ok(await dialog.getByText('Codex', { exact: true }).count() >= 2, 'header tag and assistant message cards must show Codex')
    await assertLocatorCount(dialog.getByText('iCode', { exact: true }), 0)
    await dialog.getByRole('button', { name: '更多会话操作' }).click()
    await fixture.page.getByRole('menuitem', { name: '涉及文件' }).click()
    await dialog.getByText('/repo/agt06-recall-note.txt', { exact: true }).waitFor({ timeout: 5000 })
    await dialog.getByRole('button', { name: '工具调用：exec_command' }).click()
    await dialog.getByText('exec_command({"cmd":"echo ok"})', { exact: true }).waitFor()
    checkpoint.equal(fixture.state.errors.length, 0)
  } finally {
    await fixture.close()
  }
})

caseTest('fork preflight releases stale and oversized requests but never an uncertain launch', {
  category: 'unit', reason: 'Project-wide persisted requests must be replaceable only when the original launch definitely did not occur.',
}, async () => {
  const { ProjectForkOperation } = await import('../../../domain/session-management/src/client/ui/project-session-operation.js')
  const { ProjectRequestError } = await import('@icode-teams/plugin-sdk/ui/workspace')
  const values = new Map<string, string>()
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  let failure: Error | undefined
  const open = () => new ProjectForkOperation('project', storage, async command => {
    if (failure) throw failure
    return { requestId: command.requestId, stage: 'prepared', taskContext: { start: 'not-started' } }
  }, 'p')
  const stale = new ProjectRequestError('stale', 409, true, 'task-context-stale')
  const command = { sessionId: 'a', mode: 'qa', targetScope: { taskId: 't' } }
  await open().prepare(command)
  failure = stale
  await checkpoint.rejects(open().observe('load'), /stale/)
  checkpoint.equal(open().value, undefined)
  failure = new ProjectRequestError('oversized', 413, true, 'capacity-exceeded')
  await checkpoint.rejects(open().prepare({ sessionId: 'b', mode: 'qa' }), /oversized/)
  checkpoint.equal(values.size, 0)
  failure = new ProjectRequestError('conflict', 409, true, 'revision-conflict')
  await checkpoint.rejects(open().prepare(command), /conflict/)
  const original = open().value?.requestId
  checkpoint.ok(original)
  failure = undefined
  await open().prepare()
  failure = new Error('launch result lost')
  await checkpoint.rejects(open().observe('load'), /lost/)
  failure = stale
  await checkpoint.rejects(open().observe('load'), /stale/)
  checkpoint.equal(open().value?.requestId, original)
  await checkpoint.rejects(open().prepare({ sessionId: 'b' }), /请先完成原接续请求/)
})

caseTest('project sessions UI hides domain filter, column, grouping and reassignment and skips project.blueprint.get when project.blueprint region is absent', {
  category: 'unit',
  reason: 'Verifies optional project.blueprint UI region probing keeps project sessions usable without calling project.blueprint.get.',
}, async () => {
  const fixture = await setup()
  try {
    await fixture.page.goto(`${fixture.url}/?blueprint=0`)
    await fixture.page.getByText('排查结论', { exact: true }).waitFor()
    checkpoint.equal(fixture.state.calls.some(call => call.action === 'project.blueprint.get'), false)
    const headers = await fixture.page.getByRole('columnheader').allInnerTexts()
    checkpoint.equal(headers.includes('所属领域'), false)

    await fixture.page.getByRole('button', { name: /筛\s*选/ }).click()
    await fixture.page.getByText('Agent 工具', { exact: true }).waitFor()
    await assertLocatorCount(fixture.page.getByLabel('按领域筛选'), 0)
    await fixture.page.getByRole('button', { name: /筛\s*选/ }).click()

    const groupDropdown = await openAntdSelectDropdown(fixture.page, fixture.page.locator('[aria-label="会话分组"]'))
    await groupDropdown.getByText('按任务', { exact: true }).waitFor()
    await assertLocatorCount(groupDropdown.getByText('按领域', { exact: true }), 0)
    await fixture.page.keyboard.press('Escape')

    await fixture.page.locator('tr', { hasText: '排查结论' }).getByRole('button', { name: '更多操作' }).click()
    await fixture.page.getByRole('menuitem', { name: '关联到任务' }).waitFor()
    await assertLocatorCount(fixture.page.getByRole('menuitem', { name: '调整领域' }), 0)
    checkpoint.equal(fixture.state.errors.length, 0)
  } finally {
    await fixture.close()
  }
})
