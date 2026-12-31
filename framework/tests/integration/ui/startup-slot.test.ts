// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { launchTestBrowser, assertLocatorCount, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { validateUiContribution } from '../../../client/ui/src/contracts/ui-contributions.js'
import { isCurrentUiContribution, syncUiBundles } from '../../../client/ui/src/extension-runtime.js'
import { CLIENT_TIMEOUT_MESSAGE, formatClientServiceError } from '../../../client/ui/src/client-service-error.js'
import type { SlotContribution } from '../../../client/ui/src/contracts/slot-contribution.js'

interface StartupPlugin { id: string; version: string; slots: SlotContribution[]; broken?: boolean; preemptive?: boolean; tracedFailure?: boolean }

async function startupFixture(initial: StartupPlugin[], options?: { coreOffline?: boolean; localState?: Record<string, unknown>; localStateDelay?: number }) {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'startup-slot-fixture'
  const control = { plugins: initial, eventStatus: 200, localState: (options?.localState ?? { connected: true, components: [], updates: { items: [], requiresConfirmation: false } }) as Record<string, unknown> }
  const accountCalls: string[] = []
  const streams = new Set<ServerResponse>()
  let localStateReads = 0
  const core = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    if (url.pathname === '/api/bundles/events') {
      if (control.eventStatus !== 200) { response.writeHead(control.eventStatus).end('event access rejected'); return }
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('event: ready\ndata: {}\n\n')
      streams.add(response); response.once('close', () => streams.delete(response)); return
    }
    if (url.pathname.endsWith('/ui.js')) {
      const plugin = control.plugins.find(plugin => url.pathname === `/api/bundles/${plugin.id}/ui.js`)!
      response.writeHead(200, { 'content-type': 'text/javascript' })
      return response.end(`export const version=${JSON.stringify(plugin.version)}; export const uiApi='2';
        ${plugin.broken ? 'window.startupBroken=true;' : ''}
        ${plugin.tracedFailure ? 'window.startupTracedFailure=true;' : ''}
        export default async function(ctx,config){for(const item of ${JSON.stringify(plugin.slots)})config.register(item)}
        export function mount(container, context){
          if(context.contributionId!=='gate'){
            window.pageMounts=(window.pageMounts||0)+1;
            const pageMarker=document.createElement('p');pageMarker.textContent='page:'+context.contributionId;
            container.append(pageMarker);
            return ()=>{window.pageCleanups=(window.pageCleanups||0)+1;container.replaceChildren()};
          }
          window.startupMounts=(window.startupMounts||0)+1;
          (window.startupContinueHooks=window.startupContinueHooks||[]).push(context.continue);
          ${plugin.preemptive ? 'context.continue();' : ''}
          if (window.startupBroken) throw new Error('injected startup mount failure');
          if (window.startupTracedFailure) void context.observation.observeBrowserOperation('fixture.startup.request', {}, async () => { throw new Error('traced startup failure') }).catch(error => context.reportError(error));
          const marker=document.createElement('p');marker.textContent='startup:'+context.contributionId;
          const release=document.createElement('button');release.textContent='前置完成';
          release.onclick=()=>{(window.startupContinues=(window.startupContinues||0)+1);context.continue()};
          container.append(marker,release);
          return ()=>{window.startupCleanups=(window.startupCleanups||0)+1;container.replaceChildren()};
        }`)
    }
    if (url.pathname === '/api/bundles/account-access/call') {
      let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => {
        accountCalls.push((JSON.parse(body) as { action: string }).action)
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { account: null } }))
      }); return
    }
    if (url.pathname === '/api/local-state') {
      localStateReads++
      const send = () => { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(control.localState)) }
      if (options?.localStateDelay) { const timer = setTimeout(send, options.localStateDelay); timer.unref() } else send()
      return
    }
    const value = url.pathname === '/api/bundles/contributions' ? { bundles: control.plugins.map(plugin => ({ id: plugin.id, version: plugin.version, module: `/api/bundles/${plugin.id}/ui.js?v=${plugin.version}` })) }
      : url.pathname === '/api/extensions' ? { extensions: [] } : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  })
  await new Promise<void>((resolve, reject) => { core.once('error', reject); core.listen(0, '127.0.0.1', () => resolve()) })
  const corePort = (core.address() as { port: number }).port
  if (options?.coreOffline) await new Promise<void>(resolve => { core.closeAllConnections(); core.close(() => resolve()) })
  const startCore = () => new Promise<void>((resolve, reject) => { core.once('error', reject); core.listen(corePort, '127.0.0.1', () => resolve()) })
  const stopCore = () => new Promise<void>(resolve => { for (const stream of streams) stream.end(); core.closeAllConnections(); core.close(() => resolve()) })
  const daemon = createServer((request, response) => {
    if (request.url === '/api/events') { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': ready\n\n'); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ platform: { currentVersion: '1.0.0' }, status: core.listening ? 'running' : 'stopped', liveness: { state: core.listening ? 'running' : 'stopped' } }))
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const gateway = startUiServer(0, `http://127.0.0.1:${corePort}`, { daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}` })
  await once(gateway, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage(); page.setDefaultTimeout(15_000)
  const origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`
  return { page, control, accountCalls, startCore, stopCore,
    get localStateReads() { return localStateReads },
    notify(kind = 'platform') { for (const stream of streams) stream.write(`event: ${kind}\ndata: {}\n\n`) },
    closeEventStreams() { for (const stream of streams) stream.end() },
    open: (path = '') => page.goto(origin + path),
    async close() { if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential; await browser.close(); for (const stream of streams) stream.end(); await Promise.all([core, daemon, gateway].map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))) } }
}

