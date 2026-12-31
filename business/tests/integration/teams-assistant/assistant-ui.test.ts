// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { UiOperations } from '../../../domain/session-management/src/client/ui-operations.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { observeBrowserReads, launchTestBrowser, selectAntdOption, assertLocatorInnerText, assertLocatorCount } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import type { EntryFact, EntryJournal } from '../../../domain/team-collaboration/src/client/entry-measurement.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

const assistantBundleCache = new Map<string, Promise<{ fixtureCode: string; modules: Map<string, string> }>>()

function buildAssistantFixture(options: { separateBundles?: boolean; configuration?: boolean; sessionsPage?: boolean }) {
  const key = JSON.stringify({ separateBundles: Boolean(options.separateBundles), configuration: Boolean(options.configuration), sessionsPage: Boolean(options.sessionsPage) })
  let pending = assistantBundleCache.get(key)
  if (!pending) {
    pending = (async () => {
      const moduleOptions = options.separateBundles ? { assistantModule: '/assistant-module.js', projectModule: '/project-module.js' } : {}
      const entry = options.configuration ? 'startConfigurationSessionFixture' : options.sessionsPage ? 'startProjectSessionAssistantFixture' : 'startAssistantFixture'
      const built = await build({ stdin: { contents: `import {${entry}} from './business/tests/integration/teams-assistant/assistant-ui.fixture.tsx';Promise.resolve(${entry}(${options.configuration ? '' : JSON.stringify(moduleOptions)})).catch(error=>{document.body.textContent=error.stack;throw error});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"1.0.0-test"', 'process.env.NODE_ENV': JSON.stringify(options.configuration ? 'development' : 'production') } })
      const modules = new Map<string, string>()
      if (options.separateBundles) for (const [url, moduleEntry] of [['/assistant-module.js', 'business/domain/teams-assistant/src/client/ui/index.tsx'], ['/project-module.js', 'business/domain/team-collaboration/src/client/ui/assistant-project.tsx']]) {
        const result = await build({ entryPoints: [moduleEntry], bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"1.0.0-test"', 'process.env.NODE_ENV': '"production"' } })
        modules.set(url, result.outputFiles[0].text)
      }
      return { fixtureCode: built.outputFiles[0].text, modules }
    })()
    assistantBundleCache.set(key, pending)
  }
  return pending
}

async function fixture(options: { separateBundles?: boolean; configuration?: boolean; sessionsPage?: boolean } = {}) {
  const operations = new UiOperations()
  const { fixtureCode, modules } = await buildAssistantFixture(options)
  const built = { outputFiles: [{ text: fixtureCode }] }
  const state = { entryFacts: [] as EntryFact[], sessionRequests:['request'], subject: 'alice', service: 'a', public: false, recent: true, holdPreview: false, holdRecent: false, holdNew: false, recoveringNew: false, pendingLaunch: false, holdLaunch: false, resumeOperationId: undefined as string | undefined, staleRecentPending: false, endOnCheck: false, endOnCheckMessage: undefined as string | undefined, checkChecked: false, openResultOverride: undefined as Record<string, unknown> | undefined, newCwd: '/new-project-root', calls: [] as Array<{ action: string; scope?: any; mode?: string; previewProof?: string; operationId?: string }>, bundleCalls: [] as Array<{ bundle: string; action: string }>, errors: [] as string[], held: [] as Array<{ response: ServerResponse; value: unknown; part?: string }> }
  const identity = () => ({ contractVersion: 1, subject: state.subject, serviceBindingId: `sha256:${state.service.repeat(64)}` })
  const taskView = (scope: any): TaskView => ({ contractVersion: 1, subject: state.subject, access: state.public ? 'public' : 'member', task: { projectId: scope.projectId, taskId: scope.taskId, displayKey: scope.taskId, purpose: 'ordinary', typeKey: 'default', typeName: '普通任务', title: `任务 ${scope.taskId}`, templateRef: null, ownerId: state.subject, revision: 1, requirementRevision: 1, flowRevision: 1, policyRevision: 1, cycle: 1, status: 'in-progress', started: true, activeDecisionId: null, createdBy: state.subject, createdAt: '2026-11-07T00:00:00Z', updatedAt: '2026-11-07T00:00:00Z' }, nodes: [{ nodeId: scope.taskId === 'second' ? 'node-b' : 'node-a', title: '节点', ownerId: state.subject, required: true, active: true, revision: 1, round: { roundId: 'round', roundNo: 1, cycle: 1, state: 'in-progress', decisionId: null, applicabilityDecisionId: null } }], requirement: { revision: 1, goal: '业务要求', scope: '范围', completionCriteria: '成果', reason: 'initial' }, flow: { revision: 1, nodes: [{ nodeId: scope.taskId === 'second' ? 'node-b' : 'node-a', title: '节点', ownerId: state.subject, required: true, join: 'all', impact: 'keep', instructions: '', inputs: '', outputs: '', completion: '', confirmation: '' }], edges: [], reason: 'initial' }, policy: { revision: 1, id: 'default-single-node-v1', rules: { nodeOwnerOrBusinessOwnerDirect: true, memberContribute: true, assignment: 'member', memberFlow: 'add-only', businessOwnerTaskDecision: true, requiredResult: true, dependency: 'declared-join', conditional: 'owner-attested', rework: 'manual' } }, snapshotCursor: 'snapshot', readSequence: 1, summary: { activeRequiredNodeCount: 1, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 } })
  const preview = (scope: any, requestId = 'request') => ({ sharedSessions: [], projectName: '隔离项目', ...(scope.taskId ? { taskTitle: `任务 ${scope.taskId}`, nodeTitle: scope.nodeId } : {}), recent: { sourceRequestId: requestId, exists: true, available: state.recent, proof: `recent:${scope.taskId ?? 'project'}`, cwd: `/original-${scope.taskId ?? 'project'}-root`, session: { title: requestId === 'older-request' ? '较早的会话' : `${state.subject}-private-${scope.taskId ?? 'project'}`, state: 'open', successfulAt: '2026-11-07T00:00:00Z' }, ...(state.recent ? {} : { reason: '原会话实例暂不可核验' }) }, newSession: { available: true, proof: `new:${scope.taskId ?? 'project'}`, cwd: state.newCwd, instanceName: '受控实例', roleName: '开发', modelName: '受控模型' } })
  const projectSession = () => ({sessionId: 'project-session-one', bindingId: 'project-session-one', scope: {kind: 'project-session', projectId: 'isolated-project'}, scopeRevision: 1, ownerId: 'colleague', title: '支付回归原生会话', identity: {adapterId: 'icode', instanceId: 'source-device', nativeSessionId: 'source-native', workspaceId: 'source-directory'}, latestReadySnapshotRef: {snapshotId: 'fixed-snapshot', sourceRevision: 2, descriptor: { native: { format: 'icode-session-json' } }}})
  const server = createServer((request, response) => {
    if (modules.has(request.url!)) { response.writeHead(200, { 'content-type': 'text/javascript' }).end(modules.get(request.url!)); return }
    if (request.url === '/fixture.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(built.outputFiles[0].text); return }
    if (request.url?.startsWith('/api/otlp/')) { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (request.method === 'POST' && request.url === '/api/browser-session') {
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'entry_fixture=active; HttpOnly; Path=/api; SameSite=Strict' })
        .end(JSON.stringify({ csrfToken: 'entry-fixture-token' }))
      return
    }
    if (request.method === 'POST' && request.url === '/api/observability/entry-facts') {
      if (!request.headers.cookie?.includes('entry_fixture=active') || request.headers['x-icode-csrf'] !== 'entry-fixture-token') {
        response.writeHead(403).end()
        return
      }
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        state.entryFacts.push(JSON.parse(body))
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: true }))
      })
      return
    }
    if (request.url?.startsWith('/api/bundles/')) {
      let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => {
        try {
          const wire = JSON.parse(body)
          if (JSON.stringify(JSON.parse(String(request.headers['x-icode-expected-identity']))) !== JSON.stringify(identity())) throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          if (wire.action === 'ui.result') {
            const result = operations.read(wire.id, JSON.stringify(identity()))
            response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
            return
          }
          const command = wire.action === 'ui.submit' ? wire.command : wire
          const scope = command.scope ?? {}
          state.calls.push(command)
          state.bundleCalls.push({ bundle: request.url?.split('/')[3] ?? '', action: String(command.action ?? '') })
          let result: unknown
          switch (command.action) {
            case 'project.access.resolve': result = { contractVersion: 1, subject: state.subject, projectId: command.projectId, access: state.public ? 'public' : 'member' }; break
            case 'task.view.get': result = taskView(scope); break
            case 'icode.entry.sessions': if (state.public) throw Object.assign(new Error('permission denied'), { status: 403 }); result = {sessions:state.sessionRequests.map(requestId=>({requestId,title:requestId==='older-request'?'较早的会话':`${state.subject}-private-${scope.taskId ?? 'project'}`,successfulAt:'2026-11-07T00:00:00Z',available:state.recent})),hasMore:false}; break
            case 'icode.entry.preview': if (state.public) throw Object.assign(new Error('permission denied'), { status: 403 }); result = preview(scope,command.sourceRequestId); if(command.part==='new')delete (result as any).recent;else if(command.part==='recent'){delete (result as any).newSession;if(state.staleRecentPending)(result as any).pendingOperation={action:'icode.entry.open',scope,mode:state.recoveringNew?'new':'default',operationId:state.resumeOperationId ?? (state.recoveringNew?'existing-new-operation':'retired-operation'),previewProof:`${state.recoveringNew?'new':'recent'}:${scope.taskId ?? 'project'}`};} if (state.holdPreview || state.holdRecent && command.part==='recent' || state.holdNew && command.part==='new') { state.held.push({ response, value: result, part: command.part }); return }; break
            case 'icode.entry.open': if (state.public) throw Object.assign(new Error('permission denied'), { status: 403 }); assert.equal(command.previewProof, `${command.mode === 'new' ? 'new' : 'recent'}:${scope.taskId ?? 'project'}`); result = state.openResultOverride ?? (state.pendingLaunch ? {status:'pending',message:'正在创建'} : { status: 'opened', message: '受控启动回执', requestId: 'request', sessionId: 'native' }); break
            case 'icode.entry.check': if (state.public) throw Object.assign(new Error('permission denied'), { status: 403 }); state.checkChecked = true; if (state.endOnCheck) state.staleRecentPending = false; result = { status: 'pending', message: '正在核对原请求' }; break
            case 'icode.entry.status': result = state.holdLaunch ? {status:'pending',message:'正在创建'} : state.endOnCheck && state.checkChecked ? { status: 'attention', recovery: 'retry', reason: 'request-ended', requestId: 'old-request', message: state.endOnCheckMessage ?? '官方 Skill 版本已更新，原请求尚未创建会话并已结束；请重新新建会话。' } : state.recoveringNew ? {status:'attention',recovery:'retry',message:'请确认配置后重试。'} : {status:'opened',message:'已打开'}; break
            case 'task.session.list': if (state.public) throw Object.assign(new Error('permission denied'), { status: 403 }); result = { sessions: [{ scope: { ...scope, linkId: 'linked-session' }, sessionOwnerId: state.subject, projectSessionId: 'project-session-one', title: '支付回归原生会话', latestReady: {syncedAt: null}, latestSnapshot: { snapshotId: 'fixed-snapshot', sourceRevision: 2 } }], nextCursor: null }; break
            case 'content.list': result = { content: command.input.kind === 'progress' ? Array.from({ length: 45 }, (_, index) => ({ id: `row-${index}` })) : [], hasMore: false }; break
            case 'content.get': result = { content: { id: command.input.id, actorId: command.input.id === 'row-44' ? 'ce35de6b-51e5-4989-9566-78d613da9a39' : state.subject, nodeId: scope.taskId === 'second' ? 'node-b' : 'node-a', body: { title: `${state.subject} row ${command.input.id}`, text: `已记录的业务进展 ${command.input.id}` }, createdAt: `2026-11-07T00:00:${String(Number(command.input.id.slice(4))).padStart(2, '0')}Z` } }; break
            case 'task.requests.list': result = { items: [], hasMore: false }; break
            case 'task.source.list': result = { sources: [], hasMore: false }; break
            case 'project-session.list': result = {sessions: [projectSession()]}; break
            case 'project-session.get': result = projectSession(); break
            case 'project-session.read': result = {state: 'ready', messages: [{role: 'user', content: '同事会话的完整云端正文'}], total: 1}; break
            case 'project-session.children.get': result = {children: []}; break
            case 'shared-session.lineage.origin.get': result = {parent: null}; break
            case 'project-session.options': result = {instances: [], bindings: [], selection: {bindingId: null}}; break
            case 'project.work.list': result = { subject: state.subject, items: [], nextAfter: null }; break
            default: throw new Error(`Unexpected assistant action: ${command.action}`)
          }
          if (wire.action === 'ui.submit') {
            const value = result
            result = operations.submit(async () => value, JSON.stringify(identity()))
          }
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
        } catch (error) { const status = (error as { status?: number }).status ?? 400; if (!('status' in (error as object))) state.errors.push(String(error)); response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) })) }
      }); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><body style="margin:0"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>')
  }).listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage({ viewport: { width: 1440, height: 1100 } }); page.setDefaultTimeout(8000)
  page.on('pageerror', error => state.errors.push(error.stack ?? error.message))
  return { state, page, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, release() { state.holdPreview = false; for (const item of state.held.splice(0)) if (!item.response.destroyed) item.response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: item.value })) }, releaseRecent(fail = false) { state.holdRecent = false; const recent = state.held.filter(item => item.part === 'recent'); state.held = state.held.filter(item => item.part !== 'recent'); for (const item of recent) if (!item.response.destroyed) item.response.writeHead(fail ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(fail ? {error: 'recent lookup unavailable'} : {result: item.value})); }, releaseNew() { state.holdNew = false; const selected = state.held.filter(item => item.part === 'new'); state.held = state.held.filter(item => item.part !== 'new'); for (const item of selected) if (!item.response.destroyed) item.response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({result: item.value})); }, async close() { await browser.close(); for (const item of state.held.splice(0)) item.response.destroy(); await closeTestServer(server) } }
}

caseTest('a failed local preference write does not turn a confirmed launch into another creation', {category:'unit',reason:'The native launch succeeds while only local selection storage rejects; the modal reports that distinction and offers close instead of reissuing work.',timeout:15000},async t=>{
  const f=await fixture();t.after(()=>f.close());f.state.sessionRequests=[]
  await f.page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await f.page.evaluate(()=>{const set=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key.startsWith('teams-session-selection:'))throw new Error('storage denied');return set.call(this,key,value)}})
  await f.page.getByRole('button',{name:'用 Agent 处理',exact:true}).click()
  const dialog=f.page.getByRole('dialog')
  await dialog.getByRole('button',{name:'新建会话',exact:true}).click()
  await dialog.getByText(/会话已打开，但无法保存选择/).waitFor()
  await dialog.getByRole('button',{name:'关闭',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(f.state.calls.filter(call=>call.action==='icode.entry.open').length,1)
  await f.page.waitForFunction(() => Object.entries(sessionStorage).some(([key, raw]) =>
    key.startsWith('teams.icode-entry.v1:') && JSON.parse(raw).pendingFrom === undefined))
  const entry = await f.page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith('teams.icode-entry.v1:'))?.[1])
  assert.ok(entry)
  assert.deepEqual((JSON.parse(entry) as EntryJournal).facts.map(item => item.event), ['intent', 'opened'])
  assert.deepEqual(f.state.entryFacts, (JSON.parse(entry) as EntryJournal).facts)
  assert.deepEqual(f.state.errors,[])
})

caseTest('task session launch still opens exactly once when recording the independent entry facts fails', {
  category: 'unit', reason: 'Browser storage rejection must not block dispatch, reopen a session or suppress the opened acknowledgement.', timeout: 20_000,
}, async t => {
  const f = await fixture()
  t.after(() => f.close())
  f.state.sessionRequests = []
  await f.page.goto(`${f.url}/#projects?task=first`)
  await f.page.evaluate(() => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('teams.icode-entry.v1:')) throw new Error('entry storage unavailable')
      original.call(this, key, value)
    }
  })
  await f.page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const dialog = f.page.getByRole('dialog')
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(f.state.calls.filter(call => call.action === 'icode.entry.open').length, 1)
  assert.deepEqual(f.state.errors, [])
})

caseTest('dismissing a pending task launch leaves the intent unconfirmed and recovers its original clock on reopen', {
  category: 'unit', reason: 'The background launch survives closing the prompt. Reattaching can confirm it without another user intent.', timeout: 30_000,
}, async t => {
  const f = await fixture()
  t.after(() => f.close())
  const { state, page } = f
  state.sessionRequests = []
  state.pendingLaunch = true
  await page.goto(`${f.url}/#projects?task=first`)
  const launch = page.getByRole('button', { name: '用 Agent 处理', exact: true })
  const dialog = page.getByRole('dialog')
  const journal = async (): Promise<EntryJournal> => page.evaluate(() =>
    JSON.parse(Object.entries(sessionStorage).find(([key]) => key.startsWith('teams.icode-entry.v1:'))![1]))
  state.holdLaunch = true
  await launch.click()
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click()
  await dialog.getByRole('button', { name: '收起窗口', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  const initial = (await journal()).facts
  assert.deepEqual(initial.map(item => item.event), ['intent', 'pending', 'unknown'])
  state.holdLaunch = false
  state.resumeOperationId = initial[0]!.operationId
  state.staleRecentPending = true
  await launch.click()
  await page.waitForFunction(() => Object.entries(sessionStorage).some(([key, value]) =>
    key.startsWith('teams.icode-entry.v1:') && JSON.parse(value).facts.at(-1)?.event === 'opened'))
  const final = (await journal()).facts
  assert.deepEqual(final.slice(0, -1), initial)
  assert.equal(final.at(-1)?.operationId, initial[0]!.operationId)
  assert.equal(state.calls.filter(call => call.action === 'icode.entry.open').length, 1)
  assert.deepEqual(state.errors, [])
})

caseTest('business session chooser retains exact selection across refresh and rejects late preview replacement', {category:'unit',reason:'The production assistant restores an object-scoped preference while separate delayed native previews cannot replace a newer explicit choice.',timeout:30000},async t=>{
  const f=await fixture();t.after(()=>f.close());const {page,state}=f
  state.sessionRequests=['request','older-request']
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button',{name:'用 Agent 处理',exact:true}).click()
  const dialog=page.getByRole('dialog')
  await dialog.getByRole('combobox',{name:'选择关联会话'}).click()
  await page.getByText(/较早的会话 · /).click()
  await dialog.getByText('较早的会话',{exact:true}).waitFor()
  await dialog.getByRole('button',{name:'取消',exact:true}).click()
  await page.reload()
  await page.getByRole('button',{name:'用 Agent 处理',exact:true}).click()
  await dialog.getByText('较早的会话',{exact:true}).waitFor()
  state.holdRecent=true
  const previewsRead = await observeBrowserReads(page, { action: 'icode.entry.preview', allowAbort: true }, { action: 'icode.entry.preview' })
  const heldPreview=page.waitForRequest(req=>req.method()==='POST'&&req.postDataJSON()?.action==='icode.entry.preview'&&req.postDataJSON()?.sourceRequestId==='request')
  await dialog.getByRole('combobox',{name:'选择关联会话'}).click()
  await page.getByText(/alice-private-first · /).click()
  const heldPreviewReq=await heldPreview
  const heldPreviewSettled=Promise.race([
    heldPreviewReq.response(),
    page.waitForEvent('requestfailed',req=>req===heldPreviewReq).then(()=>null),
  ])
  const olderPreview=page.waitForRequest(req=>req.method()==='POST'&&req.postDataJSON()?.action==='icode.entry.preview'&&req.postDataJSON()?.sourceRequestId==='older-request')
  await dialog.getByRole('combobox',{name:'选择关联会话'}).click()
  await page.getByText(/较早的会话 · /).click()
  const olderPreviewReq=await olderPreview
  const olderPreviewSettled=olderPreviewReq.response()
  f.releaseRecent()
  await Promise.all([heldPreviewSettled, olderPreviewSettled])
  await previewsRead()
  await dialog.getByText('较早的会话',{exact:true}).waitFor()
  assert.equal(await dialog.getByText('alice-private-first',{exact:true}).count(),0)
  await dialog.getByRole('button',{name:'打开原会话',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  const opened=state.calls.find((call:any)=>call.action==='icode.entry.open') as any
  assert.equal(opened.sourceRequestId,'older-request')
  assert.deepEqual(opened.scope,{projectId:'isolated-project',taskId:'first',nodeId:'node-a'})
  assert.deepEqual(state.errors,[])
})

caseTest('configuration session selection is explicit, object-scoped and restored without choosing the newest row', {category:'unit',reason:'The real panel chooses an exact request, persists its object preference, and isolates late directory responses under StrictMode.',timeout:30000}, async t => {
  const f=await fixture({configuration:true});t.after(()=>f.close());const {page}=f
  await page.goto(f.url)
  await page.getByRole('button',{name:'打开原会话',exact:true}).waitFor()
  await page.evaluate(()=>{
    const state=(window as any).configuration
    state.sessions.a.push({...state.sessions.a[0],requestId:'older-a',title:'较早的设计讨论',createdAt:'2026-11-06T00:00:00Z'})
    ;(window as any).selectConfiguration('b')
  })
  await page.getByRole('button',{name:'新建会话',exact:true}).waitFor()
  await page.evaluate(()=>(window as any).selectConfiguration('a'))
  await page.getByRole('combobox',{name:'关联会话'}).click()
  await page.getByText(/较早的设计讨论 · .* · 已启动/).click()
  await page.getByRole('button',{name:'打开原会话',exact:true}).click()
  assert.equal(await page.evaluate(()=>(window as any).configuration.calls.find((c:any)=>c.action==='assistant.session.resume').requestId),'older-a')
  await page.evaluate(()=>(window as any).selectConfiguration('b'))
  await page.getByRole('button',{name:'新建会话',exact:true}).waitFor()
  await page.evaluate(()=>(window as any).selectConfiguration('a'))
  await page.getByText('较早的设计讨论',{exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'打开原会话',exact:true}).isEnabled(),true)
  await page.getByRole('radio',{name:'新建会话',exact:true}).check()
  await page.getByRole('button',{name:'新建会话',exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>(window as any).configuration.calls.filter((c:any)=>c.action==='assistant.session.prepare').length),0)
  await page.evaluate(()=>{(window as any).configuration.holdList=true;(window as any).selectConfiguration('b')})
  await page.waitForFunction(()=>!!(window as any).configuration.listGates.b)
  await page.getByRole('radio',{name:'新建会话',exact:true}).check()
  await page.evaluate(()=>{(window as any).configuration.holdList=false;(window as any).selectConfiguration('a')})
  await page.getByText('较早的设计讨论',{exact:true}).waitFor()
  await page.evaluate(()=>(window as any).configuration.listGates.b())
  await page.getByText('较早的设计讨论',{exact:true}).waitFor()
  assert.deepEqual(f.state.errors,[])
})

caseTest('configuration assistant resumes its original request and retries an uncertain preparation without duplicating sessions', { category: 'unit', reason: 'Chromium exercises the real configuration panel with StrictMode and controlled Owner receipts; verifies original IDs, synchronous double clicks, explicit new mode and same-request retry. No native execution is claimed.', timeout: 30000 }, async t => {
  const f = await fixture({ configuration: true }); t.after(() => f.close()); const { page } = f
  await page.goto(f.url)
  await page.getByText('连接配置原会话', { exact: true }).waitFor()
  await page.getByRole('button', { name: '打开原会话', exact: true }).evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click() })
  await page.waitForFunction(() => (window as any).configuration.callbacks.length === 1)
  assert.deepEqual(await page.evaluate(() => (window as any).configuration.calls.filter((call: any) => call.action !== 'assistant.session.list' && call.action !== 'assistant.session.options').map((call: any) => [call.action, call.requestId])), [['assistant.session.resume', 'original-a']])
  await page.evaluate(() => { const fixture = (window as any); fixture.configuration.failNext = true; fixture.selectConfiguration('a', 'new') })
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  await page.getByText('请求结果待核对', { exact: true }).waitFor()
  const original = await page.evaluate(() => (window as any).configuration.calls.find((call: any) => call.action === 'assistant.session.prepare').requestId)
  assert.equal(await page.getByRole('button', { name: '继续创建', exact: true }).count(), 0)
  await page.evaluate(() => { (window as any).configuration.getStart = 'not-started' })
  await page.getByRole('button', { name: '刷新启动状态', exact: true }).click()
  await page.getByRole('button', { name: '继续创建', exact: true }).click()
  await page.getByText('已启动', { exact: true }).waitFor()
  const writes = await page.evaluate(() => (window as any).configuration.calls.filter((call: any) => call.action === 'assistant.session.prepare' || call.action === 'assistant.session.start').map((call: any) => [call.action, call.requestId]))
  assert.deepEqual(writes, [['assistant.session.prepare', original], ['assistant.session.prepare', original], ['assistant.session.start', original]])
  assert.notEqual(original, 'original-a')
  assert.deepEqual(f.state.errors, [])
})

caseTest('configuration assistant cancels late preparation on target replacement before any start or result callback', { category: 'unit', reason: 'A delayed controlled Owner deliberately ignores AbortSignal; the actual panel must cancel its continuation, preserve one request on double click and allow a fresh independent target under StrictMode.', timeout: 30000 }, async t => {
  const f = await fixture({ configuration: true }); t.after(() => f.close()); const { page } = f
  await page.goto(f.url)
  await page.evaluate(() => { const fixture = (window as any); fixture.configuration.hold = true; fixture.selectConfiguration('a', 'new') })
  await page.getByRole('button', { name: '新建会话', exact: true }).evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click() })
  await page.waitForFunction(() => !!(window as any).configuration.held)
  assert.equal(await page.evaluate(() => (window as any).configuration.calls.filter((call: any) => call.action === 'assistant.session.prepare').length), 1)
  const original = await page.evaluate(() => (window as any).configuration.calls.find((call: any) => call.action === 'assistant.session.prepare').requestId)
  await page.evaluate(() => (window as any).selectConfiguration('b', 'new'))
  await page.getByRole('button', { name: '新建会话', exact: true }).waitFor()
  await page.evaluate(() => { const state = (window as any).configuration; state.hold = false; state.held() })
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  await page.getByText('已启动', { exact: true }).waitFor()
  const calls = await page.evaluate(() => (window as any).configuration.calls.filter((call: any) => call.action !== 'assistant.session.list' && call.action !== 'assistant.session.options'))
  assert.deepEqual(calls.map((call: any) => [call.action, call.target.id]), [['assistant.session.prepare', 'a'], ['assistant.session.prepare', 'b'], ['assistant.session.start', 'b']])
  assert.notEqual(calls[1].requestId, original)
  assert.deepEqual(await page.evaluate(() => (window as any).configuration.callbacks), [calls[1].requestId])
  assert.deepEqual(f.state.errors, [])
})

caseTest('configuration progress retains preparation and settles a held start through read-only inspection', { category: 'unit', reason: 'Controlled late Owner response verifies phase visibility, receipt retention and zero replay after a successful get.', timeout: 30000 }, async t => {
  const f = await fixture({ configuration: true }); t.after(() => f.close()); const { page } = f
  await page.goto(f.url)
  await page.evaluate(() => { (window as any).configuration.holdStart = true; (window as any).selectConfiguration('b', 'new') })
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '准备完成，正在启动 iCode' }).waitFor()
  await page.getByText('准备完成', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '继续创建', exact: true }).count(), 0)
  await page.evaluate(() => { (window as any).configuration.getStart = 'started' })
  await page.getByRole('button', { name: '刷新启动状态', exact: true }).click()
  await page.getByText('已启动', { exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('.ant-btn-loading'))
  await page.evaluate(() => { (window as any).configuration.held() })
  assert.deepEqual(await page.evaluate(() => (window as any).configuration.calls.filter((c: any) => c.action !== 'assistant.session.list' && c.action !== 'assistant.session.options').map((c: any) => c.action)), ['assistant.session.prepare', 'assistant.session.start', 'assistant.session.get'])
  assert.deepEqual(f.state.errors, [])
})

