// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { keepEventStreamAlive } from '../../../shared/http/event-stream.js'
import { observeBrowserReads, launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startDaemon, type DaemonRuntime } from '../../../client/daemon/src/runtime.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { ensureWindowsControlPipeHelper } from '../../support/client/windows-control-pipe-helper.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = (probe.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return port
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try { if (await check()) return } catch (error) { lastError = error }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error('real client recovery condition timed out', { cause: lastError })
}

async function writeEditorBundle(directory: string, version: string): Promise<FeatureBundleManifest> {
  await mkdir(directory, { recursive: true })
  const manifest: FeatureBundleManifest = {
    id: 'editor', version, hostApi: '2', uiApi: '2',
    business: 'business.mjs', ui: 'ui.mjs', contract: 'contract.mjs',
    contributions: [
      { slot: 'page', id: 'editor', title: 'Editor' },
      { slot: 'startup', id: 'editor-gate', title: 'Editor gate' },
    ],
  }
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(directory, 'contract.mjs'), 'export const version = 1')
  await writeFile(join(directory, 'business.mjs'), `export const version=${JSON.stringify(version)}; export default ctx => ctx.provide('editor', { version, health: () => true, call: async () => ({ version }) });`)
  await writeFile(join(directory, 'ui.mjs'), `export const version=${JSON.stringify(version)}; export const uiApi='2';
    export default function(_ctx, config) { config.register({slot:'page',id:'editor',title:'Editor'}); config.register({slot:'startup',id:'editor-gate',title:'Editor gate'}); }
    export function mount(container, context) {
      if (context.contributionId==='editor-gate') { setTimeout(()=>context.continue(),0); return; }
      const input=document.createElement('textarea'); input.setAttribute('aria-label','Plugin draft');
      const label=document.createElement('p'); label.textContent='Editor '+version;
      input.oninput=()=>context.setDirty(true); container.append(input,label); return ()=>{input.remove();label.remove();};
    }`)
  return manifest
}