caseTest('a startup contribution owns the pre-workbench screen and releases the shell through continue', { category: 'unit', reason: 'A real Chromium mount of a fake startup bundle against a fixture Core proves the shell mounts the contribution full-screen, issues no account calls of its own, and assembles the workbench only via continue().', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    assert.deepEqual(f.accountCalls, [])
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.getByText('startup:gate', { exact: true }).count(), 0)
    assert.equal(await f.page.evaluate(() => (window as unknown as { startupCleanups: number }).startupCleanups), 1)
    assert.deepEqual(f.accountCalls, [])
    const personal = f.page.getByRole('link', { name: '个人信息与设置', exact: true })
    assert.equal(await personal.count(), 1)
    assert.equal(await personal.getAttribute('href'), '#account')
    await assertLocatorText(personal, '个人信息')
    const identityCard = f.page.locator('.sidebar-identity-card')
    assert.equal(await identityCard.locator('.avatar[style]').count(), 0)
    assert.equal(await identityCard.locator('.avatar .anticon-user').count(), 1)
  } finally { await f.close() }
})

caseTest('a slow local-state request does not block bundle and extension synchronization', { category: 'unit', reason: 'Real Chromium timing proves the shell updates plugin contributions independently from a slow local-state summary instead of waiting for its timeout.', timeout: 20_000 }, async () => {
  const f = await startupFixture([
    { id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] },
  ], { localStateDelay: 10_000 })
  try {
    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor({ timeout: 2_000 })
  } finally { await f.close() }
})