caseTest('context abort releases busy immediately and a late ignored response cannot overwrite a replacement inspection', { category: 'unit', reason: 'The transport ignores abort; changing only the context signal must release the current lane without starting another session.', timeout: 30000 }, async t => {
  const f = await fixture({ configuration: true }); t.after(() => f.close()); const { page } = f
  await page.goto(f.url)
  await page.evaluate(() => { (window as any).configuration.hold = true; (window as any).selectConfiguration('b', 'new') })
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '正在准备配置会话' }).waitFor()
  await page.evaluate(() => (window as any).replaceConfigurationSignal())
  await page.getByText('等待已中止，结果待核对', { exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('.ant-btn-loading'))
  await page.evaluate(() => { (window as any).configuration.getStart = 'started' })
  await page.getByRole('button', { name: '刷新启动状态', exact: true }).click()
  await page.getByText('已启动', { exact: true }).waitFor()
  await page.evaluate(() => { (window as any).configuration.held() })
  assert.equal(await page.evaluate(() => (window as any).configuration.calls.filter((c: any) => c.action === 'assistant.session.start').length), 0)
  assert.deepEqual(f.state.errors, [])
})

caseTest('one global assistant retains tabs filters scroll and layout across committed routes and themes', { category: 'unit', reason: 'Actual global slot runtime, assistant and project provider in Chromium; public page projections and Owner HTTP are controlled, without native execution.', timeout: 45000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page } = f
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '切换 Teams 助手' }).click()
  await page.getByText('alice-private-first', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-contribution="teams-assistant:teams-assistant"]').count(), 1)
  assert.equal(await page.getByRole('button', { name: '用 Agent 处理', exact: true }).count(), 1)
  assert.equal(await page.getByText('原终端已打开', { exact: true }).count(), 1); assert.equal(await page.getByText('运行中', { exact: true }).count(), 0)
  await page.getByRole('tab', { name: '操作记录', exact: true }).click()
  await page.getByLabel('筛选助手内容').fill('row')
  await selectAntdOption(page, '助手查看对象', '任务 first · node-a')
  const unknownAuthor = page.getByRole('button', { name: '查看详情：alice row row-44', exact: true }); await unknownAuthor.waitFor(); await assertLocatorInnerText(unknownAuthor, /更新者/); assert.doesNotMatch(await unknownAuthor.innerText(), /ce35de6b/); await unknownAuthor.click(); const detail = page.getByRole('dialog').filter({ hasText: '已记录的业务进展 row-44' }); await detail.waitFor(); await detail.getByRole('button', { name: 'Close', exact: true }).click(); await detail.waitFor({ state: 'hidden' })
  const content = page.getByRole('region', { name: '助手内容', exact: true })
  await content.evaluate(element => { element.scrollTop = 360 })
  await page.waitForFunction(() => document.querySelector('[aria-label="助手内容"]')!.scrollTop >= 350)
  for (const name of ['任务二', '项目设置', '任务配置', '个人资料']) { await page.getByRole('link', { name, exact: true }).click(); assert.equal(await page.getByLabel('筛选助手内容').inputValue(), 'row'); assert.equal(await page.getByRole('tab', { name: '操作记录', exact: true }).getAttribute('aria-selected'), 'true') }
  assert.equal(await page.getByRole('button', { name: '用 Agent 处理', exact: true }).isDisabled(), true, 'a retained global project never supplies a personal page handling object')
  assert.ok(await content.evaluate(element => element.scrollTop) >= 350)
  await page.getByRole('tab', { name: '会话', exact: true }).click(); await page.getByRole('tab', { name: '操作记录', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[aria-label="助手内容"]')!.scrollTop >= 350)
  await page.getByRole('button', { name: '切换主题', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 900 })
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth)
  const dimensions = await page.locator('.global-tool-panel').evaluate(element => ({ bottom: element.getBoundingClientRect().bottom, height: element.getBoundingClientRect().height, width: element.getBoundingClientRect().width, viewport: innerHeight }))
  assert.ok(Math.abs(dimensions.bottom - dimensions.viewport) <= 1 && dimensions.width <= 390, JSON.stringify(dimensions)); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.getByRole('button', { name: '关闭Teams 助手' }).click(); await page.getByRole('button', { name: '切换 Teams 助手' }).click()
  assert.equal(await page.getByLabel('筛选助手内容').inputValue(), 'row')
  assert.equal(await page.evaluate(() => (window as any).mounts.tool), 1)
  assert.equal(f.state.calls.some(call => /sessions\.list|work\.native\.list|exec\.|\.start$|\.prepare$|\.append$/.test(call.action)), false)
  assert.deepEqual(f.state.errors, [])
  const screenshots = await mkdtemp(join(tmpdir(), 'teams-assistant-unit-'))
  t.after(() => rm(screenshots, { recursive: true, force: true }))
  await page.screenshot({ path: join(screenshots, 'narrow-dark.png') })
})