flowTest('real Daemon, Core and Gateway preserve unsaved drafts across Core restart and recover an exhausted Core from the browser', { category: 'business', timeout: 120_000 }, async flow => {
  await ensureWindowsControlPipeHelper()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-real-event-recovery-')))
  const credential = 'real-event-recovery-secret'
  const envKeys = ['ICODE_LOCAL_CREDENTIAL', 'ICODE_CLIENT_EVENT_HEARTBEAT_MS', 'ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS', 'ICODE_CORE_RESTART_BUDGET'] as const
  const priorEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  process.env.ICODE_CLIENT_EVENT_HEARTBEAT_MS = '40'
  process.env.ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS = '220'
  process.env.ICODE_CORE_RESTART_BUDGET = '1'

  const bundleV1 = join(root, 'editor-v1'), bundleV2 = join(root, 'editor-v2'), dataDir = join(root, 'data')
  const manifestV1 = await writeEditorBundle(bundleV1, '1.0.0')
  const manifestV2 = await writeEditorBundle(bundleV2, '2.0.0')
  const seedCore = await startCore({ port: 0, credential, dataDir, initialBundles: [{ manifest: manifestV1, artifactPath: bundleV1 }] })
  await seedCore.close()

  const corePort = await freePort()
  const records: TelemetryRecord[] = []
  let daemon: DaemonRuntime | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  const reconnected = () => records.find(record => record.kind === 'event' && record.name === 'gateway.event_stream.reconnected')
  const operation = flow.operation({
    name: 'gateway.event_stream', componentId: 'ui-proxy', terminal: 'ok',
    operationId: () => reconnected()?.operationId,
    read: () => reconnected() ? records.filter(record => record.traceId === reconnected()!.traceId) : records,
    checkpoints: { reconnected: { event: 'gateway.event_stream.reconnected', attributes: { 'url.path': '/api/bundles/events' } } },
  })
  await operation.checkpoint('reconnected', async (assert: Assertions) => {
    try {
      daemon = await startDaemon({ port: 0, corePort, credential, dataDir, restartDelayMs: 40 })
      await waitUntil(() => daemon!.state().status === 'running' && daemon!.state().coreStartup.stage === 'ready' && Boolean(daemon!.state().corePid))
      gateway = startUiServer(0, `http://127.0.0.1:${corePort}`, { daemonUrl: `http://127.0.0.1:${daemon.port}`, recordTelemetry: record => { records.push(record) } })
      await once(gateway, 'listening')
      browser = await launchTestBrowser()

      const page = await browser.newPage()
      page.setDefaultTimeout(10_000)
      await page.addInitScript(() => {
        const state = window as any, Socket = WebSocket; state.eventFrames = []; state.recoveryFlashes = []
        window.WebSocket = class extends Socket { constructor(url: string | URL) { super(url); this.addEventListener('message', event => state.eventFrames.push(JSON.parse(event.data))) } }
        new MutationObserver(() => { if (document.querySelector('#recovery-heading')) state.recoveryFlashes.push(Date.now()) }).observe(document, { subtree: true, childList: true })
      })
      const gatewayPort = (gateway.address() as { port: number }).port
      await page.goto(`http://127.0.0.1:${gatewayPort}/#bundle-editor`)
      const draft = page.getByRole('textbox', { name: 'Plugin draft' })
      await draft.fill('unsaved real-core draft')
      await page.waitForFunction(() => (window as any).eventFrames.some((frame: any) => frame.event.core === 'ready' && frame.event.daemon === 'ready'))

      await page.waitForTimeout(550)
      assert.equal(reconnected(), undefined, 'real upstream SSE heartbeats prevent idle disconnects')
      assert.equal(await page.evaluate(() => (window as any).recoveryFlashes.length), 0)

      const applied = await fetch(`http://127.0.0.1:${corePort}/api/bundles/apply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ manifest: manifestV2, artifactPath: bundleV2 }),
      })
      assert.equal(applied.status, 200, await applied.text())
      const firstPid = daemon.state().corePid!
      const restarted = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(restarted.status, 200, await restarted.text())
      await waitUntil(() => Boolean(daemon!.state().corePid) && daemon!.state().corePid !== firstPid && daemon!.state().status === 'running')
      await page.getByText('插件界面有更新，请先保存编辑内容', { exact: true }).waitFor()
      assert.equal(await draft.inputValue(), 'unsaved real-core draft')
      assert.equal(await page.getByText('Editor 1.0.0', { exact: true }).count(), 1)
      await waitUntil(() => Boolean(reconnected()))

      const inventoryPath = join(dataDir, 'native-inventory.json')
      const savedInventory = await readFile(inventoryPath, 'utf8')
      await writeFile(inventoryPath, '{corrupt-during-crash')
      const secondPid = daemon.state().corePid!
      process.kill(secondPid, 'SIGKILL')
      await waitUntil(() => daemon!.state().status === 'stopped' && daemon!.state().restart.exhausted === true)

      const restartButton = page.getByRole('button', { name: '重启 Core' })
      await restartButton.waitFor({ timeout: 12_000 })
      assert.equal(await restartButton.isEnabled(), true)
      assert.equal(await draft.inputValue(), 'unsaved real-core draft')

      await writeFile(inventoryPath, savedInventory)
      await restartButton.click()
      await waitUntil(() => Boolean(daemon!.state().corePid) && daemon!.state().corePid !== secondPid && daemon!.state().status === 'running')
      await page.getByText('Core 已重新启动。', { exact: true }).waitFor({ timeout: 12_000 })
      await page.getByText('Core 当前不可用：', { exact: false }).waitFor({ state: 'hidden', timeout: 12_000 })
      assert.equal(await draft.inputValue(), 'unsaved real-core draft')

      const freshPage = await browser.newPage()
      freshPage.setDefaultTimeout(10_000)
      await freshPage.goto(`http://127.0.0.1:${gatewayPort}/#bundle-editor`)
      await freshPage.getByText('Editor 2.0.0', { exact: true }).waitFor()
      await freshPage.close()
      await page.close()
    } finally {
      await browser?.close()
      if (gateway?.listening) {
        await new Promise<void>((resolve, reject) => { gateway!.close(error => error ? reject(error) : resolve()); gateway!.closeAllConnections() })
      }
      await daemon?.close()
      for (const key of envKeys) {
        const prev = priorEnv[key]
        if (prev === undefined) delete process.env[key]
        else process.env[key] = prev
      }
      await rm(root, { recursive: true, force: true })
    }
  })
})

flowTest('an editing page reconnects after Core has no listener and retains its draft across a missed plugin update', { category: 'business',  timeout: 50_000 }, async flow => {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'event-recovery-test'
  const streams = new Set<ServerResponse>()
  let version = '1.0.0'
  let subscriptions = 0
  let eventStatus = 200
  let eventType = 'text/event-stream'
  let daemonStatus = 200
  let daemonReads = 0
  let liveness = 'running'
  let startupFailed = false
  let requestStatus = 200
  let eventAttempts = 0
  const core = createServer((request, response) => {
    const path = new URL(request.url!, 'http://localhost').pathname
    if (path === '/api/bundles/events') {
      eventAttempts++
      if (eventStatus !== 200) return response.writeHead(eventStatus).end('event access rejected')
      subscriptions++
      response.writeHead(200, { 'content-type': eventType })
      response.write('retry: 100\nevent: ready\ndata: {}\n\n')
      keepEventStreamAlive(response, 30)
      streams.add(response)
      response.once('close', () => streams.delete(response))
      return
    }
    if (path === '/api/bundles/editor/ui.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' })
      return response.end(`export const version=${JSON.stringify(version)}; export const uiApi='2';
        export default function(ctx, config) { config.register({slot:'page',id:'editor',title:'Editor'}); config.register({slot:'startup',id:'editor-gate',title:'Editor gate'}); }
        export function mount(container, context) {
          if (context.contributionId==='editor-gate') { setTimeout(()=>context.continue(),0); return; }
          const input=document.createElement('textarea'); input.setAttribute('aria-label','Plugin draft');
          const label=document.createElement('p'); label.textContent='Editor '+version;
          input.oninput=()=>context.setDirty(true); container.append(input,label); return ()=>{input.remove();label.remove();};
        }`)
    }
    if (path === '/api/local-state' && requestStatus !== 200) return response.writeHead(requestStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'temporary request failure' }))
    const value = path === '/api/local-state' ? { connected: true, components: [], updates: { items: [], requiresConfirmation: false } }
      : path === '/api/bundles/contributions' ? { bundles: [{ id: 'editor', version, module: `/api/bundles/editor/ui.js?v=${version}` }] }
      : path === '/api/extensions' ? { extensions: [{ id: 'editor', version, extensionType: 'native', enabled: true }] } : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const corePort = (core.address() as { port: number }).port
  const daemon = createServer((request, response) => {
    if (request.url === '/api/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(': ready\n\n')
      keepEventStreamAlive(response, 30)
      return
    }
    daemonReads++
    response.writeHead(daemonStatus, { 'content-type': 'application/json' }).end(JSON.stringify(daemonStatus === 200 ? { platform: { currentVersion: '1.0.0' }, status: liveness === 'running' ? 'running' : 'stopped', coreStartup: { stage: startupFailed ? 'failed' : 'ready' }, liveness: { state: liveness, ...(liveness === 'unresponsive' ? { error: 'Core liveness probe failed: fixture unresponsive' } : {}) } } : { error: daemonStatus === 401 ? 'daemon authorization fixture' : 'daemon unavailable fixture' }))
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const records: TelemetryRecord[] = []
  const previousIdle = process.env.ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS
  process.env.ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS = '200'
  const gateway = startUiServer(0, `http://127.0.0.1:${corePort}`, { daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}`, recordTelemetry: record => { records.push(record) } })
  if (previousIdle === undefined) delete process.env.ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS
  else process.env.ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS = previousIdle
  await once(gateway, 'listening')
  const browser = await launchTestBrowser()
  const reconnected = () => records.find(record => record.kind === 'event' && record.name === 'gateway.event_stream.reconnected')
  const operation = flow.operation({ name: 'gateway.event_stream', componentId: 'ui-proxy', terminal: 'ok',
    operationId: () => reconnected()?.operationId,
    read: () => reconnected() ? records.filter(record => record.traceId === reconnected()!.traceId) : records,
    checkpoints: { reconnected: { event: 'gateway.event_stream.reconnected', attributes: { 'url.path': '/api/bundles/events' } } },
  })
  await operation.checkpoint('reconnected', async (checkpoint: Assertions) => {
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5_000)
    await page.addInitScript(() => {
      const state = window as any, Socket = WebSocket; state.eventSockets = []; state.eventFrames = []; state.recoveryFlashes = []
      window.WebSocket = class extends Socket { constructor(url: string | URL) { super(url); state.eventSockets.push(this); this.addEventListener('message', event => state.eventFrames.push(JSON.parse(event.data))) } }
      new MutationObserver(() => { if (document.querySelector('#recovery-heading')) state.recoveryFlashes.push(Date.now()) }).observe(document, { subtree: true, childList: true })
    })
    await page.goto(`http://127.0.0.1:${(gateway.address() as { port: number }).port}/#bundle-editor`)
    const draft = page.getByRole('textbox', { name: 'Plugin draft' })
    await draft.fill('unsaved work')
    await page.evaluate(() => { (window as any).pageIdentity = 'original-page' })
    await page.waitForFunction(() => (window as any).eventFrames.some((frame: any) => frame.event.core === 'ready' && frame.event.daemon === 'ready'))
    const layout = await page.locator('.application-bar').boundingBox()
    await page.waitForTimeout(650)
    checkpoint.equal(eventAttempts, 1)
    for (const stream of streams) stream.end()
    await page.waitForFunction(() => (window as any).eventFrames.filter((frame: any) => frame.event.type === 'resync' && frame.event.core === 'ready').length >= 2)
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).count(), 0)
    checkpoint.deepEqual(await page.locator('.application-bar').boundingBox(), layout)
    checkpoint.equal(await draft.inputValue(), 'unsaved work')
    requestStatus = 503
    {
      const observed = page.waitForResponse(response => response.url().endsWith('/api/local-state') && response.status() === 503)
      for (const stream of streams) stream.write('event: platform\ndata: {}\n\n')
      await observed
    }
    requestStatus = 200
    {
      const observed = page.waitForResponse(response => response.url().endsWith('/api/local-state') && response.status() === 200)
      for (const stream of streams) stream.write('event: platform\ndata: {}\n\n')
      await observed
    }
    checkpoint.equal(await page.evaluate(() => (window as any).recoveryFlashes.length), 0)
    if (process.env.ICODE_RECOVERY_EVIDENCE_DIR) await page.screenshot({ path: process.env.ICODE_RECOVERY_EVIDENCE_DIR + '/healthy-after-short-disruption.png', fullPage: true })
    startupFailed = true
    {
      const consumed = await observeBrowserReads(page, { path: '/api/daemon-state' })
      const observed = page.waitForResponse(async response => response.url().endsWith('/api/daemon-state') && (await response.json()).coreStartup?.stage === 'failed')
      for (const stream of streams) stream.write('event: platform\ndata: {}\n\n')
      await observed
      await consumed()
    }
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).count(), 0, 'current running supervision overrides historical startup failure')
    startupFailed = false
    liveness = 'stopped'
    {
      const consumed = await observeBrowserReads(page, { path: '/api/daemon-state' })
      const observed = page.waitForResponse(async response => response.url().endsWith('/api/daemon-state') && (await response.json()).liveness?.state === 'stopped')
      for (const stream of streams) stream.write('event: platform\ndata: {}\n\n')
      await observed
      await consumed()
    }
    liveness = 'running'
    {
      const consumed = await observeBrowserReads(page, { path: '/api/daemon-state' })
      const observed = page.waitForResponse(async response => response.url().endsWith('/api/daemon-state') && (await response.json()).liveness?.state === 'running')
      for (const stream of streams) stream.write('event: platform\ndata: {}\n\n')
      await observed
      await consumed()
    }
    checkpoint.equal(await page.evaluate(() => (window as any).recoveryFlashes.length), 0, 'one stopped observation cannot offer a restart before a fresh sustained check')
    const unresponsiveAt = Date.now()
    liveness = 'unresponsive'
    for (const stream of streams) stream.write('event: platform\ndata: {}\n\n')
    await page.getByText('Core 当前不可用：Core liveness probe failed: fixture unresponsive', { exact: true }).waitFor({ timeout: 3_500 })
    checkpoint.ok(Date.now() - unresponsiveAt < 3_500, 'supervisor-confirmed failure does not wait for the transient notice delay')
    checkpoint.equal(await draft.inputValue(), 'unsaved work')
    liveness = 'running'
    await page.getByRole('heading', { name: '客户端恢复', exact: true }).waitFor({ state: 'hidden' })
    liveness = 'stopped'
    for (const stream of streams) stream.end()
    await new Promise<void>((resolve, reject) => {
      core.close(error => error ? reject(error) : resolve())
      core.closeAllConnections()
    })
    await page.getByText('Core 当前不可用：Core 尚未运行或尚未就绪。', { exact: true }).waitFor({ timeout: 10_000 })
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).isEnabled(), true)
    if (process.env.ICODE_RECOVERY_EVIDENCE_DIR) await page.screenshot({ path: process.env.ICODE_RECOVERY_EVIDENCE_DIR + '/core-stopped-recovery.png', fullPage: true })
    checkpoint.equal(await draft.inputValue(), 'unsaved work')
    version = '2.0.0'
    liveness = 'running'
    core.listen(corePort, '127.0.0.1')
    await once(core, 'listening')
    await page.getByText('插件界面有更新，请先保存编辑内容', { exact: true }).waitFor()
    checkpoint.equal(await draft.inputValue(), 'unsaved work')
    checkpoint.equal(await page.evaluate(() => (window as any).pageIdentity), 'original-page')
    checkpoint.equal(await page.getByText('Editor 1.0.0', { exact: true }).count(), 1)
    checkpoint.equal(await page.getByText('Core 事件连接暂不可用', { exact: false }).count(), 0)
    const syncStatus = page.getByRole('banner', { name: '应用顶栏' }).getByRole('status', { name: '同步状态' })
    checkpoint.equal(await syncStatus.getByRole('button').count(), 0)
    const openSyncDetails = async (label: string, reason: string, timeout?: number) => {
      const pill = syncStatus.getByRole('button', { name: label, exact: true })
      await pill.waitFor({ timeout })
      await pill.click()
      await page.getByRole('dialog', { name: label }).getByText(reason, { exact: false }).waitFor()
    }
    const reconnect = () => page.getByRole('dialog').getByRole('button', { name: '重新连接', exact: true }).click()
    checkpoint.equal(streams.size, 1, 'recovery creates one subscription')
    checkpoint.equal(subscriptions, 3)
    eventStatus = 401
    for (const stream of streams) stream.end()
    await openSyncDetails('同步已暂停', 'Core 事件连接已终止，请检查访问权限和事件协议后重新连接。编辑内容已保留。')
    checkpoint.equal(await draft.inputValue(), 'unsaved work')
    checkpoint.equal(streams.size, 0, 'an authorization failure does not create a replacement subscription')
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).count(), 0)
    const rejectedAttempts = eventAttempts
    eventStatus = 200
    await reconnect()
    await page.waitForFunction(() => (window as any).eventFrames.at(-1)?.event?.core === 'ready')
    checkpoint.equal(eventAttempts, rejectedAttempts + 1)
    eventType = 'application/json'
    for (const stream of streams) stream.end()
    await openSyncDetails('同步已暂停', 'Core 事件连接已终止')
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).count(), 0)
    eventType = 'text/event-stream'
    await reconnect()
    await page.waitForFunction(() => (window as any).eventFrames.at(-1)?.event?.core === 'ready')
    await page.evaluate(() => (window as any).eventSockets.at(-1).dispatchEvent(new MessageEvent('message', { data: '{"protocol":99}' })))
    await openSyncDetails('同步已暂停', '客户端事件格式无效')
    const invalidSocketCount = await page.evaluate(() => (window as any).eventSockets.length)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      document.dispatchEvent(new Event('resume'))
    })
    await page.waitForTimeout(1_200)
    checkpoint.equal(await page.evaluate(() => (window as any).eventSockets.length), invalidSocketCount, 'protocol rejection cannot enter an automatic retry loop or resume on reactivation events')
    checkpoint.equal(await draft.inputValue(), 'unsaved work')
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).count(), 0)
    await reconnect()
    await page.waitForFunction(() => (window as any).eventFrames.at(-1)?.event?.core === 'ready')
    for (const stream of streams) stream.write('event: unavailable\ndata: {}\n\n')
    await openSyncDetails('同步中断', 'Core 事件连接暂不可用', 7_000)
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).count(), 0)
    for (const stream of streams) stream.write('event: ready\ndata: {}\n\n')
    await syncStatus.getByRole('button', { name: '同步中断', exact: true }).waitFor({ state: 'hidden' })
    const healthyReads = daemonReads
    await new Promise(resolve => setTimeout(resolve, 2_500))
    checkpoint.equal(daemonReads, healthyReads, 'steady-state healthy recovery polling stays relaxed (30s) instead of polling every 2s')
    daemonStatus = 503
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.getByRole('alert').filter({ hasText: '救援服务不可用：daemon unavailable fixture' }).waitFor({ timeout: 12_000 })
    checkpoint.equal(await page.getByRole('button', { name: '重启 Core' }).isDisabled(), true)
    checkpoint.equal(await draft.inputValue(), 'unsaved work')
    daemonStatus = 200
    await page.getByRole('heading', { name: '客户端恢复', exact: true }).waitFor({ state: 'hidden' })
    daemonStatus = 401
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.getByRole('alert').filter({ hasText: '救援服务不可用：daemon authorization fixture' }).waitFor()
    const deniedReads = daemonReads
    await page.waitForTimeout(2_200)
    checkpoint.equal(daemonReads, deniedReads, 'a permanent supervision authorization failure stops automatic reads')
    daemonStatus = 200
    await page.getByRole('button', { name: '重新检查' }).click()
    await page.getByRole('heading', { name: '客户端恢复', exact: true }).waitFor({ state: 'hidden' })
    await page.close()
    eventStatus = 200
    const reopened = await browser.newPage()
    reopened.setDefaultTimeout(5_000)
    await reopened.goto(`http://127.0.0.1:${(gateway.address() as { port: number }).port}/#bundle-editor`)
    await reopened.getByText('Editor 2.0.0', { exact: true }).waitFor()
    checkpoint.equal(streams.size, 1)
    const closed = Promise.all([...streams].map(stream => once(stream, 'close')))
    await reopened.close()
    await closed
    checkpoint.equal(streams.size, 0, 'closing the page releases its upstream subscription')
  } finally {
    await browser.close()
    for (const stream of streams) stream.end()
    await Promise.all([gateway, core, daemon].map(server => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve()
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    })))
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
  })
})