caseTest('bundle events refresh contributions without rereading local state', { category: 'unit', reason: 'Real Chromium event delivery proves bundle/extension changes update the shell without repeating the slow local-state summary request.', timeout: 20_000 }, async () => {
  const f = await startupFixture([
    { id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] },
  ])
  try {
    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor({ timeout: 5_000 })
    for (let index = 0; index < 100 && f.localStateReads === 0; index++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(f.localStateReads > 0, 'the shell reads local-state once at startup')
    await new Promise(resolve => setTimeout(resolve, 100))
    const before = f.localStateReads
    f.notify('bundles')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(f.localStateReads, before, 'bundle events must not reread local-state')
    f.notify('extensions')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(f.localStateReads, before, 'extension events must not reread local-state')
    f.notify('bundles')
    f.notify('platform')
    for (let index = 0; index < 50 && f.localStateReads === before; index++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(f.localStateReads, before + 1, 'mixed events coalesce into one state refresh')
  } finally { await f.close() }
})

caseTest('conflicting startup contributions fail explicitly without releasing the workbench', { category: 'unit', reason: 'A real Chromium mount of two fake startup bundles proves the shell reports the conflict explicitly and never silently picks one or falls through.', timeout: 30_000 }, async () => {
  const f = await startupFixture([
    { id: 'alpha', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门甲' }] },
    { id: 'beta', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门乙' }] },
  ])
  try {
    await f.open()
    await f.page.getByRole('alert').waitFor()
    await f.page.getByText(/前置界面贡献冲突/).waitFor()
    await f.page.getByText(/alpha:gate、beta:gate/).waitFor()
    assert.equal(await f.page.evaluate(() => (window as unknown as { startupMounts?: number }).startupMounts ?? 0), 0)
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.deepEqual(f.accountCalls, [])
  } finally { await f.close() }
})

caseTest('a failing startup mount reports an explicit error and recovers through retry without falling through', { category: 'unit', reason: 'A real Chromium mount of a fault-injecting startup bundle proves mount failures surface an explicit retryable error instead of silently releasing the workbench.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', broken: true, slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.open()
    await f.page.getByRole('alert').waitFor()
    await f.page.getByText('前置界面加载失败', { exact: true }).waitFor()
    await f.page.getByText(/^injected startup mount failure（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.deepEqual(f.accountCalls, [])
    await f.page.evaluate(() => { (window as unknown as { startupBroken: boolean }).startupBroken = false })
    await f.page.getByRole('button', { name: /重\s*试/ }).click()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
  } finally { await f.close() }
})

caseTest('a failure escaping an observed startup request shows its diagnostic ID beside the message without blocking the gate', { category: 'unit', reason: 'A real Chromium mount of a startup bundle whose observed request fails proves the host reports the trace an administrator can query.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', tracedFailure: true, slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.open()
    await f.page.getByText(/^traced startup failure（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('a stale startup instance cannot release the workbench after a retry replaces it', { category: 'unit', reason: 'A retried mount replaces the failed instance; the stale instance captured continue must be ignored by the host while the live instance still releases normally.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', broken: true, slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.open()
    await f.page.getByText('前置界面加载失败', { exact: true }).waitFor()
    await f.page.evaluate(() => { (window as unknown as { startupBroken: boolean }).startupBroken = false })
    await f.page.getByRole('button', { name: /重\s*试/ }).click()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.evaluate(() => (window as unknown as { startupContinueHooks: Array<() => void> }).startupContinueHooks[0]())
    assert.equal(await f.page.evaluate(() => (window as any).startupMounts), 2)
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.equal(await f.page.getByText('startup:gate', { exact: true }).count(), 1)
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
  } finally { await f.close() }
})

caseTest('a startup mount that continues before failing synchronously never releases the workbench', { category: 'unit', reason: 'A mount that calls continue and then throws synchronously must surface the failure without releasing the workbench; a healthy retry still releases normally.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', broken: true, preemptive: true, slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.open()
    await f.page.getByText('前置界面加载失败', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as any).startupMounts), 1)
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    await f.page.evaluate(() => { (window as unknown as { startupBroken: boolean }).startupBroken = false })
    await f.page.getByRole('button', { name: /重\s*试/ }).click()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
  } finally { await f.close() }
})

caseTest('a cold open with Core fully offline surfaces the daemon recovery actions instead of the account gate', { category: 'unit', reason: 'Core has no listening port while Gateway and Daemon are healthy: the first refresh fails before bundle sync, and the recovery panels must render from real Daemon state without any login gate blocking them.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }], { coreOffline: true })
  try {
    await f.open()
    await f.page.getByRole('heading', { name: '客户端恢复' }).waitFor()
    await f.page.getByRole('button', { name: '重启 Core' }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: /准备最新基础组件|确认升级基础组件/ }).count(), 0)
    assert.equal(await f.page.getByText('正在检查登录状态…', { exact: true }).count(), 0)
    assert.equal(await f.page.evaluate(() => (window as unknown as { startupMounts?: number }).startupMounts ?? 0), 0)
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    assert.deepEqual(f.accountCalls, [])
    await f.startCore()
    await f.page.getByRole('button', { name: '重新检查' }).click()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
  } finally { await f.close() }
})