caseTest('narrow assistant record reading yields one visible dialog and restores scroll and keyboard focus', { category: 'unit', reason: 'Chromium opens actual RecordRows details through the retained global tool, checks the one-layer reading handoff, and returns with Escape without remounting or new business reads.', timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page } = f
  await page.setViewportSize({ width: 390, height: 900 })
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '切换 Teams 助手' }).click()
  await page.getByRole('tab', { name: '操作记录', exact: true }).click()
  await page.getByLabel('筛选助手内容').fill('row')
  const panel = page.locator('.global-tool-panel'), content = page.getByRole('region', { name: '助手内容', exact: true })
  const row = content.getByRole('button', { name: '查看详情：alice row row-0', exact: true })
  await row.focus(); const position = await content.evaluate(element => element.scrollTop)
  assert.ok(position > 300, 'the last record establishes a scrolled return target')
  const reads = f.state.calls.length, mounts = await page.evaluate(() => (window as any).mounts.provider)
  await row.press('Enter')
  const detail = page.getByRole('dialog').filter({ hasText: '已记录的业务进展 row-0' })
  await detail.waitFor(); await panel.waitFor({ state: 'hidden' })
  assert.equal(await page.getByRole('dialog').count(), 1)
  await page.keyboard.press('Escape'); await detail.waitFor({ state: 'hidden' }); await panel.waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-reading-id') === 'progress:row-0')
  assert.ok(Math.abs(await content.evaluate(element => element.scrollTop) - position) <= 1)
  assert.equal(await page.getByLabel('筛选助手内容').inputValue(), 'row')
  assert.equal(await page.getByRole('tab', { name: '操作记录', exact: true }).getAttribute('aria-selected'), 'true')
  assert.equal(await page.getByRole('button', { name: '切换 Teams 助手' }).getAttribute('aria-expanded'), 'true')
  assert.equal(await page.getByRole('dialog').count(), 1)
  assert.equal(await page.evaluate(() => (window as any).mounts.provider), mounts)
  assert.equal(f.state.calls.length, reads)
  assert.equal(await page.evaluate(() => (window as any).mounts.tool), 1)
  assert.deepEqual(f.state.errors, [])
})