caseTest('the explicit base recovery entry remains accessible while a business startup plugin is broken', { category: 'unit', reason: 'Real Chromium uses the Gateway recovery entry with a throwing login contribution; only Daemon state is needed to present the supported restart action; removed base-upgrade actions must not be offered.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', broken: true, slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.open('?recovery=1')
    await f.page.getByRole('heading', { name: '客户端恢复' }).waitFor()
    await f.page.getByRole('button', { name: '重启 Core' }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: /准备最新基础组件|确认升级基础组件/ }).count(), 0)
    assert.equal(await f.page.evaluate(() => (window as unknown as { startupMounts?: number }).startupMounts ?? 0), 0)
    assert.deepEqual(f.accountCalls, [])
  } finally { await f.close() }
})

caseTest('an active update execution assembles the recovery surface without mounting the startup gate', { category: 'unit', reason: 'A real Chromium open with an in-flight update execution proves the recovery signal skips the startup gate and presents the workbench recovery surface directly.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }], {
    localState: { connected: true, components: [], updates: { planId: 'plan-1', items: [], requiresConfirmation: false, execution: { planId: 'plan-1', status: 'applying', items: [{ componentId: 'client-core', version: '2.0.0', phase: 'applying' }] } } },
  })
  try {
    await f.open()
    await f.page.locator('.application-bar').waitFor()
    assert.equal(await f.page.evaluate(() => (window as unknown as { startupMounts?: number }).startupMounts ?? 0), 0)
    await f.page.evaluate(() => { location.hash = 'diagnostics' })
    await f.page.getByText('最近确认的更新：正在执行', { exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('a settled historical update receipt does not bypass the startup gate', { category: 'unit', reason: 'Core persists the terminal execution receipt (lastExecution survives restarts); a completed/failed receipt is history, not a recovery need — the startup gate must mount normally and release only via continue().', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }], {
    localState: { connected: true, components: [], updates: { planId: 'plan-1', items: [], requiresConfirmation: false, execution: { planId: 'plan-1', status: 'completed', items: [{ componentId: 'client-core', version: '2.0.0', phase: 'completed' }] } } },
  })
  try {
    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 0)
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
  } finally { await f.close() }
})

caseTest('a startup conflict arriving after release reports explicitly while keeping the mounted workbench', { category: 'unit', reason: 'A second startup contribution appearing after the gate released must not reopen the pre-workbench phase or tear down mounted pages with unsaved edits; the conflict is reported as a banner over the intact workbench.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [
    { id: 'gate', slot: 'startup', title: '登录门' },
    { id: 'tools', slot: 'page', title: '工具页' },
  ] }])
  try {
    await f.open('#extension/account-access/tools')
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.getByText('page:tools', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as unknown as { pageMounts: number }).pageMounts), 1)
    f.control.plugins.push({ id: 'beta', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门乙' }] })
    f.notify()
    await f.page.getByText(/检测到多个工作台前置界面贡献/).waitFor()
    await f.page.getByText('page:tools', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as unknown as { pageMounts: number }).pageMounts), 1)
    assert.equal(await f.page.evaluate(() => (window as unknown as { pageCleanups?: number }).pageCleanups ?? 0), 0)
    assert.equal(await f.page.locator('.startup-gate-error').count(), 0)
    await f.page.getByRole('button', { name: '关闭提示', exact: true }).click()
    await f.page.locator('.startup-conflict-banner').waitFor({ state: 'hidden' })
    assert.equal(await f.page.getByText('page:tools', { exact: true }).count(), 1)
  } finally { await f.close() }
})

caseTest('a mounted workbench page survives the recovery signal settling without remounting', { category: 'unit', reason: 'A real Chromium session proves that once the recovery signal bypasses the startup gate, the gate stays dismissed after the signal settles: the workbench contribution is neither unmounted nor remounted, so editor draft leases survive.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [
    { id: 'gate', slot: 'startup', title: '登录门' },
    { id: 'tools', slot: 'page', title: '工具页' },
  ] }], {
    localState: { connected: true, components: [], updates: { planId: 'plan-1', items: [], requiresConfirmation: true } },
  })
  try {
    await f.open('#extension/account-access/tools')
    await f.page.getByText('page:tools', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as unknown as { pageMounts: number }).pageMounts), 1)
    assert.equal(await f.page.evaluate(() => (window as unknown as { startupMounts?: number }).startupMounts ?? 0), 0)
    f.control.localState = { connected: true, components: [], updates: { items: [], requiresConfirmation: false } }
    const readsBefore = f.localStateReads
    f.notify()
    const deadline = Date.now() + 10_000
    while (f.localStateReads === readsBefore && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(f.localStateReads > readsBefore, 'the shell observed the settled updates state')
    await f.page.getByText('page:tools', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as unknown as { startupMounts?: number }).startupMounts ?? 0), 0)
    assert.equal(await f.page.evaluate(() => (window as unknown as { pageMounts: number }).pageMounts), 1)
    assert.equal(await f.page.evaluate(() => (window as unknown as { pageCleanups?: number }).pageCleanups ?? 0), 0)
  } finally { await f.close() }
})

caseTest('a corrupted local profile never blocks the workbench or personal settings access', { category: 'unit', reason: 'The sidebar reads user-writable profile display data; corrupt data must not block the workbench or personal settings, render an account avatar, or cause account calls.', timeout: 30_000 }, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.page.addInitScript(() => localStorage.setItem('teams.account.profile', '{corrupted'))
    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
    const personal = f.page.getByRole('link', { name: '个人信息与设置', exact: true })
    assert.equal(await personal.count(), 1)
    await assertLocatorText(personal, '个人信息')
    const identityCard = f.page.locator('.sidebar-identity-card')
    assert.equal(await identityCard.locator('.avatar[style]').count(), 0)
    assert.equal(await identityCard.locator('.avatar .anticon-user').count(), 1)
    await personal.click()
    await f.page.getByRole('navigation', { name: '个人信息导航' }).waitFor()
    assert.equal(await personal.getAttribute('aria-current'), 'page')
    assert.deepEqual(f.accountCalls, [])
    assert.equal(await f.page.evaluate(() => localStorage.getItem('teams.account.profile')), '{corrupted')
  } finally { await f.close() }
})

caseTest('a replaced startup contribution loses runtime release eligibility the moment the registry switches', { category: 'unit', reason: 'The release gate checks runtime ownership at the registry: once syncUiBundles points the bundle at the replacement, the old contribution is ineligible even while its fiber disposal is still in flight — closing the replacement-window late-continue hole.', timeout: 10_000 }, async () => {
  const observation = { observeBrowserOperation: (async (_name: string, _attributes: unknown, run: (operation: { event(): void }) => unknown) => run({ event() {} })) as never }
  const moduleFor = (version: string) => `data:text/javascript,export const version=${JSON.stringify(version)};export const uiApi='2';export function mount(){};export default async function(ctx,config){config.register({id:'gate',slot:'startup',title:'门'})}`
  try {
    const first = await syncUiBundles([{ id: 'account-access', version: '1', module: moduleFor('1') }], () => false, observation)
    const gateV1 = first.find(slot => slot.slot === 'startup')!
    assert.equal(isCurrentUiContribution(gateV1), true)
    const second = await syncUiBundles([{ id: 'account-access', version: '2', module: moduleFor('2') }], () => false, observation)
    const gateV2 = second.find(slot => slot.slot === 'startup')!
    assert.equal(isCurrentUiContribution(gateV1), false, '注册表切换后旧实例立即失去放行资格，不等待 fiber dispose 或界面卸载')
    assert.equal(isCurrentUiContribution(gateV2), true)
  } finally {
    await syncUiBundles([], () => false, observation)
  }
})