caseTest('assistant restores focus when a suspended record becomes visible after a delayed layout', {
  category: 'unit', reason: 'Hold the actual parent content hidden past the former frame budget and control when the trigger becomes measurable.',
  timeout: 35000,
}, async t => {
  const f = await fixture()
  t.after(() => f.close())
  const { page } = f
  await page.clock.install()
  await page.setViewportSize({ width: 390, height: 900 })
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '切换 Teams 助手' }).click()
  await page.getByRole('tab', { name: '操作记录', exact: true }).click()
  const row = page.getByRole('button', { name: '查看详情：alice row row-0', exact: true })
  for (const interrupted of [false, true]) {
    await row.focus()
    await row.press('Enter')
    const detail = page.getByRole('dialog').filter({ hasText: '已记录的业务进展 row-0' })
    await detail.waitFor()
    const panel = page.locator('.global-tool-panel')
    await panel.waitFor({ state: 'hidden' })
    const hold = await page.addStyleTag({ content: '.global-tool-panel .global-panel-body { display: none !important }' })
    await page.keyboard.press('Escape')
    await detail.waitFor({ state: 'hidden' })
    await panel.waitFor()
    await page.clock.runFor(500)
    await row.waitFor({ state: 'hidden' })
    if (interrupted) await page.keyboard.press('Tab')
    await hold.evaluate(el => el.parentNode!.removeChild(el))
    await row.waitFor()
    if (interrupted) {
      await row.evaluate(el => new Promise<void>(resolve => {
        const layout = new ResizeObserver(() => { layout.disconnect(); resolve() })
        layout.observe(el)
      }))
      assert.equal(await row.evaluate(el => el === document.activeElement), false)
    } else {
      await page.waitForFunction(() => document.activeElement?.getAttribute('data-reading-id') === 'progress:row-0', undefined, { timeout: 3000 })
    }
  }
  assert.deepEqual(f.state.errors, [])
})