caseTest('startup contributions declare no page or card placement fields', { category: 'unit', reason: 'Pure declaration validation of the startup slot contract; no runtime business flow is exercised.', timeout: 10_000 }, () => {
  validateUiContribution({ id: 'gate', slot: 'startup', title: '登录门' })
  const extras: Array<Partial<SlotContribution>> = [{ hostPage: 'account' }, { order: 1 }, { icon: 'home' }, { when: { previewOnly: true } }, { target: 'home.activity' }]
  for (const extra of extras)
    assert.throws(() => validateUiContribution({ id: 'gate', slot: 'startup', title: '登录门', ...extra }), /Unsupported UI contribution field/)
})

caseTest('the startup gate suppresses client event banners while preserving real Core recovery and explicit recovery diagnostics', {
  category: 'unit',
  reason: 'Real Chromium startup gate verifies terminal client-event failures (1008 and upstream 401/closed) never show disruptive event banners on the pre-login page, while ?recovery=1 retains full event diagnostics/manual reconnect and real Core outages still surface Daemon recovery actions.',
  timeout: 45_000,
}, async () => {
  const f = await startupFixture([{ id: 'account-access', version: '1', slots: [{ id: 'gate', slot: 'startup', title: '登录门' }] }])
  try {
    await f.page.addInitScript(() => {
      const state = window as unknown as { eventSockets: WebSocket[]; eventFrames: unknown[] }
      state.eventSockets = []
      const observed: string[] = (window as any).startupAlerts = []
      new MutationObserver(() => {
        for (const alert of document.querySelectorAll('[role="alert"]')) {
          const text = alert.textContent ?? ''
          if (/事件连接|事件订阅/.test(text)) observed.push(text)
        }
      }).observe(document, { childList: true, characterData: true, subtree: true })
      state.eventFrames = []
      const Socket = WebSocket
      window.WebSocket = class extends Socket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols)
          state.eventSockets.push(this)
          this.addEventListener('message', event => state.eventFrames.push(JSON.parse(String(event.data))))
        }
      }
    })
    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.waitForFunction(() => (window as unknown as { eventFrames: Array<{ event: { core: string; daemon: string } }> }).eventFrames.some(frame => frame.event.core === 'ready' && frame.event.daemon === 'ready'))

    assert.equal(await f.page.evaluate(() => new Promise<number>(resolve => {
      const socket = (window as unknown as { eventSockets: WebSocket[] }).eventSockets.at(-1)!
      socket.addEventListener('close', event => resolve(event.code), { once: true })
      socket.send(JSON.stringify({ action: 'forbidden-client-write' }))
    })), 1008)
    assert.equal(await f.page.getByRole('alert').filter({ hasText: /事件连接|事件订阅/ }).count(), 0, 'startup gate must not show a 1008 event-connection alert banner')
    assert.equal(await f.page.getByRole('button', { name: '重新连接', exact: true }).count(), 0)
    assert.equal(await f.page.getByRole('link', { name: '基础升级与恢复', exact: true }).getAttribute('href'), '?recovery=1')
    assert.deepEqual(await f.page.evaluate(() => (window as any).startupAlerts), [])
    f.control.eventStatus = 401
    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.page.waitForFunction(() => (window as unknown as { eventFrames: Array<{ event: { core: string } }> }).eventFrames.some(frame => frame.event.core === 'closed'))
    assert.equal(await f.page.getByRole('alert').filter({ hasText: /Core 事件连接已终止|客户端事件连接/ }).count(), 0, 'startup gate must not show upstream closed event-connection banners')
    assert.deepEqual(await f.page.evaluate(() => (window as any).startupAlerts), [])
    await f.open('?recovery=1')
    await f.page.getByRole('heading', { name: '客户端恢复', exact: true }).waitFor()
    await f.page.getByRole('alert').filter({ hasText: 'Core 事件连接已终止' }).waitFor()
    const reconnect = f.page.getByRole('button', { name: '重新连接', exact: true })
    await reconnect.waitFor()
    f.control.eventStatus = 200
    await reconnect.click()
    await f.page.getByRole('alert').filter({ hasText: 'Core 事件连接已终止' }).waitFor({ state: 'hidden' })

    await f.open()
    await f.page.getByText('startup:gate', { exact: true }).waitFor()
    await f.stopCore()
    await f.page.getByText('Core 当前不可用：Core 尚未运行或尚未就绪。', { exact: true }).waitFor({ timeout: 10_000 })
    assert.equal(await f.page.getByRole('button', { name: '重启 Core' }).isEnabled(), true)
    await f.startCore()
    await f.page.getByRole('heading', { name: '客户端恢复', exact: true }).waitFor({ state: 'hidden', timeout: 10_000 })
    await f.page.getByRole('button', { name: '前置完成' }).click()
    await f.page.locator('.application-bar').waitFor()
  } finally { await f.close() }
})