caseTest('public and member assistant details use authorized names and disclose exact references only on demand', { category: 'unit', reason: 'Actual RecordRows and shared-session details read controlled authorized projections; verifies public neutral attribution, member names, self attribution, collapsed machine references and exact copy values without directory expansion.', timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f
  const author = 'ce35de6b-51e5-4989-9566-78d613da9a39', source = 'task:first/progress:row-44@1'
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '切换 Teams 助手' }).click()
  await page.getByRole('tab', { name: '操作记录', exact: true }).click()
  await page.evaluate(author => (window as any).setVisibleMembers([{ id: author, name: '周澄' }]), author)
  const row = page.getByRole('button', { name: '查看详情：alice row row-44', exact: true })
  await row.getByText(/周澄/).waitFor(); await row.click()
  const detail = page.getByRole('dialog').filter({ hasText: '已记录的业务进展 row-44' })
  await detail.getByText(/周澄 ·/).waitFor()
  assert.equal(await detail.getByText(author, { exact: true }).isVisible(), false)
  assert.equal(await detail.getByText(source, { exact: true }).isVisible(), false)
  assert.equal(await detail.getByRole('button', { name: /Copy/ }).count(), 0)
  assert.equal(await detail.locator('time').getAttribute('datetime'), '2026-11-07T00:00:44Z')
  await assertLocatorInnerText(detail.locator('time'), /2026/)
  await page.evaluate('Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async value => { window.copiedReference = value } } })')
  await detail.getByRole('button', { name: /引用信息/ }).click()
  await detail.getByText(author, { exact: true }).waitFor(); await detail.getByText(source, { exact: true }).waitFor()
  await detail.locator('code').filter({ hasText: source }).locator('..').getByRole('button', { name: /Copy/ }).click()
  await page.waitForFunction(value => (window as any).copiedReference === value, source)
  await detail.getByRole('button', { name: 'Close', exact: true }).click(); await detail.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '查看详情：alice row row-43', exact: true }).click()
  const ownDetail = page.getByRole('dialog', { name: 'alice row row-43', exact: true }); await ownDetail.getByText(/我 ·/).waitFor()
  assert.equal(await ownDetail.getByText('alice', { exact: true }).isVisible(), false)
  await ownDetail.getByRole('button', { name: 'Close', exact: true }).click(); await ownDetail.waitFor({ state: 'hidden' })
  await page.getByRole('tab', { name: '会话', exact: true }).click()
  const shared = page.getByRole('button', { name: '查看详情：支付回归原生会话', exact: true }); await shared.waitFor()
  const panel = page.getByRole('complementary', { name: 'Teams 助手', exact: true }); await assertLocatorInnerText(panel, /支付回归原生会话/); await assertLocatorInnerText(panel, /已同步/); await assertLocatorInnerText(panel, /我/); assert.doesNotMatch(await panel.innerText(), /linked-session|linked-s|fixed-snapshot|已就绪 · v2/)
  await page.getByRole('textbox', { name: '筛选助手内容', exact: true }).fill('支付回归'); await shared.waitFor(); await page.getByRole('textbox', { name: '筛选助手内容', exact: true }).fill('')
  await shared.click()
  const sessionDetail = page.getByRole('dialog', { name: '支付回归原生会话', exact: true }); await sessionDetail.getByText('同事会话的完整云端正文', { exact: true }).waitFor()
  await sessionDetail.getByRole('button', { name: '从此会话继续', exact: true }).click({ trial: true })
  assert.ok(state.calls.some(call => call.action === 'project-session.read'))
  await sessionDetail.getByRole('button', { name: 'Close', exact: true }).click(); await sessionDetail.waitFor({ state: 'hidden' })
  await page.getByRole('tab', { name: '操作记录', exact: true }).click(); await row.waitFor()
  state.public = true; const before = state.calls.length
  await page.evaluate(() => (window as any).publicView())
  await page.getByRole('button', { name: '刷新助手' }).click(); await row.click()
  await detail.getByText(/周澄 ·/).waitFor()
  assert.equal(await detail.getByText(source, { exact: true }).isVisible(), false)
  await detail.getByRole('button', { name: 'Close', exact: true }).click(); await detail.waitFor({ state: 'hidden' })
  await page.evaluate(() => (window as any).setVisibleMembers([])); await row.getByText(/更新者/).waitFor(); await row.click()
  await detail.getByText(/更新者 ·/).waitFor()
  assert.equal(await detail.getByText(author, { exact: true }).isVisible(), false)
  await detail.getByRole('button', { name: /引用信息/ }).click(); await detail.getByText(source, { exact: true }).waitFor()
  assert.equal(state.calls.slice(before).some(call => /directory|members|session\.list|entry\.preview/.test(call.action)), false)
  assert.deepEqual(state.errors, [])
})

async function waitForPresentedDrawer(dialog: import('playwright').Locator) {
  const wrapper = dialog.locator('xpath=ancestor::div[contains(@class, "ant-drawer-content-wrapper")][1]')
  await wrapper.and(dialog.page().locator('.ant-drawer-open .ant-drawer-content-wrapper:not([class*="-appear"]):not([class*="-enter"]):not([class*="-leave"])')).waitFor()
  await wrapper.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)).then(() => undefined))
}

caseTest('public and member assistant reading restores final focus after the parent drawer finishes presenting', { category: 'unit', reason: 'Actual GlobalTools, assistant and RecordRows use separate production browser bundles at 390px; Escape originates from reading Close, and final focus is asserted after browser animations finish without sleep or an onPresent spy.', timeout: 35000 }, async () => {
  for (const publicAccess of [false, true]) {
    const f = await fixture({ separateBundles: true }); const { page, state } = f; state.public = publicAccess
    try {
      await page.setViewportSize({ width: 390, height: 844 }); await page.goto(`${f.url}/#projects?task=first&node=node-a`)
      const toggle = page.getByRole('button', { name: '切换 Teams 助手' }); await toggle.waitFor()
      if (publicAccess) await page.evaluate(() => (window as any).publicView())
      await toggle.click(); await page.getByRole('tab', { name: '操作记录', exact: true }).click(); await page.getByLabel('筛选助手内容').fill('row')
      const row = page.getByRole('button', { name: '查看详情：alice row row-0', exact: true }), panel = page.locator('.global-tool-panel')
      await row.focus(); const position = await page.getByRole('region', { name: '助手内容' }).evaluate(element => element.scrollTop)
      await row.press('Enter')
      const detail = page.getByRole('dialog', { name: 'alice row row-0', exact: true }); await detail.waitFor(); await panel.waitFor({ state: 'hidden' })
      await waitForPresentedDrawer(detail); await detail.getByRole('button', { name: 'Close', exact: true }).focus(); const reads = state.calls.length
      const rendering = await page.context().newCDPSession(page); await rendering.send('Emulation.setCPUThrottlingRate', { rate: 8 })
      await page.keyboard.press('Escape'); await detail.waitFor({ state: 'hidden' }); await panel.waitFor({ state: 'visible' }); await waitForPresentedDrawer(panel.getByRole('dialog'))
      assert.equal(await row.evaluate(element => document.activeElement === element), true, publicAccess ? 'public record regains final focus' : 'member record regains final focus')
      assert.equal(await page.getByRole('region', { name: '助手内容' }).evaluate(element => element.scrollTop), position)
      assert.equal(await page.getByLabel('筛选助手内容').inputValue(), 'row')
      assert.equal(await page.getByRole('dialog').count(), 1); assert.equal(state.calls.length, reads)
      assert.deepEqual(state.errors, [])
    } finally { await f.close() }
  }
})

caseTest('assistant reading keeps desktop presentation and releases a revoked narrow detail', { category: 'unit', reason: 'Actual global and record drawers exercise a completed open/close animation and identity revocation; only the overlay owns Escape and revoked details cannot keep the new panel suspended.', timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page } = f
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '切换 Teams 助手' }).click()
  await page.getByRole('tab', { name: '操作记录', exact: true }).click()
  const panel = page.locator('.global-tool-panel'), row = page.getByRole('button', { name: '查看详情：alice row row-0', exact: true })
  await row.focus(); await row.press('Enter')
  const detail = page.getByRole('dialog').filter({ hasText: '已记录的业务进展 row-0' })
  await detail.waitFor(); assert.equal(await panel.isVisible(), true)
  await waitForPresentedDrawer(detail)
  await page.keyboard.press('Escape'); await detail.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-reading-id') === 'progress:row-0')
  assert.equal(await panel.isVisible(), true)
  assert.equal(await page.getByRole('button', { name: '切换 Teams 助手' }).getAttribute('aria-expanded'), 'true')
  await page.setViewportSize({ width: 390, height: 900 })
  await row.press('Enter'); await detail.waitFor(); await panel.waitFor({ state: 'hidden' })
  f.state.subject = 'bob'; await page.evaluate(() => (window as any).switchIdentity('bob'))
  await detail.waitFor({ state: 'hidden' }); await panel.waitFor({ state: 'visible' })
  await page.getByText('bob-private-first', { exact: true }).waitFor()
  assert.equal(await page.getByRole('dialog').count(), 1)
  assert.equal(await page.getByRole('button', { name: '查看详情：alice row row-0', exact: true }).count(), 0)
  assert.equal(await page.getByRole('tab', { name: '会话', exact: true }).getAttribute('aria-selected'), 'true')
  assert.equal(await page.evaluate(() => (window as any).mounts.tool), 1)
  assert.deepEqual(f.state.errors, [])
})

caseTest('global processing modal captures the original object and cwd while next page defaults change', { category: 'unit', reason: 'Actual production single modal uses controlled read-only previews and explicit launch receipts; checks default/recent unavailable/new paths and no launch before final confirmation.', timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const modal = page.getByRole('dialog').filter({ hasText: '返回原会话' })
  await modal.getByText('/original-first-root', { exact: true }).waitFor()
  assert.equal(state.calls.some(call => call.action === 'icode.entry.open'), false)
  await page.evaluate(() => { location.hash = '#projects?task=second&node=node-b' })
  await modal.getByRole('button', { name: '打开原会话', exact: true }).click(); await modal.waitFor({ state: 'hidden' })
  const first = state.calls.find(call => call.action === 'icode.entry.open')!
  assert.deepEqual(first.scope, { projectId: 'isolated-project', taskId: 'first', nodeId: 'node-a' }); assert.equal(first.mode, 'default')
  state.recent = false
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  await modal.getByText('原会话实例暂不可核验', { exact: true }).waitFor()
  assert.equal(await modal.getByRole('radio', { name: '返回原会话', exact: true }).isDisabled(), true)
  assert.equal(await modal.getByRole('button', { name: '重新读取', exact: true }).isEnabled(), true)
  await modal.getByRole('button', { name: '重新读取', exact: true }).click()
  assert.equal(state.calls.filter(call => call.action === 'icode.entry.open').length, 1, 'retrying an unavailable preview does not launch a session')
  await modal.getByRole('radio', { name: '新建会话', exact: true }).check(); await modal.getByText('/new-project-root', { exact: true }).waitFor(); await modal.getByRole('button', { name: '新建会话', exact: true }).click(); await modal.waitFor({ state: 'hidden' })
  assert.deepEqual(state.calls.filter(call => call.action === 'icode.entry.open').at(-1)!.scope, { projectId: 'isolated-project', taskId: 'second', nodeId: 'node-b' })
  await page.getByRole('link', { name: '项目概览', exact: true }).click(); await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click(); await modal.getByText('/original-project-root', { exact: true }).waitFor()
  assert.equal(state.calls.filter(call => call.action === 'icode.entry.preview').at(-1)!.scope.taskId, undefined)
  await modal.getByRole('button', { name: '取消', exact: true }).click()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.deepEqual(state.errors, [])
})

caseTest('global assistant isolates late responses on identity service and permission changes', { category: 'unit', reason: 'Production bound transport and region cancellation are exercised against delayed controlled Owner replies; no previous identity data or private session queries survive the new scope.', timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f; state.holdPreview = true
  await page.goto(`${f.url}/#projects?task=first&node=node-a`); await page.getByRole('button', { name: '切换 Teams 助手' }).click()
  await page.waitForFunction(() => document.body.textContent?.includes('正在读取'))
  state.subject = 'bob'; await page.evaluate(() => (window as any).switchIdentity('bob')); f.release()
  await page.getByText('bob-private-first', { exact: true }).waitFor(); assert.equal(await page.getByText('alice-private-first', { exact: true }).count(), 0)
  await page.getByLabel('筛选助手内容').fill('bob')
  state.service = 'b'; await page.evaluate(() => (window as any).switchIdentity('bob', 'b'))
  assert.equal(await page.getByLabel('筛选助手内容').inputValue(), '')
  await page.getByText('bob-private-first', { exact: true }).waitFor()
  state.public = true; const before = state.calls.length; await page.evaluate(() => (window as any).publicView())
  await page.getByText('公开只读不开放原生会话或共享会话', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '用 Agent 处理', exact: true }).isDisabled(), true)
  assert.equal(state.calls.slice(before).some(call => call.action === 'task.session.list' || call.action === 'icode.entry.preview'), false)
  await page.evaluate(() => (window as any).publicView(false))
  await page.getByText('公开只读', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('筛选助手内容').count(), 0)
  assert.equal(await page.getByRole('checkbox', { name: '我的', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: '刷新助手', exact: true }).count(), 0)
  await page.getByRole('tab', { name: '操作记录', exact: true }).click()
  await page.getByLabel('筛选助手内容').waitFor()
  assert.equal(state.calls.slice(before).some(call => call.action === 'task.session.list' || call.action === 'icode.entry.preview'), false)
  assert.deepEqual(state.errors, [])
})

caseTest('global providers replace revoke and conflict explicitly without remounting the assistant', { category: 'unit', reason: 'The actual registry retires provider mounts and intents while keeping the global tool lease; collisions and missing providers are visible and require fresh authorized reads.', timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page } = f
  await page.goto(`${f.url}/#projects?task=first&node=node-a`); await page.getByRole('button', { name: '切换 Teams 助手' }).click(); await page.getByText('alice-private-first', { exact: true }).waitFor()
  const originalProviderMounts = await page.evaluate(() => (window as any).mounts.provider); await page.evaluate(() => (window as any).replaceProvider()); await page.getByText('alice-private-first', { exact: true }).waitFor(); assert.ok(await page.evaluate(() => (window as any).mounts.cleaned) > 0); assert.ok(await page.evaluate(() => (window as any).mounts.provider) > originalProviderMounts)
  await page.getByRole('button', { name: '刷新助手' }).click(); await page.getByText('alice-private-first', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).mounts.tool), 1)
  await page.evaluate(() => (window as any).conflict()); await page.getByText('页面处理对象提供者冲突', { exact: true }).waitFor(); assert.equal(await page.getByRole('button', { name: '用 Agent 处理', exact: true }).isDisabled(), true)
  await page.evaluate(() => (window as any).removeProvider()); await page.getByText('当前页面尚未提供处理能力', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('筛选助手内容').count(), 0)
  assert.equal(await page.getByRole('tab', { name: '会话', exact: true }).count(), 0)
  assert.equal(await page.evaluate(() => (window as any).mounts.tool), 1)
  assert.deepEqual(f.state.errors, [])
})