caseTest('client service timeout errors localize into friendly Chinese guidance and recover automatically once Core responds', {
  category: 'unit',
  reason: 'Verifies timeout error formatting and a real Chromium recovery notice that never exposes raw signal timed out and clears automatically without manual reload.',
  timeout: 30_000,
}, async () => {
  assert.equal(formatClientServiceError(new DOMException('signal timed out', 'TimeoutError')), CLIENT_TIMEOUT_MESSAGE)
  assert.equal(formatClientServiceError(new Error('wrapper', { cause: new DOMException('The operation timed out.', 'TimeoutError') })), CLIENT_TIMEOUT_MESSAGE)
  assert.equal(formatClientServiceError(new Error('Core request failed (503)')), 'Core request failed (503)')

  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'startup-timeout-ux-fixture'
  let stallLocalState = true
  const pendingLocalStateResponses = new Set<ServerResponse>()
  const streams = new Set<ServerResponse>()
  const core = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    if (url.pathname === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: ready\ndata: {}\n\n')
      streams.add(response)
      response.once('close', () => streams.delete(response))
      return
    }
    if (url.pathname === '/api/bundles/account-access/ui.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' })
      response.end(`export const version='1'; export const uiApi='5';
        export default function(_ctx, config) { config.register({ id: 'gate', slot: 'startup', title: '登录门' }); }
        export function mount(container, context) { setTimeout(() => context.continue(), 0); return () => container.replaceChildren(); }`)
      return
    }
    if (url.pathname === '/api/local-state') {
      if (stallLocalState) {
        pendingLocalStateResponses.add(response)
        response.once('close', () => pendingLocalStateResponses.delete(response))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ connected: true, components: [], updates: { items: [], requiresConfirmation: false } }))
      return
    }
    const value = url.pathname === '/api/bundles/contributions'
      ? { bundles: [{ id: 'account-access', version: '1', uiApi: '5', contributions: [{ id: 'gate', slot: 'startup', title: '登录门' }], module: '/api/bundles/account-access/ui.js?v=1' }] }
      : url.pathname === '/api/extensions' ? { extensions: [] } : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const daemon = createServer((request, response) => {
    if (request.url === '/api/events') { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': ready\n\n'); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ platform: { currentVersion: '1.0.0' }, status: 'running', liveness: { state: 'running' } }))
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const gateway = startUiServer(0, `http://127.0.0.1:${(core.address() as { port: number }).port}`, {
    daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}`,
  })
  await once(gateway, 'listening')
  const browser = await launchTestBrowser()
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await page.addInitScript(() => {
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal)
      AbortSignal.timeout = (ms: number) => originalTimeout(ms === 8_000 ? 250 : ms)
    })
    await page.goto(`http://127.0.0.1:${(gateway.address() as { port: number }).port}/`)
    await page.locator('.application-bar').waitFor()
    const notice = page.getByRole('alert').filter({ hasText: CLIENT_TIMEOUT_MESSAGE })
    await notice.waitFor({ timeout: 10_000 })
    await assertLocatorCount(page.getByText(/signal timed out/i), 0)
    stallLocalState = false
    for (const stalled of pendingLocalStateResponses) stalled.destroy()
    await notice.waitFor({ state: 'hidden', timeout: 10_000 })
    await context.close()
  } finally {
    for (const stalled of pendingLocalStateResponses) stalled.destroy()
    for (const stream of streams) stream.end()
    await browser.close()
    await Promise.all([gateway, core, daemon].map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })))
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})