caseTest('iCode new-session preparation is independent of slow recent sessions and ignores late retired previews', { category: 'unit', reason: 'Chromium holds the recent branch while the new-session preview completes, checks explicit selection through late success or failure, and retires old-scope responses on close.', timeout: 35000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  const dialog = () => page.getByRole('dialog'), enter = () => page.getByRole('button', {name:'用 Agent 处理',exact:true}).click()
  const fresh = () => dialog().getByRole('button',{name:'新建会话',exact:true})
  const recent = () => dialog().getByRole('region',{name:'关联会话',exact:true})
  for (const fail of [false, true]) {
    state.holdRecent = true; await enter(); await fresh().waitFor(); await fresh().click({trial:true})
    assert.equal(await recent().getByRole('radio').isDisabled(),true)
    assert.equal(await recent().locator('.ant-spin').count(),1)
    if (fail) await dialog().getByRole('radio',{name:'新建会话',exact:true}).click()
    else await dialog().getByRole('radio',{name:'新建会话',exact:true}).check()
    const returned = page.waitForResponse(response => response.request().postDataJSON()?.action === 'icode.entry.preview' && response.request().postDataJSON()?.part === 'recent')
    f.releaseRecent(fail); await returned
    if (!fail) await recent().getByText('alice-private-first',{exact:true}).waitFor()
    else await recent().locator('.ant-spin').waitFor({state:'hidden'})
    assert.equal(await dialog().getByRole('radio',{name:'新建会话',exact:true}).isChecked(),true)
    await fresh().click({trial:true}); assert.equal(state.calls.filter(call => call.action === 'icode.entry.open').length,0)
    await dialog().getByRole('button',{name:'取消',exact:true}).click()
  }
  state.holdRecent = true; await enter(); await fresh().click({trial:true})
  await dialog().getByRole('button',{name:'取消',exact:true}).click()
  await page.evaluate(() => (window as any).setScope({kind:'task',taskId:'second'}))
  await enter(); await fresh().click({trial:true}); f.releaseRecent()
  await recent().getByText('alice-private-second',{exact:true}).waitFor()
  assert.equal(await dialog().getByText('alice-private-first',{exact:true}).count(),0)
  await dialog().getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(state.calls.filter(call => call.action === 'icode.entry.open').length,0)
  state.holdRecent=true;await enter();await fresh().click();await dialog().waitFor({state:'hidden'})
  const opened=state.calls.filter(call=>call.action==='icode.entry.open');assert.equal(opened.length,1);assert.equal(opened[0].mode,'new');assert.equal(opened[0].previewProof,'new:second')
  f.releaseRecent();assert.equal(await dialog().count(),0)

  state.holdRecent=true;state.pendingLaunch=true;state.staleRecentPending=true
  await enter();await fresh().click();await dialog().getByRole('button',{name:'正在创建…',exact:true}).waitFor()
  const submitted=state.calls.filter(call=>call.action==='icode.entry.open').at(-1)!
  const beforeLate=state.calls.length
  const polled=page.waitForRequest(request=>request.method()==='POST'&&request.postDataJSON()?.action==='icode.entry.status')
  f.releaseRecent();const status=(await polled).postDataJSON()
  assert.equal(status.operationId,submitted.operationId);assert.notEqual(status.operationId,'retired-operation')
  await dialog().waitFor({state:'hidden'})
  const receipts: EntryJournal[] = await page.evaluate(() => Object.entries(sessionStorage)
    .filter(([key]) => key.startsWith('teams.icode-entry.v1:')).map(([, raw]) => JSON.parse(raw)))
  const facts = receipts.flatMap(item => item.facts).filter(item => item.operationId === submitted.operationId)
  assert.deepEqual(facts.map(item => item.event), ['intent', 'pending', 'opened'])
  assert.ok(facts[2]!.atMs > facts[0]!.atMs)
  assert.ok(facts.every(item => Object.keys(item).sort().join(',') === 'atMs,event,operationId'))
  assert.equal(state.calls.slice(beforeLate).some(call=>call.action==='icode.entry.check'||call.action==='icode.entry.open'||call.operationId==='retired-operation'),false)
  assert.equal(state.calls.filter(call=>call.action==='icode.entry.open').length,2)

  state.holdNew=true;state.recoveringNew=true;const beforeRecovery=state.calls.length
  await enter();await dialog().getByRole('button',{name:'正在确认会话状态',exact:true}).waitFor()
  assert.equal(await dialog().getByText('/new-project-root',{exact:true}).count(),0)
  f.releaseNew();await dialog().getByText('/new-project-root',{exact:true}).waitFor()
  await dialog().getByText('受控实例',{exact:true}).waitFor();await dialog().getByText('受控模型',{exact:true}).waitFor()
  await dialog().getByText('请确认配置后重试。',{exact:true}).waitFor()
  const recoveryCalls=state.calls.slice(beforeRecovery)
  assert.equal(recoveryCalls.some(call=>call.action==='icode.entry.open'||call.action==='icode.entry.check'),false)
  assert.deepEqual(recoveryCalls.filter(call=>call.action==='icode.entry.status').map(call=>call.operationId),['existing-new-operation'])
  assert.equal(await dialog().getByRole('radio',{name:'新建会话',exact:true}).isChecked(),true)
  await dialog().getByRole('button',{name:'取消',exact:true}).click()
  assert.deepEqual(state.errors,[])
})

caseTest('project sessions page publishes a project handling capability without a selected task', {category: 'unit', reason: 'The actual page capability publisher and global assistant mount under the UI state runtime; project handling remains available without a task or node.', timeout: 30000}, async t => {
  const f = await fixture({sessionsPage: true}); t.after(() => f.close())
  await f.page.goto(`${f.url}/#projects?project=isolated-project&tab=sessions`)
  const launch = f.page.getByRole('button', {name: '用 Agent 处理', exact: true})
  await launch.waitFor(); await f.page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[aria-label="用 Agent 处理"]')?.disabled)
  await launch.click()
  await f.page.getByText('/original-project-root', {exact: true}).waitFor()
  assert.deepEqual(f.state.calls.find(call => call.action === 'icode.entry.preview')?.scope, {projectId: 'isolated-project'})
  assert.deepEqual(f.state.errors, [])
})

caseTest('project assistant reads colleague cloud sessions and opens independent continuation with shared filters', {category: 'unit', reason: 'The actual session-management region runs inside the assistant, reads cloud history, honors assistant filters and offers independent continuation without task associations.', timeout: 30000}, async t => {
  const f = await fixture(); t.after(() => f.close())
  await f.page.goto(`${f.url}/#projects`)
  await f.page.getByRole('button', {name: '切换 Teams 助手'}).click()
  const view = f.page.getByRole('button', {name: '支付回归原生会话', exact: true})
  await view.waitFor()
  assert.equal(await f.page.getByLabel('筛选项目会话').count(), 0)
  await f.page.getByRole('checkbox', {name: '我的', exact: true}).check()
  await view.waitFor({state: 'hidden'})
  await f.page.getByRole('checkbox', {name: '我的', exact: true}).uncheck()
  await view.waitFor()
  const beforeRefresh = f.state.calls.filter(call => call.action === 'project-session.list').length
  await f.page.getByRole('button', {name: '刷新助手', exact: true}).click()
  await view.waitFor()
  assert.ok(f.state.calls.filter(call => call.action === 'project-session.list').length > beforeRefresh)
  await f.page.getByLabel('筛选助手内容').fill('不存在的会话')
  await view.waitFor({state: 'hidden'})
  await f.page.getByLabel('筛选助手内容').fill('支付回归')
  await view.click()
  await f.page.getByText('同事会话的完整云端正文', {exact: true}).waitFor()
  await f.page.getByRole('button', {name: '从此会话继续', exact: true}).click()
  await f.page.getByRole('dialog', {name: '从此会话继续', exact: true}).waitFor()
  assert.ok(f.state.calls.some(call => call.action === 'project-session.read'))
  assert.ok(f.state.bundleCalls.filter(call => call.action.startsWith('project-session.')).every(call => call.bundle === 'session-management'))
  assert.equal(f.state.calls.some(call => call.action === 'task.session.list'), false)
  assert.deepEqual(f.state.errors, [])
})

caseTest('adopted pending iCode launch clears cleanly on request-ended and lets user start a fresh session', {
  category: 'unit',
  reason: 'Chromium exercises ScopedICode + ScopedICodeView when an adopted pending request ends after Official Skill upgrade; verifies truthful status title and immediate fresh launch without reopening the modal.',
  timeout: 30000,
}, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f
  state.staleRecentPending = true
  state.recoveringNew = true
  state.endOnCheck = true
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('请确认配置后重试。', { exact: true }).waitFor()
  const retry = dialog.getByRole('button', { name: '核对状态', exact: true })
  await retry.waitFor()
  await retry.click()
  await dialog.getByText('原请求已结束', { exact: true }).waitFor()
  await dialog.getByText('官方 Skill 版本已更新，原请求尚未创建会话并已结束；请重新新建会话。', { exact: true }).waitFor()
  assert.equal(await dialog.getByText('会话已打开', { exact: true }).count(), 0, 'ended request must never masquerade as an opened session')
  const freshButton = dialog.getByRole('button', { name: '新建会话', exact: true })
  await freshButton.waitFor()
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('button[aria-label="新建会话"]')?.disabled)
  await freshButton.click()
  await dialog.waitFor({ state: 'hidden' })
  const opened = state.calls.filter(call => call.action === 'icode.entry.open')
  assert.equal(opened.length, 1)
  assert.notEqual(opened[0]!.operationId, 'existing-new-operation')
  assert.deepEqual(state.errors, [])
})

caseTest('request-ended from read_fixed_context confirm localizes copy and enables immediate fresh session launch', {
  category: 'unit',
  reason: 'Regression for uc-e2e-01 UI copy & recovery: verifies internal read_fixed_context confirm token is localized out of primary summary into collapsible details while immediately re-enabling fresh launch.',
  timeout: 30000,
}, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f
  state.staleRecentPending = true
  state.recoveringNew = true
  state.endOnCheck = true
  state.endOnCheckMessage = '模型在准备轮中未完成必读上下文确认（read_fixed_context confirm），连接已释放；请重试或新建会话。'
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '核对状态', exact: true }).click()
  await dialog.getByText('原请求已结束', { exact: true }).waitFor()
  await dialog.getByText('模型在会话初始化阶段未能完成必读上下文确认，连接已释放；请重新新建会话。', { exact: true }).waitFor()
  assert.equal(await dialog.getByText(/read_fixed_context confirm/).count(), 0, 'internal protocol token must stay inside collapsible details by default')
  const freshButton = dialog.getByRole('button', { name: '新建会话', exact: true })
  await freshButton.waitFor()
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('button[aria-label="新建会话"]')?.disabled)
  await freshButton.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(state.errors, [])
})

caseTest('configuration panel keeps template title, aligns default button label, avoids review-mode on 4xx refusal and recovers deadlocks via abandon', {
  category: 'unit',
  reason: 'Regression for P0-1 launch modal UX: verifies generic options.title cannot overwrite object.title, raw 32-hex model IDs resolve to modelName, default mode with unselected multiple sessions shows disabled 打开原会话 instead of 新建会话, pre-creation HTTP 409 refusal does not misenter 待确认状态 or call get on a missing requestId, and 放弃异常请求并新建 unblocks fresh creation.',
  timeout: 30000,
}, async t => {
  const f = await fixture({ configuration: true }); t.after(() => f.close()); const { page } = f
  await page.goto(f.url)
  await page.getByRole('button', { name: '打开原会话', exact: true }).waitFor()

  await page.evaluate(() => {
    const state = (window as any).configuration
    const hexId = 'eb72321e424044b796484e52a40e1101'
    state.objectOverride = { kind: 'template', title: '默认研发协作模板' }
    state.optionsOverride = {
      title: '任务模板',
      canLaunch: true,
      canModify: true,
      environment: { available: true, instanceName: 'iCode', roleName: '代码助手', modelName: 'DeepSeek V4.1 Flash', roleId: 'Code', modelId: hexId },
    }
    state.sessions.b = [
      { requestId: 'deadlocked-b', title: '默认研发协作模板', createdAt: '2026-11-08T00:00:00Z', preparation: 'prepared', context: 'unknown', start: 'unknown', canAbandon: true, opened: false, roleName: 'Code', modelName: hexId, roleId: 'Code', modelId: hexId, diagnostic: 'Official Skill selection changed after the context request was prepared' },
      { requestId: 'older-b', title: '默认研发协作模板', createdAt: '2026-11-07T00:00:00Z', preparation: 'prepared', context: 'loaded', start: 'started', opened: true, roleName: 'Code', modelName: hexId, roleId: 'Code', modelId: hexId, native: { sessionId: 'native-older-b', cwd: '/tmp/assistant-workspaces/0123456789abcdef0123456789abcdef' } },
    ]
    ;(window as any).selectConfiguration('b', 'default')
  })
  await page.getByText('默认研发协作模板', { exact: true }).waitFor()
  assert.equal(await page.getByText('DeepSeek V4.1 Flash', { exact: true }).count(), 1)
  assert.equal(await page.getByText('eb72321e424044b796484e52a40e1101').count(), 0)
  assert.equal(await page.getByText(/0123456789abcdef/).count(), 0)
  const openBtn = page.getByRole('button', { name: '打开原会话', exact: true })
  await openBtn.waitFor()
  assert.equal(await openBtn.isDisabled(), true)
  assert.equal(await page.getByRole('button', { name: '新建会话', exact: true }).count(), 0)

  await page.getByRole('radio', { name: '新建会话', exact: true }).check()
  await page.evaluate(() => {
    (window as any).configuration.failNextHttp = {
      status: 409,
      message: 'An original configuration request is unresolved; inspect or retry that request before creating another',
    }
  })
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  await page.getByText('未能创建会话', { exact: true }).waitFor()
  await page.getByText(/存在未决的配置会话请求/).waitFor()
  assert.equal(await page.getByText('暂未收到启动确认', { exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: '刷新启动状态', exact: true }).count(), 0)

  await page.getByRole('button', { name: '放弃异常请求并新建', exact: true }).click()
  await page.waitForFunction(() => (window as any).configuration.calls.some((c: any) => c.action === 'assistant.session.abandon' && c.requestId === 'deadlocked-b'))
  await page.getByText('已启动', { exact: true }).waitFor()
  assert.equal(await page.getByText('未能创建会话', { exact: true }).count(), 0)
  assert.equal(await page.evaluate(() => (window as any).configuration.calls.filter((c: any) => c.action === 'assistant.session.get').length), 0)
  assert.deepEqual(f.state.errors, [])
})

caseTest('failed iCode session creation keeps directory selector unlocked, localizes skill conflict error while preserving raw detail, and locks only uncertain launches', {
  category: 'unit',
  reason: 'Regression for uc-tc-01-icode-delivery and uc-tc-09-node-launch-focus: verifies confirmed launch failure keeps 更换目录 available (never showing 已锁定), localizes Skill ownership conflict with original detail inside 详情, resets failed operation after changing directory, and still locks directory when launch status is uncertain.',
  timeout: 30000,
}, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f
  state.sessionRequests = []
  state.openResultOverride = {
    status: 'attention',
    recovery: 'retry',
    requestId: 'req-skill-conflict',
    message: 'Same-name Skill has no official ownership marker; resolve it explicitly before updating',
  }
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '更换目录', exact: true }).waitFor()
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click()

  await dialog.getByText('未能创建会话', { exact: true }).waitFor()
  await dialog.getByText(/本机已存在同名非官方 Skill，缺少官方归属标记/).waitFor()
  assert.equal(await dialog.getByText('已锁定', { exact: true }).count(), 0, 'failed launch must not lock the workspace directory selector')
  const changeDir = dialog.getByRole('button', { name: '更换目录', exact: true })
  await changeDir.waitFor()
  assert.equal(await changeDir.isEnabled(), true)

  await dialog.getByRole('button', { name: '详情', exact: true }).click()
  const firstOperationId = state.calls.filter(call => call.action === 'icode.entry.open')[0]!.operationId
  assert.match(String(firstOperationId), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
  await dialog.getByText('诊断 ID', { exact: true }).waitFor()
  await dialog.getByText(String(firstOperationId), { exact: true }).waitFor()
  assert.equal(await dialog.getByText('req-skill-conflict', { exact: true }).count(), 0)
  await dialog.getByText('Same-name Skill has no official ownership marker; resolve it explicitly before updating', { exact: true }).waitFor()

  state.newCwd = '/updated-project-root'
  state.openResultOverride = undefined
  await changeDir.click()
  await dialog.getByRole('button', { name: '保存本机目录', exact: true }).click()
  await dialog.getByText('/updated-project-root', { exact: true }).waitFor()
  const freshButton = dialog.getByRole('button', { name: '新建会话', exact: true })
  await freshButton.waitFor()
  await freshButton.click()
  await dialog.waitFor({ state: 'hidden' })
  const openedCalls = state.calls.filter(call => call.action === 'icode.entry.open')
  assert.equal(openedCalls.length, 2)
  assert.notEqual(openedCalls[1]!.operationId, firstOperationId)

  state.openResultOverride = { status: 'attention', message: '启动结果待核对' }
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click()
  await dialog.getByText('暂未收到启动确认', { exact: true }).waitFor()
  await dialog.getByText('已锁定', { exact: true }).waitFor()
  assert.equal(await dialog.getByRole('button', { name: '更换目录', exact: true }).count(), 0)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  assert.deepEqual(state.errors, [])
})

caseTest('attention check state distinguishes status check from fresh restart and surfaces opened unlinked session details', {
  category: 'unit',
  reason: 'Verifies ScopedICodeView separates 核对状态 (icode.entry.check on old operationId) from 重新发起 (fresh operationId via icode.entry.open) and renders truthful title plus native sessionId when terminal opened but association failed.',
  timeout: 30000,
}, async t => {
  const f = await fixture(); t.after(() => f.close()); const { page, state } = f
  state.sessionRequests = []
  state.openResultOverride = {
    status: 'attention',
    recovery: 'retry',
    disposition: 'waiting_user',
    requestId: 'req-opened-unlinked',
    sessionId: 'native-opened-99',
    message: '会话已打开，但关联云端会话失败：session-management unavailable',
  }
  await page.goto(`${f.url}/#projects?task=first&node=node-a`)
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click()

  await dialog.getByText('会话已打开，但关联未完成', { exact: true }).waitFor()
  await assertLocatorCount(dialog.getByText('未能创建会话', { exact: true }), 0)
  await dialog.getByText('会话已打开，但关联云端会话失败：session-management unavailable', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: '详情', exact: true }).click()
  await dialog.getByText('原生会话 ID：native-opened-99', { exact: true }).waitFor()

  const firstOpen = state.calls.filter(call => call.action === 'icode.entry.open')[0]!
  await assertLocatorCount(dialog.getByRole('button', { name: '重试创建', exact: true }), 0)
  const checkButton = dialog.getByRole('button', { name: '核对状态', exact: true })
  const restartButton = dialog.getByRole('button', { name: '重新发起', exact: true })
  await checkButton.waitFor()
  await restartButton.waitFor()

  state.recoveringNew = true
  await checkButton.click()
  await dialog.getByText('请确认配置后重试。', { exact: true }).waitFor()
  const checkCall = state.calls.find(call => call.action === 'icode.entry.check')!
  assert.equal(checkCall.operationId, firstOpen.operationId)

  state.openResultOverride = undefined
  state.recoveringNew = false
  await dialog.getByRole('button', { name: '重新发起', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  const opens = state.calls.filter(call => call.action === 'icode.entry.open')
  assert.equal(opens.length, 2)
  assert.notEqual(opens[1]!.operationId, firstOpen.operationId)
  assert.equal(opens[1]!.mode, 'new')

  state.staleRecentPending = true
  state.recoveringNew = true
  await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click()
  await dialog.getByText('请确认配置后重试。', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: '核对状态', exact: true }).waitFor()
  await dialog.getByRole('button', { name: '重新发起', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  const latestOpen = state.calls.filter(call => call.action === 'icode.entry.open').at(-1)!
  assert.notEqual(latestOpen.operationId, 'existing-new-operation')
  assert.equal(latestOpen.mode, 'new')
  assert.deepEqual(state.errors, [])
})
