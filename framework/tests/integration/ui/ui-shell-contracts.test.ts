// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { uiPalettes } from '../../../client/ui/src/contracts/theme-palettes.js'
import type { PlatformUpdateState } from '../../../shared/installation-contracts/platform-update-state.js'
import type { SlotContribution } from '../../../client/ui/src/contracts/slot-contribution.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { waitFor } from '../../../../engineering/testing/async.js'
import type { ManagedExtension } from '../../../client/ui/src/extensions/manager.js'
import type { Page } from 'playwright'
import { observeBrowserReads, assertLocatorCount, assertLocatorAttribute, launchTestBrowser, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import NodeWebSocket, { WebSocketServer } from 'ws'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { LanShare, lanAddresses } from '../../../client/gateway/src/lan-share.js'
import { hostPages, cardRegions, supportedSlots, workspaceModes, entryModes } from '../../../client/ui/src/contracts/ui-contributions.js'
import { builtinPages } from '../../../client/ui/src/page-registry.js'
import { subscribeSharedClientEvents } from '../../../client/ui/src/shared-client-events.js'
import { resolveRemoteUiBundles } from '../../../client/ui/src/use-client-framework.js'
import { publicationUiReadFixture, resourceUiReadFixture } from '../../../../business/tests/integration/agent-resources/application-ui-fixtures.js'


interface Plugin { uiExtensions?: import('../../../client/ui/src/contracts/ui-state.js').UiExtensionsDeclaration; globalTool?: boolean; chrome?: boolean; uiApi?: string; declaredSlots?: SlotContribution[]; notifications?: boolean; id: string; version: string; slots: SlotContribution[]; broken?: boolean; delay?: boolean; initDelay?: boolean; cleanupFailure?: boolean; source?: string; inlineModule?: string; dialog?: boolean; autoContinue?: boolean; longDocument?: boolean; semanticLayout?: boolean }
const item = (id: string, extra: Partial<SlotContribution> = {}): SlotContribution => ({ id, title: id, slot: 'page', ...extra })
const pluginSourceBundleCache = new Map<string, Promise<string>>()
function buildPluginSource(source: string, version: string) {
  const key = `${source}\0${version}`
  let pending = pluginSourceBundleCache.get(key)
  if (!pending) {
    pending = build({ entryPoints: [source], bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: JSON.stringify(version) } }).then(res => res.outputFiles[0].text)
    pluginSourceBundleCache.set(key, pending)
  }
  return pending
}

async function fixture(initial: Plugin[], developmentAssets?: ReadonlyMap<string, { body: string; type: string }>) {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'ui-contract-fixture'
  if (!initial.some(plugin => plugin.slots.some(slot => slot.slot === 'startup')))
    initial = [...initial, { id: 'account-access', version: 'stub', autoContinue: true, slots: [{ id: 'gate', slot: 'startup', title: '登录门桩' }] }]
  const realTeamOwner = initial.some(plugin => plugin.uiExtensions?.provides.some(ref => ref.id === 'team-groups.selection'))
  const identityRef = { id: 'account-access.identity', version: 1 }
  const identityValue = { identity: { contractVersion: 1, subject: 'fixture-user', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, identityRevision: 'fixture-identity' }
  const needsIdentity = realTeamOwner || initial.some(plugin => plugin.uiExtensions?.consumes.some(ref => ref.id === identityRef.id))
  if (needsIdentity) initial = initial.map(plugin => plugin.autoContinue ? { ...plugin, uiApi: '8', uiExtensions: { provides: [identityRef], consumes: [] } } : plugin)
  const contextRef = { id: 'fixture-context.selection', version: 1 }
  const contextExtensions = { provides: [contextRef], consumes: [], navigation: { state: contextRef.id, contextKeys: realTeamOwner ? ['projectId'] : ['teamId', 'projectId'] } }
  const contextModule = `export const version='1',uiApi='8',uiExtensions=${JSON.stringify(contextExtensions)};
    export default function(ctx,config){const ref=${JSON.stringify(contextRef)},owner=config.provide(ref);let current={};owner.publish(current);config.navigation(ref,{
      async prepare(location){const params=location.params,team=Object.hasOwn(params,'team')?params.team||undefined:current.teamId;
        if(location.path==='projects'&&params.object&&!team)throw new Error('项目路由缺少所属团队。请从团队项目列表进入。');
        const project=Object.hasOwn(params,'project')?params.project||undefined:location.path==='projects'&&params.object?params.object:team?current.projectId:undefined;
        const value=${realTeamOwner ? '{projectId:project}' : '{teamId:team,projectId:project}'};return {value,commit(){current=value;owner.publish(value)}}},context(value){return value}})};`
  const modules = new Map<string, string>()
  for (const plugin of initial) {
    if (plugin.source) modules.set(plugin.id, await buildPluginSource(plugin.source, plugin.version))
    else if (plugin.inlineModule) modules.set(plugin.id, plugin.inlineModule)
  }
  const control = { plugins: initial, connected: true, extensions: [] as ManagedExtension[], bridgeResponses: [] as ServerResponse[], delayBridge: false, inventoryFailure: false, holdNextInventory: 0, heldInventory: [] as Array<{ response: ServerResponse; body: string }>, authCalls: [] as string[], resourceCalls: [] as string[], marketCalls: [] as string[], updates: { planId: 'notice-plan', items: [], requiresConfirmation: false } as PlatformUpdateState, productVersion: undefined as import('../../../../engineering/release/contracts/product-release.js').ProductVersionState | undefined, daemonLiveness: 'running' as 'running' | 'stopped' | 'unresponsive' }
  const streams = new Set<ServerResponse>(), daemonStreams = new Set<ServerResponse>()
  let probes = 0
  const core = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    if (url.pathname === '/api/local-state' && url.searchParams.has('lifecycle-probe')) {
      probes++; response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ received: true })); return
    }
    if (url.pathname === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('event: ready\ndata: {}\n\n')
      streams.add(response); response.once('close', () => streams.delete(response)); return
    }
    if (url.pathname === '/api/bundles/fixture-context/ui.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(contextModule); return }
    if (url.pathname.endsWith('/ui.js')) {
      const plugin = control.plugins.find(plugin => url.pathname === `/api/bundles/${plugin.id}/ui.js`)!
      response.writeHead(200, { 'content-type': 'text/javascript' })
      if (plugin.source || plugin.inlineModule) return response.end(modules.get(plugin.id))
      return response.end(`export const version=${JSON.stringify(plugin.version)}; export const uiApi=${JSON.stringify(plugin.uiApi ?? (plugin.notifications ? '4' : '2'))}; export const uiExtensions=${JSON.stringify(plugin.uiExtensions)};
        ${plugin.delay ? 'await new Promise(resolve=>{window.releaseImport=resolve;window.importWaiting=true});' : ''}
        export default async function(ctx,config){${needsIdentity && plugin.autoContinue ? `const owner=config.provide(${JSON.stringify(identityRef)},()=>(${JSON.stringify(identityValue)}));owner.publish(${JSON.stringify(identityValue)});` : ''}for(const item of ${JSON.stringify(plugin.slots)})config.register(item);${plugin.initDelay ? 'await new Promise(resolve=>{window.releaseInit=resolve;window.initWaiting=true})' : ''}}
        export function mount(container, context){
          ${plugin.autoContinue ? 'setTimeout(()=>context.continue(),0); return;' : ''}
          const name=${JSON.stringify(plugin.id)}+':'+context.contributionId;
          window.mounts??=[]; window.cleanups??=[]; window.callbacks??={}; window.contexts??={};
          window.mounts.push(name); window.contexts[name]=JSON.parse(JSON.stringify({team:context.teamId,project:context.projectId,object:context.objectId,tab:context.tab}));
          window.callbacks[name]=context;
          ${plugin.broken ? "context.setDirty(true); throw new Error('injected mount failure')" : ''}
          ${plugin.chrome ? `if(context.contributionId.startsWith('header')){container.textContent=name;return()=>{window.cleanups.push(name);container.replaceChildren()}}` : ''}
          ${plugin.globalTool ? `
            if(!context.globalPanel)throw new Error('Missing generic global panel');
            let open=false;const button=document.createElement('button');button.textContent='全局助手';button.onclick=()=>{open=!open;context.globalPanel.setOpen(open)};container.append(button);
            const body=document.createElement('p');body.textContent='通用工具内容';context.globalPanel.container.append(body);
            const stop=context.globalPanel.onClose(()=>{open=false});
            return()=>{stop();body.remove();window.cleanups.push(name);container.replaceChildren()};
          ` : ''}
          const title=document.createElement('p');title.textContent=name+'@'+version;
          const draft=document.createElement('textarea');draft.setAttribute('aria-label',name+' draft');draft.oninput=()=>context.setDirty(true);
          const search=document.createElement('input');search.type='search';search.setAttribute('aria-label',name+' search');
          const save=document.createElement('button');save.textContent=name+' save';save.onclick=()=>context.setDirty(false);
          const fail=document.createElement('button');fail.textContent=name+' fail save';fail.onclick=()=>context.reportError(new Error('save failed'));
          container.append(title,draft,search,save,fail);
          ${plugin.semanticLayout ? `
            const main=document.createElement('main');main.dataset.pluginSemantic='main';
            const header=document.createElement('header');header.dataset.pluginSemantic='header';header.textContent='Plugin heading';
            const body=document.createElement('p');body.textContent='Plugin content';main.append(header,body);container.append(main);
          ` : ''}
          ${plugin.longDocument ? `
            for(let index=0;index<30;index++){const paragraph=document.createElement('p');paragraph.textContent='Settings content row '+index;paragraph.style.minHeight='80px';container.append(paragraph);}
          ` : ''}
          ${plugin.dialog ? `
            const dialog=document.createElement('div');dialog.className='ui-dialog';dialog.hidden=true;dialog.setAttribute('role','dialog');
            const card=document.createElement('div');card.className='ui-dialog-card';
            const close=document.createElement('button');close.textContent='Close plugin dialog';close.onclick=()=>{dialog.hidden=true};
            card.append(close);dialog.append(card);
            const open=document.createElement('button');open.textContent='Open plugin dialog';open.onclick=()=>{dialog.hidden=false};
            container.append(open,dialog);
          ` : ''}
          const listener=()=>{window.signals=(window.signals??0)+1};window.addEventListener('probe',listener,{signal:context.signal});
          return ()=>{window.cleanups.push(name);container.replaceChildren();${plugin.cleanupFailure ? "throw new Error('injected cleanup failure')" : ''}};
        }`)
    }
    if (url.pathname === '/api/bundles/account-access/call') {
      let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => {
        const input = JSON.parse(body)
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: input.action === 'status' ? { account: { username: 'shell-contract' } } : [] }))
      }); return
    }
    if (url.pathname === '/api/extensions' && control.inventoryFailure) { response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'injected inventory outage' })); return }
    if (url.pathname === '/api/extensions' && control.holdNextInventory > 0) {
      control.holdNextInventory--; control.heldInventory.push({ response, body: JSON.stringify({ extensions: control.extensions }) }); return
    }
    if (url.pathname.startsWith('/h5/') || /^\/api\/extensions\/[^/]+\/content\//.test(url.pathname)) {
      const id = url.pathname.startsWith('/h5/') ? url.pathname.split('/')[2] : url.pathname.split('/')[3]
      const extension = control.extensions.find(value => value.id === id)
      response.writeHead(200, { 'content-type': 'text/html' }).end(`<h1>${id}@${extension?.version}</h1><script>window.bridgeResults=[];addEventListener('message',event=>window.bridgeResults.push(event.data));</script>`)
      return
    }
    if (/^\/api\/extensions\/[^/]+\/bridge$/.test(url.pathname)) {
      if (control.delayBridge) { control.bridgeResponses.push(response); return }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ response: { protocol: 'icode-teams', version: 1, id: 'probe', result: 'current' } }))
      return
    }
    if (['/api/bundles/team-groups/call', '/api/bundles/team-groups/call-bound'].includes(url.pathname)) {
      let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => {
        const input = JSON.parse(body)
        response.writeHead(input.action === 'list' ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify(input.action === 'list'
          ? { result: [{ id: 'team-a', name: '团队名称'.repeat(20), ownerUserId: 'fixture-user', ownerUsername: 'Fixture', myRole: 'owner', createdAt: '2026-11-06', memberCount: 1 }] } : { error: `Unexpected team action: ${input.action}` }))
      }); return
    }
    if (url.pathname === '/api/bundles/auth-management/call') {
      let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => {
        const input = JSON.parse(body); control.authCalls.push(input.action)
        const provider = { id: 'test', kind: 'api-token', name: 'Fixture service', status: 'anonymous' }
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: input.action === 'list' ? { providers: [provider] } : { state: provider } }))
      }); return
    }
    if (url.pathname === '/api/bundles/agent-resources/call' || url.pathname === '/api/bundles/agent-resources/call-bound') {
      let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => {
        if (url.pathname.endsWith('/call-bound') && request.headers['x-icode-expected-identity'] !== JSON.stringify(identityValue.identity)) {
          response.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'fixture identity changed' })); return
        }
        const input = JSON.parse(body); control.resourceCalls.push(input.action)
        const inventory = { catalog: { resources: [], applications: [], revision: null }, acquired: [], derived: [] }
        const results: Record<string, unknown> = {
          identity: { account: { userId: 'fixture-user', username: 'Fixture' }, roster: { groups: [] } },
          'catalog.page': [], 'publication.page': [], 'acquisition.list': [],
          'local.page': inventory,
          'local.discovery.plan': { planId: 'empty-plan', revision: 0, locations: [], selected: [], issues: [], projectsUnavailable: false, pending: false },
          'local.discovery.cancel': null,
        }
        const known = Object.hasOwn(results, input.action)
        const result = known ? publicationUiReadFixture(input, resourceUiReadFixture(input, results[input.action], inventory, 'fixture-user'), { subject: 'fixture-user', groups: [] }) : undefined
        response.writeHead(known ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify(known ? { result } : { error: `Unexpected resource action: ${input.action}` }))
      }); return
    }
    if (url.pathname.startsWith('/api/otlp/v1/')) {
      request.resume()
      request.once('end', () => { if (!response.destroyed) response.writeHead(200, { 'content-type': 'application/json' }).end('{}') })
      return
    }
    if (url.pathname.startsWith('/api/plugin-market')) control.marketCalls.push(url.pathname)
    const value = url.pathname === '/api/local-state' ? { connected: control.connected, components: [], updates: control.updates, ...(control.productVersion ? { productVersion: control.productVersion } : {}) }
      : url.pathname === '/api/bundles/contributions' ? { bundles: [...control.plugins.map(p => ({ id: p.id, version: p.version, module: `/api/bundles/${p.id}/ui.js?v=${p.version}`, ...(p.uiApi ? { uiApi: p.uiApi, contributions: p.declaredSlots ?? p.slots } : {}), ...(p.uiExtensions ? { uiExtensions: p.uiExtensions } : {}) })), { id: 'fixture-context', version: '1', module: '/api/bundles/fixture-context/ui.js', uiApi: '8', contributions: [], uiExtensions: contextExtensions }] }
      : url.pathname === '/api/extensions' ? { extensions: control.extensions } : url.pathname === '/api/local-plugins' ? { plugins: [] } : url.pathname.startsWith('/api/plugin-market') ? { entries: [], plugins: [], groups: [], registry: 'https://fixture.invalid' } : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const terminalHeaders: Array<Record<string, unknown>> = []
  const terminals = new WebSocketServer({ noServer: true, maxPayload: 65_536, perMessageDeflate: false })
  core.on('upgrade', (request, socket, head) => {
    if (!request.url?.startsWith('/api/bundles/fixture-terminal/terminals/term-1/stream?ticket=')) { socket.destroy(); return }
    terminalHeaders.push({ path: request.url, session: request.headers['x-icode-browser-session'], authorization: request.headers.authorization })
    terminals.handleUpgrade(request, socket, head, peer => peer.on('message', (value, binary) => peer.send(value, { binary })))
  })
  const daemon = createServer((request, response) => {
    if (request.url === '/api/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': ready\n\n')
      daemonStreams.add(response); response.once('close', () => daemonStreams.delete(response)); return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ platform: { currentVersion: '1.0.0' }, status: control.daemonLiveness === 'running' ? 'running' : 'stopped', liveness: { state: control.daemonLiveness, ...(control.daemonLiveness === 'unresponsive' ? { error: 'Core unresponsive after failed update' } : {}) } }))
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const coreUrl = `http://127.0.0.1:${(core.address() as { port: number }).port}`
  const gatewayOptions = { daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}`, developmentAssets }
  let gateway = startUiServer(0, coreUrl, gatewayOptions)
  await once(gateway, 'listening')
  const browser = await launchTestBrowser()
  const browserContext = await browser.newContext()
  const page = await browserContext.newPage(); page.setDefaultTimeout(6000)
  const gatewayPort = (gateway.address() as { port: number }).port
  const origin = `http://127.0.0.1:${gatewayPort}`
  return { page, control, origin, terminalHeaders, eventStreamCount: () => streams.size + daemonStreams.size, probeCount: () => probes,
    async stopGateway() {
      if (!gateway.listening) return
      await new Promise<void>((resolve, reject) => { gateway.close(error => error ? reject(error) : resolve()); gateway.closeAllConnections() })
      await gateway.closeTrace()
    },
    async startGateway() {
      if (gateway.listening) return
      gateway = startUiServer(gatewayPort, coreUrl, gatewayOptions); await once(gateway, 'listening')
    },
    async restartGateway() {
      await this.stopGateway()
      await this.startGateway()
    },
    event(name: string) { for (const stream of streams) stream.write(`event: ${name}\ndata: {}\n\n`) },
    daemonEvent() { for (const stream of daemonStreams) stream.write('event: platform\ndata: {}\n\n') },
    notify() { for (const stream of streams) stream.write('event: bundles\ndata: {}\n\n') }, externalEntry: (id: string) => `http://127.0.0.1:${(core.address() as { port: number }).port}/h5/${id}/index.html`, async open(route: string) { await page.goto(`${origin}/#${route}`); await page.waitForFunction(() => document.querySelectorAll('[data-contribution], iframe').length || document.querySelector('.settings-layout a[href^="#extension/"]') || document.body.textContent?.includes('扩展同步未完成')) },
    async refresh() {
      const consumed = await observeBrowserReads(page, { path: '/api/bundles/contributions' }, { path: '/api/local-state' })
      for (const stream of streams) {
        stream.write('event: bundles\ndata: {}\n\n')
        stream.write('event: platform\ndata: {}\n\n')
      }
      await consumed()
    },
    async close() { if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential; await browser.close(); for (const peer of terminals.clients) peer.terminate(); terminals.close(); for (const stream of [...streams, ...daemonStreams]) stream.end(); await this.stopGateway(); await gateway.closeTrace(); await Promise.all([core, daemon].map(server => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }))) } }
}
const mounted = (page: Page) => page.locator('[data-contribution]').evaluateAll(elements => elements.map(element => element.getAttribute('data-contribution')))
const go = async (page: Page, route: string) => { await page.evaluate(route => { location.hash = route }, route) }

caseTest('independent plugin roots preserve shell and peer theme styles', {
  category: 'unit', reason: 'Real Shell and separately bundled plugin roots exercise Ant Design theme styles across startup, unmount and theme changes.', timeout: 60_000,
}, async () => {
  const { readFile } = await import('node:fs/promises')
  const groups = JSON.parse(await readFile('business/foundation/team-groups/manifest.json', 'utf8')).client
  const bundle = async (contents: string) => (await build({ stdin: { contents, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, format: 'iife', platform: 'browser' })).outputFiles[0].text
  const sessionBundle = await bundle(`
    import { mountProjectSessions } from './business/domain/session-management/src/client/ui/project-sessions.tsx';
    window.mountSessionProbe = container => mountProjectSessions(container, {
      contributionId: 'session-probe', signal: new AbortController().signal,
      setDirty: () => {}, reportError: error => { throw error },
      appearance: { mode: () => document.documentElement.dataset.theme, subscribe: () => () => {} },
      observation: { tracedJson: async () => ({ response: { ok: false, status: 401 }, value: { error: 'probe identity' } }) }
    });`)
  const sharedSource = `
    import React from 'react'; import { Tooltip, Button } from 'antd';
    import { mountReact } from './packages/plugin-sdk/src/ui/workspace/components.tsx';
    window.mountSharedProbe = (container, label) => mountReact(container, {
      contributionId: 'same-contribution', signal: new AbortController().signal,
      appearance: { mode: () => document.documentElement.dataset.theme, subscribe: () => () => {} },
      setDirty: () => {}, reportError: error => { throw error }
    }, <Tooltip title={label}><Button>{label}</Button></Tooltip>);`
  const sharedBundles = await Promise.all([bundle(sharedSource), bundle(sharedSource)])
  const f = await fixture([{ id: 'team-groups', version: '1', uiApi: groups.uiApi, uiExtensions: groups.uiExtensions, slots: groups.contributions, source: 'business/foundation/team-groups/src/client/ui/index.ts' }])
  try {
    const checkTooltip = async (label: string) => {
      const tooltip = f.page.getByRole('tooltip', { name: label, exact: true })
      await tooltip.waitFor()
      const style = await tooltip.evaluate(element => {
        const css = getComputedStyle(element)
        const [foreground, background] = [css.color, css.backgroundColor].map(value => {
          const linear = value.match(/[\d.]+/g)!.map(Number).slice(0, 3).map(value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4 })
          return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
        })
        return { background: css.backgroundColor, fontSize: css.fontSize, spotlight: css.getPropertyValue('--ant-color-bg-spotlight').trim(), contrast: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05) }
      })
      assert.notEqual(style.background, 'rgba(0, 0, 0, 0)', label)
      assert.equal(style.fontSize, label === '收起导航' ? '14px' : '13px', label)
      assert.ok(style.spotlight, label)
      assert.ok(style.contrast >= 4.5, `${label} tooltip text contrast ${style.contrast.toFixed(2)} < 4.5`)
      await f.page.mouse.move(700, 500)
      await tooltip.waitFor({ state: 'hidden' })
    }
    for (const initialTheme of ['light', 'dark']) {
      await f.page.goto(f.origin)
      await f.page.evaluate(theme => localStorage.setItem('ui.theme', theme), initialTheme)
      await f.open('projects?team=team-a')
      await f.page.getByRole('button', { name: '切换团队' }).waitFor()
      const shellToggle = f.page.getByRole('button', { name: '收起导航' }).first()
      await shellToggle.hover(); await checkTooltip('收起导航')
      await go(f.page, 'team-settings?team=team-a')
      await f.page.locator('.team-settings .ant-alert-error').waitFor()
      await shellToggle.hover(); await checkTooltip('收起导航')
      await go(f.page, 'projects?team=team-a')
      await f.page.getByRole('button', { name: '切换团队' }).waitFor()
      await shellToggle.hover(); await checkTooltip('收起导航')

      await f.page.addScriptTag({ content: sessionBundle })
      await f.page.evaluate(() => { const host = document.createElement('div'); document.body.append(host); (window as any).disposeSessionProbe = (window as any).mountSessionProbe(host) })
      await f.page.getByText(/^probe identity（诊断 ID：[0-9a-f]{32}）$/).waitFor()
      for (const [index, script] of sharedBundles.entries()) {
        await f.page.addScriptTag({ content: script })
        await f.page.evaluate(index => { const host = document.createElement('div'); document.body.append(host); ((window as any).disposeSharedProbes ??= []).push((window as any).mountSharedProbe(host, `shared ${index}`)) }, index)
        await f.page.getByRole('button', { name: `shared ${index}`, exact: true }).waitFor()
      }
      await f.page.getByRole('button', { name: 'shared 1', exact: true }).hover(); await checkTooltip('shared 1')
      await f.page.evaluate(() => { (window as any).disposeSessionProbe(); (window as any).disposeSharedProbes.shift()() })
      await f.page.getByRole('button', { name: 'shared 1', exact: true }).hover(); await checkTooltip('shared 1')
      await shellToggle.hover(); await checkTooltip('收起导航')
      await go(f.page, 'settings')
      await f.page.locator('.client-set-control .ant-segmented-item').filter({ hasText: initialTheme === 'light' ? '深色' : '浅色' }).click()
      await f.page.waitForFunction(theme => document.documentElement.dataset.theme !== theme, initialTheme)
      await shellToggle.hover(); await checkTooltip('收起导航')
      await f.page.evaluate(() => { (window as any).disposeSharedProbes.pop()() })
    }
  } finally { await f.close() }
})

caseTest('dual-theme switching settles plugin controls cleanly with WCAG AA contrast across light and dark modes', {
  category: 'unit', reason: 'Real Shell and separately bundled mountReact plugin verify computed surfaces and contrast immediately after theme toggles with zero mid-transition gray bleed.', timeout: 60_000,
}, async () => {
  const probeBundle = (await build({
    stdin: {
      contents: `
        import React from 'react';
        import { Button, Collapse, ConfigProvider, Input, Segmented, Select, Table, Tabs, Tag } from 'antd';
        import { mountReact } from './packages/plugin-sdk/src/ui/workspace/components.tsx';
        window.mountDarkThemeProbe = container => mountReact(container, {
          contributionId: 'dark-theme-probe',
          device: 'local',
          preview: false,
          signal: new AbortController().signal,
          appearance: {
            mode: () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
            subscribe(listener) {
              const observer = new MutationObserver(listener);
              observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
              return () => observer.disconnect();
            },
          },
          setDirty: () => {},
          reportError: error => { throw error; },
        }, React.createElement('div', { id: 'theme-probe-root', style: { padding: 16, display: 'grid', gap: 12, background: 'var(--ui-color-surface)' } },
          React.createElement(Tag, { id: 'probe-trial-banner', style: { margin: 0, background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)', borderColor: 'var(--ui-color-border)' } }, '模板调试 · 运行'),
          React.createElement('div', { style: { display: 'flex', gap: 4, padding: 3, background: 'var(--ui-color-surface-sunken)', borderRadius: 6 } },
            React.createElement(Segmented, { id: 'probe-seg', block: true, value: 'all', style: { flex: 1, background: 'transparent' }, options: [{ value: 'all', label: '全部' }, { value: 'mine', label: '我的' }] }),
            React.createElement(Select, { id: 'probe-filter-member', variant: 'borderless', placeholder: '成员', style: { width: 86 }, options: [{ value: 'u1', label: '成员甲' }] }),
          ),
          React.createElement(Input, { id: 'probe-input', defaultValue: '项目名称', placeholder: '搜索任务' }),
          React.createElement(Input.TextArea, { id: 'probe-textarea', defaultValue: '项目说明', rows: 2 }),
          React.createElement(Select, { id: 'probe-filter-status', variant: 'borderless', placeholder: '全部状态', options: [{ value: '待开始', label: '待开始' }] }),
          React.createElement(Table, { id: 'probe-table', pagination: false, size: 'small', dataSource: [{ key: '1', name: '任务类型' }], columns: [
            { title: '任务类型', dataIndex: 'name' },
            { title: '默认任务模板', key: 'tpl', render: () => React.createElement(Select, { id: 'probe-disabled-select', disabled: true, value: 'v1', style: { width: 220 }, options: [{ value: 'v1', label: '绑定模板名称' }] }) },
          ] }),
          React.createElement(Segmented, { id: 'probe-default-seg', value: 'all', options: [{ value: 'all', label: '全部 (3)' }, { value: 'mine', label: '我的' }] }),
          React.createElement(Input.Search, { id: 'probe-search', defaultValue: '检索关键字', placeholder: '搜索标题', style: { width: 240 } }),
          React.createElement(Select, { id: 'probe-domain-select', placeholder: '按领域筛选', style: { width: 160 }, options: [{ value: 'pay', label: '支付网关' }] }),
          React.createElement(Table, {
            id: 'probe-fixed-table',
            pagination: false,
            size: 'middle',
            tableLayout: 'fixed',
            scroll: { x: 960 },
            dataSource: [{ key: 's1', title: 'Codex 领域索引排查记录', status: '可查阅' }],
            columns: [
              { title: '会话', dataIndex: 'title', width: 420 },
              { title: '状态', dataIndex: 'status', width: 140, render: () => React.createElement('div', { style: { display: 'flex', gap: 6 } },
                React.createElement(Tag, { id: 'probe-info-tag', style: { margin: 0, color: 'var(--ui-color-info)', background: 'var(--ui-color-info-soft)', borderColor: 'transparent' } }, '可查阅'),
                React.createElement(Tag, { id: 'probe-version-tag', style: { margin: 0, color: 'var(--ui-color-primary-deep)', background: 'var(--ui-color-primary-soft)', borderColor: 'transparent' } }, '版本 2'),
              ) },
              { title: '操作', key: 'actions', width: 148, fixed: 'right', render: () => React.createElement(Button, { id: 'probe-fixed-action-btn', size: 'small' }, '查看') },
            ],
          }),
          React.createElement(ConfigProvider, { theme: { components: { Tabs: { horizontalItemPadding: '6px 0', horizontalItemPaddingSM: '6px 0', titleFontSize: 15, titleFontSizeSM: 15 } } } },
            React.createElement(Tabs, {
              id: 'probe-tabs', activeKey: 'a', size: 'small',
              renderTabBar: (barProps, DefaultTabBar) => React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 12, padding: '0 12px', background: 'var(--ui-color-primary-faint)' } },
                React.createElement(DefaultTabBar, { ...barProps, style: { margin: 0 } }),
                React.createElement(Select, { id: 'probe-status-select', size: 'small', variant: 'borderless', value: '待开始', style: { minWidth: 86, background: 'var(--ui-color-control)', border: '1px solid var(--ui-color-border-strong)', borderRadius: 6 }, labelRender: ({ label }) => React.createElement('span', { style: { color: 'var(--ui-color-text-secondary)', fontWeight: 500 } }, label), options: [{ value: '待开始', label: '待开始' }] }),
                React.createElement(Button, { id: 'probe-handover-btn', size: 'small' }, '分工与交接'),
              ),
              items: [{ key: 'a', label: '任务分析' }, { key: 'b', label: '资料' }],
            }),
          ),
          React.createElement(Collapse, { id: 'probe-collapse', ghost: true, items: [{ key: 'more', label: '更多设置', children: '内容' }] }),
          React.createElement(Tag, { id: 'probe-neutral-tag' }, '仅团队成员'),
          React.createElement('div', { style: { display: 'flex', gap: 8 } },
            React.createElement(Button, { id: 'probe-primary-btn', type: 'primary' }, '主要操作'),
            React.createElement(Button, { id: 'probe-primary-disabled', type: 'primary', disabled: true }, '禁用主操作'),
          ),
        ));
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
  })).outputFiles[0].text
  const f = await fixture([])
  try {
    await f.page.addInitScript(() => localStorage.setItem('ui.theme', 'light'))
    await f.page.goto(`${f.origin}/#settings`)
    await f.page.locator('.client-set-control .ant-segmented-item').filter({ hasText: '深色' }).waitFor({ timeout: 15_000 })
    await f.page.addScriptTag({ content: probeBundle })
    await f.page.evaluate(() => {
      const host = document.createElement('div')
      document.body.append(host)
      ;(window as any).disposeDarkThemeProbe = (window as any).mountDarkThemeProbe(host)
    })
    await f.page.locator('#probe-handover-btn').waitFor()

    const inspectTheme = async (expected: 'light' | 'dark') => {
      const result = await f.page.evaluate(`(() => {
        function parseRgba(str) {
          const match = str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
          return match ? [+match[1], +match[2], +match[3], match[4] === undefined ? 1 : +match[4]] : [0, 0, 0, 0];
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
          return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
        }
        function check(selector) {
          const el = document.querySelector(selector);
          if (!el) throw new Error('Missing probe element: ' + selector);
          const cs = getComputedStyle(el);
          const bg = effectiveBg(el);
          const fg = composite(parseRgba(cs.color), bg);
          const l1 = lum(fg), l2 = lum(bg);
          return { bgLum: lum(bg), contrast: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05), ownBg: cs.backgroundColor };
        }
        return {
          theme: document.documentElement.dataset.theme,
          tableHeader: check('#probe-table thead th'),
          fixedTableHeader: check('#probe-fixed-table thead th'),
          fixedHeaderCell: check('#probe-fixed-table thead th.ant-table-cell-fix-end'),
          fixedBodyCell: check('#probe-fixed-table tbody td.ant-table-cell-fix-end'),
          fixedActionBtn: check('#probe-fixed-action-btn'),
          defaultSegTrack: check('#probe-default-seg'),
          searchInput: check('#probe-search'),
          domainSelect: check('.ant-select:has(#probe-domain-select)'),
          infoTag: check('#probe-info-tag'),
          versionTag: check('#probe-version-tag'),
          input: check('#probe-input'),
          textarea: check('#probe-textarea'),
          disabledSelect: check('.ant-select-disabled .ant-select-content-value, .ant-select-disabled .ant-select-selection-item, .ant-select-disabled'),
          filterStatus: check('.ant-select:has(#probe-filter-status) .ant-select-placeholder'),
          segSelected: check('#probe-seg .ant-segmented-item-selected'),
          segUnselected: check('#probe-seg .ant-segmented-item:not(.ant-segmented-item-selected)'),
          statusSelect: check('#probe-status-select, .ant-select:has(#probe-status-select)'),
          inactiveTab: check('#probe-tabs .ant-tabs-tab:not(.ant-tabs-tab-active) .ant-tabs-tab-btn'),
          handoverBtn: check('#probe-handover-btn'),
          trialBanner: check('#probe-trial-banner'),
          neutralTag: check('#probe-neutral-tag'),
          primaryBtn: check('#probe-primary-btn'),
          primaryDisabled: check('#probe-primary-disabled'),
        };
      })()`) as { theme: string; segUnselected: { bgLum: number; contrast: number; ownBg: string }; [key: string]: { bgLum: number; contrast: number; ownBg: string } | string }
      assert.equal(result.theme, expected)
      for (const [name, sample] of Object.entries(result)) {
        if (name === 'theme' || typeof sample !== 'object') continue
        assert.ok(sample.contrast >= 4.5, `${expected} ${name} contrast ${sample.contrast.toFixed(2)} < 4.5`)
        if (name === 'primaryBtn') continue
        if (expected === 'dark') assert.ok(sample.bgLum < 0.08, `dark ${name} surface leaked light background (bgLum=${sample.bgLum.toFixed(3)})`)
        else assert.ok(sample.bgLum > 0.75, `light ${name} surface retained dark residue (bgLum=${sample.bgLum.toFixed(3)})`)
      }
      assert.equal(result.segUnselected.ownBg, 'rgba(0, 0, 0, 0)', `${expected} unselected segmented item must stay transparent`)
      assert.equal(await f.page.getByText('暂无独立扩展页面', { exact: true }).count(), 0, 'sidebar must not render redundant empty custom-group copy')
    }

    const waitAnimationWindow = async () => {
      const started = await f.page.evaluate(() => performance.now())
      await f.page.waitForFunction(start => {
        const root = document.documentElement
        if (root.dataset.theme !== 'dark' || root.classList.contains('theme-switching')) throw new Error('Dark theme changed during contrast sampling')
        return performance.now() - start >= 45
      }, started)
    }
    await inspectTheme('light')
    await f.page.locator('.client-set-control .ant-segmented-item').filter({ hasText: '深色' }).click()
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && !document.documentElement.classList.contains('theme-switching'))
    await inspectTheme('dark')
    await waitAnimationWindow()
    await inspectTheme('dark')
    await f.page.locator('.client-set-control .ant-segmented-item').filter({ hasText: '浅色' }).click()
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'light' && !document.documentElement.classList.contains('theme-switching'))
    await inspectTheme('light')
    await f.page.evaluate(() => window.dispatchEvent(new CustomEvent('teams-ui-theme-set', { detail: { theme: 'dark' } })))
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && !document.documentElement.classList.contains('theme-switching'))
    await inspectTheme('dark')
    await waitAnimationWindow()
    await inspectTheme('dark')
    await f.page.evaluate(() => window.dispatchEvent(new CustomEvent('teams-ui-theme-set', { detail: { theme: 'light' } })))
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'light' && !document.documentElement.classList.contains('theme-switching'))
    await inspectTheme('light')
    await f.page.evaluate(() => { (window as any).disposeDarkThemeProbe() })
  } finally { await f.close() }
})

async function trackEventTransport(page: Page) {
  await page.context().addInitScript(() => {
    const state = window as any; state.eventSockets = []; state.eventFrames = []; state.eventSources = []
    const Socket = WebSocket, Source = EventSource
    window.WebSocket = class extends Socket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols); const index = state.eventSockets.push(this) - 1
        this.addEventListener('message', event => state.eventFrames.push({ index, data: event.data }))
      }
    }
    window.EventSource = class extends Source { constructor(url: string | URL, options?: EventSourceInit) { super(url, options); state.eventSources.push(this) } }
  })
}
const eventConnected = (page: Page) => page.waitForFunction(() => {
  const state = window as any, index = state.eventSockets.length - 1
  return state.eventSockets[index]?.readyState === WebSocket.OPEN && state.eventFrames.some((entry: any) => {
    if (entry.index !== index || typeof entry.data !== 'string') return false
    const frame = JSON.parse(entry.data); return frame.event.core === 'ready' && frame.event.daemon === 'ready'
  })
})
const syncStatus = (page: Page) => page.getByRole('banner', { name: '应用顶栏' }).getByRole('status', { name: '同步状态' })
const eventHealthy = async (page: Page) => {
  await page.getByRole('alert').filter({ hasText: /事件连接|事件订阅/ }).waitFor({ state: 'hidden' })
  await syncStatus(page).getByRole('button').waitFor({ state: 'hidden' })
}

caseTest('Shell updates its connection indicator from Core platform events without manual refresh', {
  category: 'unit', reason: 'The production Shell and Gateway in Chromium reread connection transitions while preserving the document and an edited plugin; stream readiness alone must not mark Control connected.', timeout: 30_000,
}, async () => {
  const f = await fixture([{ id: 'connection-editor', version: '1', slots: [item('editor', { hostPage: 'work' })] }])
  try {
    f.control.connected = false
    await trackEventTransport(f.page)
    await f.open('work')
    await eventConnected(f.page)
    const offlineBadge = f.page.getByRole('status', { name: '本机运行中 · 云端离线', exact: true })
    await offlineBadge.waitFor()
    assert.equal(await offlineBadge.getAttribute('data-connection-status'), 'cloud-offline')
    assert.equal(await f.page.getByRole('status', { name: '本地服务未连接', exact: true }).count(), 0, 'Core healthy + cloud offline must not show local-disconnected red badge')
    const offlinePill = syncStatus(f.page).getByRole('button', { name: '离线', exact: true })
    await offlinePill.waitFor()
    assert.equal(await offlinePill.getAttribute('data-state'), 'offline')
    await offlinePill.click()
    const offlineDialog = f.page.getByRole('dialog', { name: '离线', exact: true })
    await offlineDialog.waitFor()
    await offlineDialog.getByRole('button', { name: '重新连接', exact: true }).waitFor()
    await offlinePill.press('Escape')
    const draft = f.page.getByRole('textbox', { name: 'connection-editor:editor draft' })
    await draft.fill('retain this draft across connection changes')
    await f.page.evaluate(() => { (window as any).connectionEditor = document.querySelector('textarea') })
    for (const connected of [true, false, true]) {
      f.control.connected = connected
      f.event('platform')
      await f.page.getByRole('status', { name: connected ? '本地服务已连接' : '本机运行中 · 云端离线', exact: true }).waitFor()
      if (connected) await syncStatus(f.page).getByRole('button').waitFor({ state: 'hidden' })
      else await syncStatus(f.page).getByRole('button', { name: '离线', exact: true }).waitFor()
      assert.equal(await draft.inputValue(), 'retain this draft across connection changes')
      assert.equal(await f.page.evaluate(() => (window as any).connectionEditor === document.querySelector('textarea')), true, 'connection changes must not reload the document or remount its editor')
    }
  } finally { await f.close() }
})

caseTest('Three visible Shell documents share event capacity and retain ordinary HTTP1 requests', {
  category: 'unit', reason: 'A fresh Chromium context loads three production Shell documents through the real Gateway; real API receipt, shared upstreams, notifications, ordering, reconnect and retained editors prove the transport boundary.', timeout: 60_000,
}, async t => {
  const f = await fixture([{ id: 'capacity', version: '1', slots: [item('home', { hostPage: 'home', region: 'main' })] }]); t.after(() => f.close())
  await trackEventTransport(f.page)
  const pages = [f.page]
  for (let index = 0; index < 3; index++) {
    const page = index === 0 ? f.page : await f.page.context().newPage(); if (index) pages.push(page)
    await page.goto(`${f.origin}/#home`); await eventConnected(page)
    await page.getByRole('textbox', { name: 'capacity:home draft' }).fill(`document draft ${index}`)
    await page.evaluate(() => { (window as any).originalEditor = document.querySelector('textarea') })
  }
  assert.equal(f.page.context().pages().length, 3)
  assert.deepEqual(await Promise.all(pages.map(page => page.evaluate(() => ({ visibility: document.visibilityState, hidden: document.hidden })))), Array.from({ length: 3 }, () => ({ visibility: 'visible', hidden: false })))
  const results = await Promise.all(pages.map(page => page.evaluate(async () => {
    const response = await fetch('/api/local-state?lifecycle-probe=1', { signal: AbortSignal.timeout(1000) }); return { ok: response.ok, value: await response.json() }
  })))
  assert.deepEqual({ streams: f.eventStreamCount(), received: f.probeCount(), results }, { streams: 2, received: 3, results: Array.from({ length: 3 }, () => ({ ok: true, value: { received: true } })) })
  assert.deepEqual(await Promise.all(pages.map(page => page.evaluate(() => (window as any).eventSources.length))), [0, 0, 0])
  t.diagnostic(JSON.stringify({ documents: 3, visible: true, upstreamSse: f.eventStreamCount(), browserSse: 0, apiReceived: f.probeCount() }))
  f.control.plugins.push({ id: 'broadcast', version: '1', slots: [item('fresh', { title: '每页均已重读的页面' })] })
  f.notify(); await Promise.all(pages.map(page => page.getByRole('link', { name: '每页均已重读的页面', exact: true }).waitFor()))
  f.control.updates.planId = 'shared-daemon-event'
  const daemonReads = pages.map(page => page.waitForResponse(async response => response.url() === `${f.origin}/api/local-state` && (await response.json()).updates?.planId === 'shared-daemon-event'))
  f.daemonEvent(); await Promise.all(daemonReads)
  f.event('unavailable'); await Promise.all(pages.map(page => page.waitForFunction(() => (window as any).eventFrames.some((entry: any) => JSON.parse(entry.data).event.core === 'unavailable'))))
  assert.deepEqual(await Promise.all(pages.map(page => page.getByRole('button', { name: '重启 Core', exact: true }).count())), [0, 0, 0])
  const stale = await f.page.evaluate(() => (window as any).eventFrames.findLast((entry: any) => JSON.parse(entry.data).event.core === 'unavailable').data)
  f.event('ready'); await Promise.all(pages.map(eventHealthy))
  await f.page.evaluate(data => { const socket = (window as any).eventSockets.at(-1); socket.dispatchEvent(new MessageEvent('message', { data })) }, stale)
  await eventHealthy(f.page)
  assert.equal(await f.page.evaluate(() => new Promise<number>(resolve => {
    const socket = (window as any).eventSockets.at(-1)
    socket.addEventListener('close', (event: CloseEvent) => resolve(event.code), { once: true })
    socket.send(JSON.stringify({ action: 'restart-core' }))
  })), 1008, 'the event endpoint cannot dispatch client commands')
  const paused = syncStatus(f.page).getByRole('button', { name: '同步已暂停', exact: true })
  await paused.waitFor()
  assert.equal(await f.page.getByRole('alert').filter({ hasText: '客户端事件连接已断开' }).count(), 0, 'event failures must not render a content-area banner')
  const haltedSockets = await f.page.evaluate(() => (window as any).eventSockets.length)
  await f.page.evaluate(() => {
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    document.dispatchEvent(new Event('resume'))
  })
  await paused.waitFor()
  assert.equal(await f.page.evaluate(() => (window as any).eventSockets.length), haltedSockets, 'terminal 1008 close must not auto-reconnect on browser reactivation events')
  await f.page.evaluate(() => {
    const state = window as any, region = document.querySelector('.application-bar [role="status"][aria-label="同步状态"]')!
    state.syncLabels = []
    new MutationObserver(() => state.syncLabels.push((region.textContent ?? '').trim())).observe(region, { subtree: true, childList: true, characterData: true })
  })
  await paused.click()
  await f.page.getByRole('dialog', { name: '同步已暂停' }).getByText('客户端事件连接已断开', { exact: false }).waitFor()
  await f.page.getByRole('button', { name: '重新连接', exact: true }).click()
  await eventConnected(f.page); await eventHealthy(f.page)
  assert.ok((await f.page.evaluate(() => (window as any).syncLabels as string[])).includes('正在重连'), 'an explicit reconnect shows progress until the first event frame')
  f.control.updates.planId = 'cursor-gap-resync'
  const gapRead = f.page.waitForResponse(async response => response.url() === `${f.origin}/api/local-state` && (await response.json()).updates?.planId === 'cursor-gap-resync')
  await f.page.evaluate(() => {
    const state = window as any, frame = state.eventFrames.map((entry: any) => JSON.parse(entry.data)).reduce((latest: any, value: any) => value.sequence > latest.sequence ? value : latest)
    frame.sequence += 2; frame.event.type = 'bundles'
    state.eventSockets.at(-1).dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
  }); await gapRead
  await f.page.evaluate(() => { const state = window as any; state.retiredSocket = state.eventSockets.at(-1); state.retiredSocket.close() })
  await waitFor(() => f.eventStreamCount() === 2, Boolean, 'other peers retain the one upstream pair', 6000)
  await eventConnected(f.page); await eventHealthy(f.page)
  await f.page.evaluate(data => { const socket = (window as any).retiredSocket; socket.dispatchEvent(new MessageEvent('message', { data })); socket.dispatchEvent(new Event('error')) }, stale)
  await eventHealthy(f.page)
  const created = await f.page.evaluate(() => (window as any).eventSockets.length)
  await f.page.evaluate(() => { for (let index = 0; index < 3; index++) { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); document.dispatchEvent(new Event('resume')) } })
  assert.equal(await f.page.evaluate(() => (window as any).eventSockets.length), created)
  await f.restartGateway(); await Promise.all(pages.map(eventConnected)); await Promise.all(pages.map(eventHealthy))
  await waitFor(() => f.eventStreamCount() === 2, Boolean, 'restarted isolated Gateway shares one upstream pair', 6000)
  assert.notEqual(await f.page.evaluate(() => JSON.parse((window as any).eventFrames.at(-1).data).epoch), JSON.parse(stale).epoch)
  await f.page.evaluate(data => (window as any).eventSockets.at(-1).dispatchEvent(new MessageEvent('message', { data })), stale)
  await eventHealthy(f.page)
  const crashPage = pages.pop()!, cdp = await crashPage.context().newCDPSession(crashPage), crashed = crashPage.waitForEvent('crash')
  const crashCommand = cdp.send('Page.crash').then(() => undefined, error => error)
  await crashed; await crashPage.close(); const crashError = await crashCommand; if (crashError) assert.match(String(crashError), /crash|closed/i)
  await Promise.all(pages.map(eventHealthy)); assert.equal(f.eventStreamCount(), 2)
  for (const page of pages) {
    assert.equal(await page.evaluate(() => (window as any).originalEditor.isConnected), true)
    assert.match(await page.getByRole('textbox', { name: 'capacity:home draft' }).inputValue(), /document draft/)
    await page.evaluate(() => document.dispatchEvent(new Event('freeze')))
  }
  await waitFor(() => f.eventStreamCount() === 0, Boolean, 'last document releases upstream subscriptions', 6000)
  for (const page of pages) { await page.evaluate(() => document.dispatchEvent(new Event('resume'))); await eventConnected(page) }
  await waitFor(() => f.eventStreamCount() === 2, Boolean, 'resumed documents share upstream subscriptions', 6000)
})

caseTest('Client event WebSocket preserves admitted HTTP LAN and terminal upgrade authentication', {
  category: 'harness', reason: 'The real LanShare grant, ordinary private HTTP browser origin, Gateway event path and existing binary terminal relay share one listener without relaxing their origin or session checks.', timeout: 30000,
}, async t => {
  const f = await fixture([{ id: 'lan-events', version: '1', slots: [item('home', { hostPage: 'home', region: 'main' })] }]); t.after(() => f.close())
  const root = await mkdtemp(join(tmpdir(), 'client-events-lan-')), port = Number(new URL(f.origin).port), share = new LanShare(root, port)
  t.after(async () => { await share.close(); await rm(root, { recursive: true, force: true }) })
  await share.initialize()
  const address = lanAddresses()[0]?.address; assert.ok(address, 'a private IPv4 adapter is required to verify the supported HTTP LAN entry')
  const state = share.status(), base = `http://${address}:${state.port}`
  const rejected = (url: string, origin: string, headers: Record<string, string> = {}) => new Promise<number>((resolve, reject) => {
    const socket = new NodeWebSocket(url, { origin, headers })
    socket.on('error', reject); socket.once('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode!) }); socket.once('open', () => { socket.terminate(); reject(new Error('unexpected accepted event upgrade')) })
  })
  assert.equal(await rejected(`${base.replace('http:', 'ws:')}/api/client-events`, base), 403)
  const redeemed = await f.page.request.get(`${base}/s/${state.token}`, { maxRedirects: 0 }); assert.equal(redeemed.status(), 303)
  const cookie = (await f.page.context().cookies(base)).map(value => `${value.name}=${value.value}`).join('; ')
  assert.equal(await rejected(`${base.replace('http:', 'ws:')}/api/client-events`, 'http://foreign.test', { cookie }), 403)
  assert.equal(await rejected(`${f.origin.replace('http:', 'ws:')}/api/client-events`, 'http://foreign.test'), 403)
  assert.equal(await rejected(`${f.origin.replace('http:', 'ws:')}/api/client-events`, f.origin, { host: 'foreign.test' }), 403)
  assert.equal(await rejected(`${f.origin.replace('http:', 'ws:')}/api/client-events?extra=1`, f.origin), 403)
  await trackEventTransport(f.page)
  await f.page.goto(`${base}/#home`); await eventConnected(f.page)
  assert.deepEqual(await f.page.evaluate(() => ({ secure: isSecureContext, locks: typeof navigator.locks, sse: (window as any).eventSources.length })), { secure: false, locks: 'undefined', sse: 0 })
  await f.page.getByRole('textbox', { name: 'lan-events:home draft' }).fill('LAN draft')
  assert.equal(await f.page.evaluate(() => fetch('/api/local-state?lifecycle-probe=1', { signal: AbortSignal.timeout(1000) }).then(response => response.ok)), true)
  f.control.plugins.push({ id: 'lan-added', version: '1', slots: [item('fresh', { title: 'LAN 实际重读' })] }); f.notify()
  await f.page.getByRole('link', { name: 'LAN 实际重读', exact: true }).waitFor()
  const session = await f.page.evaluate(() => fetch('/api/browser-session', { method: 'POST' }).then(response => response.ok)); assert.equal(session, true)
  assert.deepEqual(await f.page.evaluate(() => new Promise<number[]>((resolve, reject) => {
    const url = new URL('/api/bundles/fixture-terminal/terminals/term-1/stream?ticket=' + 'a'.repeat(43), location.href); url.protocol = 'ws:'
    const socket = new window.WebSocket(url); socket.binaryType = 'arraybuffer'; socket.onerror = () => reject(new Error('terminal transport failed'))
    socket.onopen = () => socket.send(new Uint8Array([1, 3, 7])); socket.onmessage = event => { resolve([...new Uint8Array(event.data)]); socket.close() }
  })), [1, 3, 7])
  assert.equal(f.terminalHeaders.length, 1); assert.match(String(f.terminalHeaders[0].session), /^[A-Za-z0-9_-]{43}$/)
  assert.equal(f.terminalHeaders[0].authorization, 'Bearer ui-contract-fixture')
  await share.stop(); await waitFor(() => f.eventStreamCount() === 0, Boolean, 'revoking LAN stops its event subscription', 6000)
})

caseTest('Client events report a missing WebSocket API without starting SSE', {
  category: 'unit', reason: 'Unsupported primary transport is explicit and does not allocate a hidden per-document SSE path.', timeout: 10000,
}, async () => {
  const f = await fixture([{ id: 'unsupported', version: '1', slots: [item('home', { hostPage: 'home', region: 'main' })] }])
  try {
    await f.page.addInitScript(() => Object.defineProperty(window, 'WebSocket', { value: undefined }))
    await f.page.goto(`${f.origin}/#home`)
    const paused = syncStatus(f.page).getByRole('button', { name: '同步已暂停', exact: true })
    await paused.waitFor()
    assert.equal(await f.page.getByRole('alert').filter({ hasText: '当前浏览器不支持客户端事件连接' }).count(), 0, 'the workbench reports event failures in the application bar only')
    assert.equal(await paused.getAttribute('aria-haspopup'), 'dialog')
    assert.ok(await paused.evaluate(node => (node as HTMLElement).tabIndex >= 0), 'the sync status is keyboard reachable')
    await paused.focus(); await f.page.keyboard.press('Enter')
    const details = f.page.getByRole('dialog', { name: '同步已暂停' })
    await details.getByText('当前浏览器不支持客户端事件连接', { exact: true }).waitFor()
    assert.equal(await paused.getAttribute('aria-expanded'), 'true')
    await f.page.keyboard.press('Escape')
    await details.waitFor({ state: 'hidden' })
    assert.equal(await paused.evaluate(node => node === document.activeElement), true, 'closing the details returns focus to the sync status')
    assert.equal(await paused.getAttribute('aria-expanded'), 'false')
    assert.equal(f.eventStreamCount(), 0)
    assert.equal(await f.page.evaluate(() => fetch('/api/local-state?lifecycle-probe=1').then(response => response.ok)), true)
  } finally { await f.close() }
})

caseTest('Shell releases HTTP1 event connections when a retained document pauses and reconnects without losing its editor', {
  category: 'unit', reason: 'Document lifecycle releases the WS subscription and restores authoritative reads under the same editor.', timeout: 30000,
}, async () => {
  const f = await fixture([{ id: 'lifecycle', version: '1', slots: [item('home', { hostPage: 'home', region: 'main' })] }])
  try {
    await trackEventTransport(f.page)
    const open = async (page: Page) => { await page.goto(`${f.origin}/#home`); await eventConnected(page) }
    await open(f.page)
    const editor = f.page.getByRole('textbox', { name: 'lifecycle:home draft' }); await editor.fill('retained document draft')
    await f.page.evaluate(() => { (window as any).retainedEditor = document.querySelector('textarea'); window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })) })
    await waitFor(() => f.eventStreamCount() === 0, Boolean, 'paused last document releases sources', 6000)
    const second = await f.page.context().newPage(); await open(second)
    await second.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    const third = await f.page.context().newPage(); await open(third)
    const result = await third.evaluate(async () => { const response = await fetch('/api/local-state?lifecycle-probe=1', { signal: AbortSignal.timeout(1000) }); return { ok: response.ok, value: await response.json() } })
    assert.deepEqual({ streams: f.eventStreamCount(), probes: f.probeCount(), result }, { streams: 2, probes: 1, result: { ok: true, value: { received: true } } })
    await third.close()
    f.control.plugins.push({ id: 'resumed', version: '1', slots: [item('new-page', { title: '恢复后可见的新页面' })] })
    await f.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))); await eventConnected(f.page)
    await f.page.getByRole('link', { name: '恢复后可见的新页面', exact: true }).waitFor()
    assert.equal(await editor.inputValue(), 'retained document draft'); assert.equal(await f.page.evaluate(() => (window as any).retainedEditor.isConnected), true)
    await f.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')) })
    await waitFor(() => f.eventStreamCount() === 0, Boolean, 'hidden document releases sources', 6000)
    await f.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')) }); await eventConnected(f.page)
    await f.page.evaluate(() => document.dispatchEvent(new Event('freeze'))); await waitFor(() => f.eventStreamCount() === 0, Boolean, 'frozen document releases sources', 6000)
    await f.page.evaluate(() => document.dispatchEvent(new Event('resume'))); await eventConnected(f.page)
    assert.equal(await editor.inputValue(), 'retained document draft')
  } finally { await f.close() }
})

const developmentRoute = 'extension/quality-plugin/content'
const developmentModule = '/development-ui/quality/ui.js'
const developmentSlots = [item('content')]
const developmentManifest = (module = developmentModule) => ({ previews: [{ id: 'quality-lab', title: '质量预览', entry: `#${developmentRoute}`, exit: '#home', routes: [developmentRoute], bundles: [{ id: 'quality-plugin', version: 'preview', uiApi: '2', module }] }] })
const developmentSource = `export const version='preview';export const uiApi='2';export default function(ctx,config){for(const item of ${JSON.stringify(developmentSlots)})config.register(item)};export function mount(container,context){window.previewMounts??=[];window.previewMounts.push({id:context.contributionId,route:location.hash});container.textContent='Explicit quality preview: '+context.preview;const draft=document.createElement('textarea');draft.setAttribute('aria-label','preview draft');draft.oninput=()=>context.setDirty(true);container.append(draft);return()=>container.replaceChildren()}`
const developmentAssets = () => new Map([
  ['/development-ui/previews.json', { type: 'application/json', body: JSON.stringify(developmentManifest()) }],
  [developmentModule, { type: 'text/javascript', body: developmentSource }],
])

caseTest('Declared development assets support unknown page owners, menu navigation and restoration without loading on normal startup', { category: 'unit', reason: 'Real Gateway and Shell mount an arbitrary independent page through external configuration; normal startup, declared entry/exit, history and installed module restoration use the production navigation host.', timeout: 60_000 }, async () => {
  const assets = developmentAssets()
  const f = await fixture([{ id: 'quality-plugin', version: 'installed', slots: developmentSlots }, { id: 'real-home', version: 'installed', slots: [item('home', { hostPage: 'home', region: 'main' })] }], assets)
  const requests: string[] = []
  f.page.on('request', request => { if (request.url().includes('/development-ui/')) requests.push(request.url()) })
  try {
    await f.open(developmentRoute)
    await f.page.getByText('quality-plugin:content@installed', { exact: true }).waitFor()
    assert.deepEqual(requests, [])
    await f.page.addInitScript(() => {
      const state = window as any; state.unrelatedPreviewContent = []
      new MutationObserver(() => {
        if (!location.search.includes('ui-preview=')) return
        for (const text of ['quality-plugin:content@installed', '客户端恢复', '工作台前置界面未提供'])
          if (document.body?.textContent?.includes(text) && !state.unrelatedPreviewContent.includes(text)) state.unrelatedPreviewContent.push(text)
      }).observe(document, { subtree: true, childList: true, characterData: true })
    })
    await f.page.goto(`${f.origin}/?ui-preview=quality-lab#${developmentRoute}`)
    await f.page.getByText('Explicit quality preview: true', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => ((window as any).mounts ?? []).includes('quality-plugin:content')), false)
    assert.deepEqual(await f.page.evaluate(() => (window as any).unrelatedPreviewContent), [])
    await f.page.getByRole('button', { name: '系统菜单', exact: true }).click()
    await f.page.getByRole('link', { name: '退出预览', exact: true }).click()
    await f.page.getByText('real-home:home@installed', { exact: true }).waitFor()
    assert.equal(await f.page.getByText('Explicit quality preview: true', { exact: true }).count(), 0)
    await f.page.getByRole('button', { name: '系统菜单', exact: true }).click()
    await f.page.getByRole('link', { name: '质量预览', exact: true }).click()
    await f.page.getByText('Explicit quality preview: true', { exact: true }).waitFor()
    await f.page.goBack()
    await f.page.getByText('real-home:home@installed', { exact: true }).waitFor()
    await f.page.goForward()
    await f.page.getByText('Explicit quality preview: true', { exact: true }).waitFor()
    await f.open(developmentRoute)
    await f.page.getByText('quality-plugin:content@installed', { exact: true }).waitFor()
    assert.equal((await f.page.request.get(`${f.origin}${developmentModule}`, { headers: { origin: 'https://foreign.invalid' } })).status(), 403)
    assert.equal((await f.page.request.post(`${f.origin}${developmentModule}`)).status(), 404)
  } finally { await f.close() }
})

caseTest('Leaving while a development import is pending commits only the final installed route', { category: 'unit', reason: 'The production navigation host changes destination while import is suspended; completion cannot briefly mount preview or installed content belonging to a departed route.', timeout: 60_000 }, async () => {
  const assets = developmentAssets()
  assets.set(developmentModule, { type: 'text/javascript', body: `await new Promise(resolve=>{window.releasePreview=resolve;window.previewWaiting=true});${developmentSource}\nwindow.previewFinished=true` })
  const f = await fixture([{ id: 'quality-plugin', version: 'installed', slots: developmentSlots }, { id: 'real-home', version: 'installed', slots: [item('home', { hostPage: 'home', region: 'main' })] }], assets)
  try {
    await f.page.goto(`${f.origin}/?ui-preview=quality-lab#home`)
    await f.page.getByText('real-home:home@installed', { exact: true }).waitFor()
    await go(f.page, developmentRoute)
    await f.page.waitForFunction(() => (window as any).previewWaiting)
    assert.equal(await f.page.getByText('quality-plugin:content@installed', { exact: true }).count(), 0)
    const restoration = await observeBrowserReads(f.page, { path: '/api/bundles/contributions' })
    await go(f.page, 'home')
    await f.page.evaluate(() => (window as any).releasePreview())
    await restoration()
    await f.page.waitForFunction(() => (window as any).previewFinished)
    await f.page.getByText('real-home:home@installed', { exact: true }).waitFor()
    assert.equal(await f.page.getByText('Explicit quality preview: true', { exact: true }).count(), 0)
    assert.equal(await f.page.evaluate(() => ((window as any).mounts ?? []).includes('quality-plugin:content')), false)
    assert.deepEqual(await f.page.evaluate(() => (window as any).previewMounts ?? []), [])
    await go(f.page, developmentRoute)
    await f.page.getByText('Explicit quality preview: true', { exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('Development resource failure stays explicit and retry reexecutes the repaired module at the same asset path', { category: 'unit', reason: 'A wrong module version cannot substitute installed content; an explicit retry bypasses the browser module failure cache and mounts the corrected declaration.', timeout: 60_000 }, async () => {
  const assets = developmentAssets()
  assets.set(developmentModule, { type: 'text/javascript', body: "export const version='wrong';export const uiApi='2'" })
  const f = await fixture([{ id: 'quality-plugin', version: 'installed', slots: developmentSlots }], assets)
  try {
    await f.page.goto(`${f.origin}/?ui-preview=quality-lab#${developmentRoute}`)
    await f.page.getByText(/quality-plugin.*UI version mismatch/).waitFor()
    assert.equal(await f.page.getByText('quality-plugin:content@installed', { exact: true }).count(), 0)
    assets.set(developmentModule, { type: 'text/javascript', body: developmentSource })
    const retried = f.page.waitForRequest(request => request.url().includes(`${developmentModule}?development-retry=`))
    await f.page.getByRole('button', { name: '重新尝试', exact: true }).click()
    await retried
    await f.page.getByText('Explicit quality preview: true', { exact: true }).waitFor()
    assert.equal(await f.page.getByText(/UI version mismatch/).count(), 0)
  } finally { await f.close() }
})

caseTest('Development configuration failures preserve drafts, stay separate from Core recovery and require confirmation before retry', { category: 'unit', reason: 'A mounted preview receives an invalid manifest during refresh; resource errors stay explicit without a false Core notice, and retry cannot discard an editor without the existing dirty confirmation.', timeout: 60_000 }, async () => {
  const assets = developmentAssets()
  const f = await fixture([{ id: 'quality-plugin', version: 'installed', slots: developmentSlots }], assets)
  try {
    await f.page.goto(`${f.origin}/?ui-preview=quality-lab#${developmentRoute}`)
    await f.page.getByText('Explicit quality preview: true', { exact: true }).waitFor()
    const draft = f.page.getByRole('textbox', { name: 'preview draft', exact: true })
    await draft.fill('keep this preview draft')
    assets.set('/development-ui/previews.json', { type: 'application/json', body: JSON.stringify({ previews: [] }) })
    await f.refresh()
    await f.page.getByText('开发预览声明格式错误', { exact: true }).waitFor()
    assert.equal(await draft.inputValue(), 'keep this preview draft')
    assert.equal(await f.page.getByRole('heading', { name: '客户端恢复', exact: true }).count(), 0)
    assert.equal(await f.page.getByText('真实客户端服务未连接 · 查看恢复状态', { exact: true }).count(), 0)
    assets.set('/development-ui/previews.json', developmentAssets().get('/development-ui/previews.json')!)
    await f.page.getByRole('button', { name: '重新尝试', exact: true }).click()
    await f.page.getByRole('button', { name: '继续编辑', exact: true }).click()
    assert.equal(await draft.inputValue(), 'keep this preview draft')
    assert.equal(await f.page.evaluate(() => (window as any).previewMounts.length), 1)
    await f.page.getByRole('button', { name: '重新尝试', exact: true }).click()
    await f.page.getByRole('button', { name: '放弃并离开', exact: true }).click()
    await f.page.waitForFunction(() => (window as any).previewMounts.length === 2)
    assert.equal(await draft.inputValue(), '')
    assert.equal(await f.page.getByText('开发预览声明格式错误', { exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('Unconfigured and invalid development declarations fail before importing UI and retain retry and base recovery entries', { category: 'unit', reason: 'Explicit preview selection never activates through a missing or malformed source manifest, and cannot block the independent recovery surface.', timeout: 60_000 }, async () => {
  const assets = new Map<string, { type: string; body: string }>()
  const f = await fixture([{ id: 'quality-plugin', version: 'installed', slots: developmentSlots }], assets)
  const imports: string[] = []
  f.page.on('request', request => { if (request.url().includes(developmentModule)) imports.push(request.url()) })
  try {
    await f.page.goto(`${f.origin}/?ui-preview=quality-lab#${developmentRoute}`)
    await f.page.getByText('开发预览配置读取失败 (404)', { exact: true }).waitFor()
    assert.equal(await f.page.getByText('quality-plugin:content@installed', { exact: true }).count(), 0)
    assets.set('/development-ui/previews.json', { type: 'application/json', body: JSON.stringify(developmentManifest('https://foreign.invalid/ui.js')) })
    await f.page.getByRole('button', { name: '重新尝试', exact: true }).click()
    await f.page.getByText('开发预览 UI 资源必须由本机 development-ui 提供', { exact: true }).waitFor()
    assert.deepEqual(imports, [])
    for (const [path, asset] of developmentAssets()) assets.set(path, asset)
    await f.page.getByRole('button', { name: '重新尝试', exact: true }).click()
    await f.page.getByText('Explicit quality preview: true', { exact: true }).waitFor()
    await f.page.goto(`${f.origin}/?ui-preview=undeclared&recovery=1#home`)
    await f.page.getByRole('heading', { name: '客户端恢复', exact: true }).waitFor()
    await f.page.getByRole('button', { name: '重启 Core' }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: /准备最新基础组件|确认升级基础组件/ }).count(), 0)
    assert.equal(await f.page.getByText('开发预览未声明：undeclared', { exact: true }).count(), 0)
    await f.page.getByRole('link', { name: '返回工作台', exact: true }).click()
    await f.page.locator('.framework-sidebar').waitFor()
  } finally { await f.close() }
})
async function assertPageNavigation(page: Page, title: string) {
  await page.getByRole('main', { name: title, exact: true }).waitFor()
  assert.equal(await page.getByRole('main', { name: title, exact: true }).count(), 1)
  assert.equal((await page.locator('.shell-page-name').innerText()).split(' / ').includes(title), true)
  assert.equal(await page.locator('.page-header').count(), 0, 'a page name alone must not leave an empty content header')
}

caseTest('host layout does not assign shell main or header spacing to plugin semantic elements', { category: 'unit', reason: 'Formal Shell and its actual CSS are served by the production Gateway; unknown contributions retain neutral semantic elements across representative host routes, both themes and narrow screens.', timeout: 60_000 }, async () => {
  const routes = ['home', 'projects', 'team-settings', 'account', 'agent', 'connections'] as const;
  const f = await fixture([{ id: 'semantic-layout', version: '1', semanticLayout: true, slots: routes.map(route => item('semantic-' + route, { hostPage: route, region: 'main' })) }]);
  try {
    for (const width of [1280, 390]) {
      await f.page.setViewportSize({ width, height: 900 });
      for (const route of routes) {
        await f.open(route); await f.page.locator('[data-plugin-semantic="main"]').waitFor();
        for (const theme of ['light', 'dark']) {
          await f.page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
          const result = await f.page.evaluate(() => {
            const main = document.querySelector('[data-plugin-semantic="main"]')!, header = document.querySelector('[data-plugin-semantic="header"]')!, shell = document.querySelector('.framework-main')!;
            const style = getComputedStyle(main), heading = getComputedStyle(header), host = getComputedStyle(shell);
            return { count: document.querySelectorAll('[data-plugin-semantic="main"]').length, main: [style.marginTop, style.marginBottom, style.paddingLeft, style.paddingRight, style.flexGrow], header: heading.marginBottom, host: [host.marginTop, host.marginBottom, host.paddingLeft, host.paddingRight], overflow: document.documentElement.scrollWidth > innerWidth };
          });
          assert.equal(result.count, 1, `${route} ${width} ${theme}`);
          assert.deepEqual(result.main, ['0px', '0px', '0px', '0px', '0']);
          assert.equal(result.header, '0px');
          assert.deepEqual(result.host, ['0px', '0px', '0px', '0px']);
          assert.equal(result.overflow, false);
        }
      }
    }
  } finally { await f.close(); }
})

caseTest('Shell navigation resizes by pointer and keyboard while preserving content, collapse and narrow layouts', { category: 'unit', reason: 'Real Shell in Chromium verifies sidebar geometry and pointer capture against controlled Core APIs.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'editor', version: '1', slots: [item('draft', { hostPage: 'work' })] }])
  try {
    await f.open('work')
    const sidebar = f.page.locator('.framework-sidebar')
    const handle = f.page.getByRole('separator', { name: '调整导航宽度' })
    const width = async () => (await sidebar.boundingBox())!.width
    const dragBy = async (delta: number) => {
      const box = (await handle.boundingBox())!
      const startX = box.x + box.width / 2
      await f.page.mouse.move(startX, box.y + 100)
      await f.page.mouse.down()
      await f.page.mouse.move(startX + delta, box.y + 100, { steps: 5 })
      await f.page.mouse.up()
    }
    await f.page.getByLabel('editor:draft draft').fill('unsaved text')
    const mountsBefore = await f.page.evaluate(() => (window as any).mounts.length)
    assert.equal(await width(), 160)
    const toggleBefore = (await f.page.getByRole('button', { name: '收起导航', exact: true }).boundingBox())!
    await dragBy(100)
    assert.equal(await width(), 260)
    assert.equal((await f.page.locator('.framework-main').boundingBox())!.x, 260)
    const toggleBox = (await f.page.getByRole('button', { name: '收起导航', exact: true }).boundingBox())!
    assert.equal(toggleBox.x, toggleBefore.x, 'the unified application bar stays stable while the sidebar resizes')
    assert.equal(await f.page.getByLabel('editor:draft draft').inputValue(), 'unsaved text')
    assert.equal(await f.page.evaluate(() => (window as any).mounts.length), mountsBefore)
    await f.page.mouse.move(800, 100)
    assert.equal(await width(), 260, 'released pointer must stop resizing')
    await dragBy(1000)
    assert.equal(await width(), 480)
    await dragBy(-1000)
    assert.equal(await width(), 140)
    await handle.focus()
    await handle.press('ArrowRight')
    assert.equal(await width(), 150)
    await handle.press('ArrowLeft')
    assert.equal(await width(), 140)
    await handle.press('End')
    assert.equal(await width(), 480)
    await handle.press('Home')
    assert.equal(await width(), 140)
    await handle.dblclick()
    assert.equal(await width(), 160)
    await handle.press('ArrowRight')
    await f.page.getByRole('button', { name: '折叠个人空间', exact: true }).click()
    assert.equal(await f.page.getByRole('link', { name: 'Agent 管理', exact: true }).count(), 0)
    await f.page.getByRole('button', { name: '收起导航', exact: true }).click()
    assert.equal(await width(), 72)
    assert.equal(await handle.count(), 0)
    assert.equal(await sidebar.locator('.nav-group').count(), 0, 'collapsed navigation has no group buttons or placeholder rows')
    await f.page.getByRole('link', { name: 'Agent 管理', exact: true }).waitFor({ state: 'visible' })
    const sessions = f.page.getByRole('link', { name: '会话管理', exact: true })
    await sessions.hover()
    await f.page.getByRole('tooltip').filter({ hasText: '会话管理' }).waitFor()
    const iconNames = await Promise.all(['Agent 管理', '会话管理', '团队设置', '企业连接', '资源广场', 'Teams 扩展'].map(name => f.page.getByRole('link', { name, exact: true }).locator('svg').getAttribute('data-icon')))
    assert.equal(new Set(iconNames).size, iconNames.length, 'visible navigation concepts have distinct semantic icons')
    await f.page.getByRole('button', { name: '展开导航', exact: true }).click()
    assert.equal(await width(), 170)
    assert.equal(await f.page.getByRole('button', { name: '折叠个人空间', exact: true }).getAttribute('aria-expanded'), 'false')
    assert.equal(await f.page.getByRole('link', { name: 'Agent 管理', exact: true }).count(), 0, 'expanding restores the saved group preference')
    await f.page.getByRole('button', { name: '折叠个人空间', exact: true }).click()
    await f.page.getByRole('button', { name: 'editor:draft save', exact: true }).click()
    await go(f.page, 'home')
    await f.page.getByRole('main', { name: '工作台', exact: true }).waitFor()
    assert.equal(await width(), 170, 'route changes retain the chosen width')
    await f.page.setViewportSize({ width: 760, height: 800 })
    assert.equal(await width(), 72)
    assert.equal(await handle.isVisible(), false)
    await f.page.setViewportSize({ width: 1280, height: 800 })
    assert.equal(await width(), 170)
    assert.equal(await handle.getAttribute('aria-valuenow'), '170')
  } finally { await f.close() }
})

caseTest('Shared resource hosts mount real Agent contributions while Teams extensions retain a separate tabbed entry', { category: 'unit', reason: 'Formal Shell and Gateway in Chromium load the real Agent resource UI against controlled APIs to verify navigation and mount ownership; no business deployment is simulated.', timeout: 60_000 }, async () => {
  const resources = JSON.parse(await readFile('business/domain/agent-resources/manifest.json', 'utf8')).client
  const f = await fixture([
    { id: 'agent-resources', version: '1', uiApi: resources.uiApi, uiExtensions: resources.uiExtensions, declaredSlots: resources.contributions, slots: [], source: 'business/domain/agent-resources/src/client/ui/index.ts' },
    { id: 'independent', version: '1', slots: [item('page', { title: '独立测试页' })] },
  ])
  try {
    await f.open('subscriptions')
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    const sharedToggle = navigation.getByRole('button', { name: '折叠共享能力', exact: true })
    const shared = sharedToggle.locator('..')
    const custom = navigation.getByRole('button', { name: '折叠自定义', exact: true }).locator('..')
    const extensionEntry = navigation.getByRole('link', { name: 'Teams 扩展', exact: true })
    const cases = [
      { route: 'subscriptions', title: '我的资源', contribution: 'agent-resource-local', action: 'local.page', empty: '还没有资源' },
      { route: 'resources', title: '资源广场', contribution: 'agent-resource-market', action: 'catalog.page', empty: null },
      { route: 'publications', title: '我的发布', contribution: 'agent-resource-published', action: 'publication.page', empty: '还没有发布的资源' },
    ]
    await Promise.all([...cases.map(current => current.title), '独立测试页'].map(title => navigation.getByRole('link', { name: title, exact: true }).waitFor()))
    assert.deepEqual(await shared.getByRole('link').allTextContents(), cases.map(item => item.title))
    assert.deepEqual(await custom.getByRole('link').allTextContents(), ['独立测试页'])
    assert.equal(await extensionEntry.count(), 1)
    assert.equal(await shared.getByRole('link', { name: 'Teams 扩展', exact: true }).count(), 0)
    assert.equal(await custom.getByRole('link', { name: 'Teams 扩展', exact: true }).count(), 0)
    assert.equal(await navigation.getByRole('button', { name: /折叠Teams/ }).count(), 0, 'Teams extensions are one independent entry, not another navigation group')
    for (const current of cases) {
      const entry = shared.getByRole('link', { name: current.title, exact: true })
      await entry.click()
      if (current.route === 'subscriptions') {
        await f.page.getByRole('tab', { name: '本地发现', exact: true, selected: true }).waitFor()
        await f.page.getByRole('tab', { name: '已添加', exact: true }).click()
      }
      if (current.empty) await f.page.getByRole('heading', { name: current.empty, exact: true }).waitFor()
      else {
        await f.page.locator('[data-results][data-empty="true"]:empty').waitFor({ state: 'attached' })
        assert.equal(await f.page.getByRole('searchbox', { name: '搜索资源', exact: true }).isVisible(), true)
      }
      assert.equal(new URL(f.page.url()).hash, `#${current.route}`)
      assert.deepEqual(await mounted(f.page), [`agent-resources:${current.contribution}`])
      await assertPageNavigation(f.page, current.title)
      assert.equal(await entry.getAttribute('aria-current'), 'page')
      assert.deepEqual(await f.page.getByRole('tab').allTextContents(), current.route === 'subscriptions' ? ['已添加', '本地发现'] : [], 'shared resources do not have a Teams plugin tab')
      assert.equal(await f.page.locator('.plugin-market').count(), 0)
      assert.equal(f.control.resourceCalls.includes(current.action), true)
      await sharedToggle.click()
      assert.equal(await sharedToggle.getAttribute('aria-expanded'), 'false')
      assert.equal(await shared.getByRole('link').count(), 0)
      assert.equal(await extensionEntry.isVisible(), true)
      await assertPageNavigation(f.page, current.title)
      assert.deepEqual(await mounted(f.page), [`agent-resources:${current.contribution}`])
      await sharedToggle.click()
      assert.equal(await entry.getAttribute('aria-current'), 'page')
    }
    assert.deepEqual(f.control.marketCalls, [], 'visiting shared resource hosts must not load the npm market')
    await extensionEntry.click()
    await f.page.locator('.plugin-market').waitFor()
    assert.equal(new URL(f.page.url()).hash, '#extensions')
    assert.equal(await f.page.getByRole('tab', { name: '扩展市场', exact: true }).getAttribute('aria-selected'), 'true')
    assert.deepEqual(await f.page.getByRole('tab').allTextContents(), ['扩展市场', '我的扩展', '扩展发布'])
    for (const current of [{ title: '我的扩展', route: '#extensions?tab=mine' }, { title: '扩展发布', route: '#extensions?tab=publish' }, { title: '扩展市场', route: '#extensions' }]) {
      await f.page.getByRole('tab', { name: current.title, exact: true }).click()
      await f.page.waitForFunction(hash => location.hash === hash, current.route)
      await assertPageNavigation(f.page, 'Teams 扩展')
      assert.equal(await extensionEntry.getAttribute('aria-current'), 'page')
      assert.equal(await shared.locator('[aria-current="page"]').count(), 0)
      assert.deepEqual(await mounted(f.page), [], 'Agent resources must be unmounted in every Teams extension tab')
      await f.page.reload()
      await f.page.getByRole('tab', { name: current.title, exact: true, selected: true }).waitFor()
      await assertPageNavigation(f.page, 'Teams 扩展')
      assert.equal(await extensionEntry.getAttribute('aria-current'), 'page')
      assert.deepEqual(await mounted(f.page), [])
    }
    await go(f.page, 'extensions?tab=unknown')
    await f.page.getByText('Teams 扩展页签不存在。', { exact: true }).waitFor()
    assert.equal(await f.page.locator('.plugin-market').count(), 0)
    await assertPageNavigation(f.page, 'Teams 扩展')
    assert.equal(await extensionEntry.getAttribute('aria-current'), 'page')
    await custom.getByRole('link', { name: '独立测试页', exact: true }).click()
    await f.page.getByText('independent:page@1', { exact: true }).waitFor()
    assert.deepEqual(await mounted(f.page), ['independent:page'])
    assert.equal(await f.page.locator('.plugin-market').count(), 0)
  } finally { await f.close() }
})

caseTest('Shared resource hosts explicitly wait for an unavailable Agent plugin without substituting the npm market', { category: 'unit', reason: 'Formal Shell and Gateway in Chromium verify the absent contribution state and separate Teams extension navigation using controlled Core APIs.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'independent', version: '1', slots: [item('page', { title: '独立测试页' })] }])
  try {
    await f.open('extension/independent/page')
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    for (const title of ['我的资源', '资源广场', '我的发布']) {
      const entry = navigation.getByRole('link', { name: title, exact: true })
      await entry.click()
      await f.page.getByRole('status', { name: `${title}能力状态` }).waitFor()
      await assertPageNavigation(f.page, title)
      assert.equal(await entry.getAttribute('aria-current'), 'page')
      assert.deepEqual(await mounted(f.page), [])
      assert.equal(await f.page.locator('.plugin-market').count(), 0)
      assert.equal(await f.page.getByRole('tab').count(), 0)
    }
    assert.deepEqual(f.control.marketCalls, [])
    await navigation.getByRole('link', { name: 'Teams 扩展', exact: true }).click()
    await f.page.locator('.plugin-market').waitFor()
    assert.equal(await f.page.locator('.capability-state').count(), 0)
    await assertPageNavigation(f.page, 'Teams 扩展')
  } finally { await f.close() }
})

caseTest('Plugin-only navigation updates preserve framework pages and atomically rename regroup add and withdraw pages', { category: 'unit', reason: 'A fixed real Shell and Gateway in Chromium consume only versioned plugin changes, proving generic navigation and editor lifecycle behavior without rebuilding the framework.', timeout: 60_000 }, async () => {
  const original = item('delivery', { title: '交付看板初版', groupId: 'team', order: -100 })
  const f = await fixture([{ id: 'unlisted-business', version: '1', uiApi: '5', slots: [original] }])
  try {
    await f.open('extension/unlisted-business/delivery')
    await f.page.getByText('unlisted-business:delivery@1', { exact: true }).waitFor()
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    const group = (name: string) => navigation.getByRole('button', { name: `折叠${name}`, exact: true }).locator('..')
    const fixedTeam = ['项目', '洞察', '团队设置', '企业连接']
    const fixedShared = ['我的资源', '资源广场', '我的发布']
    assert.deepEqual(await group('团队空间').getByRole('link').allTextContents(), [...fixedTeam, '交付看板初版'])
    assert.deepEqual(await group('共享能力').getByRole('link').allTextContents(), fixedShared)
    await assertLocatorInnerText(f.page.locator('.shell-page-name'), '交付看板初版')
    await f.page.getByLabel('unlisted-business:delivery draft').fill('unsaved plugin draft')
    f.control.plugins = [{ id: 'unlisted-business', version: '2', uiApi: '5', slots: [
      { ...original, title: '交付资源新版', groupId: 'shared', order: -1000 },
      item('audit', { title: '审计记录', groupId: 'team', order: 9 }),
    ] }]
    await f.refresh()
    await f.page.getByText('插件界面有更新，请先保存编辑内容', { exact: true }).waitFor()
    assert.equal(await f.page.getByLabel('unlisted-business:delivery draft').inputValue(), 'unsaved plugin draft')
    assert.deepEqual(await group('团队空间').getByRole('link').allTextContents(), [...fixedTeam, '交付看板初版'])
    assert.deepEqual(await group('共享能力').getByRole('link').allTextContents(), fixedShared)
    await f.page.getByRole('button', { name: 'unlisted-business:delivery save', exact: true }).click()
    await f.refresh()
    await f.page.getByText('unlisted-business:delivery@2', { exact: true }).waitFor()
    assert.equal(new URL(f.page.url()).hash, '#extension/unlisted-business/delivery', 'moving a page preserves its bookmark')
    assert.deepEqual(await group('团队空间').getByRole('link').allTextContents(), [...fixedTeam, '审计记录'])
    assert.deepEqual(await group('共享能力').getByRole('link').allTextContents(), [...fixedShared, '交付资源新版'])
    await assertPageNavigation(f.page, '交付资源新版')
    await assertLocatorInnerText(f.page.locator('.shell-page-name'), '交付资源新版')
    await f.page.getByRole('button', { name: '打开页面搜索' }).click()
    const search = f.page.getByRole('combobox')
    await search.fill('审计记录'); await search.press('Enter')
    await f.page.getByText('unlisted-business:audit@2', { exact: true }).waitFor()
    f.control.plugins = [{ ...f.control.plugins[0], version: '3', slots: [f.control.plugins[0].slots[0]] }]
    await f.refresh()
    await f.page.getByText('页面不存在或扩展不可用', { exact: true }).waitFor()
    assert.equal(await navigation.getByRole('link', { name: '审计记录', exact: true }).count(), 0)
    await f.page.getByRole('button', { name: '打开页面搜索' }).click()
    await search.fill('审计记录'); await search.press('Enter')
    assert.equal(new URL(f.page.url()).hash, '#extension/unlisted-business/audit')
    await search.fill('')
    await go(f.page, 'extension/unlisted-business/delivery')
    await f.page.getByText('unlisted-business:delivery@3', { exact: true }).waitFor()
    f.control.plugins = []; await f.refresh()
    await f.page.getByText('页面不存在或扩展不可用', { exact: true }).waitFor()
    assert.deepEqual(await group('团队空间').getByRole('link').allTextContents(), fixedTeam)
    assert.deepEqual(await group('共享能力').getByRole('link').allTextContents(), fixedShared)
    assert.equal(await navigation.getByRole('link', { name: 'Teams 扩展', exact: true }).count(), 1)
    assert.equal(await navigation.getByRole('button', { name: /折叠Teams/ }).count(), 0)
    assert.equal(await f.page.evaluate(() => { (window as any).signals = 0; dispatchEvent(new Event('probe')); return (window as any).signals }), 0)
  } finally { await f.close() }
})

caseTest('UI API 5 rejects undeclared navigation and leaves the active plugin and healthy siblings intact', { category: 'unit', reason: 'The real browser loader validates API admission and manifest/runtime agreement before publishing candidate navigation.', timeout: 60_000 }, async () => {
  const stable = item('page', { title: '稳定插件页', groupId: 'personal' })
  const f = await fixture([{ id: 'owner', version: '1', uiApi: '5', slots: [stable] }, { id: 'sibling', version: '1', slots: [item('other', { title: '健康插件页' })] }])
  try {
    await f.open('extension/owner/page')
    await f.page.getByText('owner:page@1', { exact: true }).waitFor()
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    for (const candidate of [
      { version: '2', uiApi: '5', declaredSlots: [stable], slots: [{ ...stable, groupId: 'team' as const }] },
      { version: '3', uiApi: '5', slots: [{ ...stable, groupId: 'extensions' } as unknown as SlotContribution] },
      { version: '4', uiApi: '4', slots: [stable] },
      { version: '5', uiApi: '5', slots: [{ ...stable, hostPage: 'resources' }] },
    ]) {
      f.control.plugins[0] = { id: 'owner', ...candidate }
      await f.refresh()
      await f.page.getByText('扩展同步未完成', { exact: true }).waitFor()
      assert.equal(await f.page.getByText('owner:page@1', { exact: true }).count(), 1)
      assert.equal(await navigation.getByRole('link', { name: '稳定插件页', exact: true }).count(), 1)
      assert.equal(await navigation.getByRole('link', { name: '健康插件页', exact: true }).count(), 1)
      await f.page.getByRole('button', { name: '关闭提示', exact: true }).click()
      await f.page.getByText('扩展同步未完成', { exact: true }).waitFor({ state: 'hidden' })
    }
    f.control.plugins[0] = { id: 'owner', version: '6', uiApi: '5', declaredSlots: [{ ...stable, when: { device: 'local', team: 'required' } }], slots: [{ when: { team: 'required', device: 'local' }, ...stable }] }
    await f.refresh()
    await f.page.getByText('页面不存在或扩展不可用', { exact: true }).waitFor()
    await go(f.page, 'extension/owner/page?team=owner')
    await f.page.getByText('owner:page@6', { exact: true }).waitFor()
    assert.equal(await f.page.getByText('扩展同步未完成', { exact: true }).count(), 0, 'object property order is not part of declaration identity')
  } finally { await f.close() }
})

caseTest('External grouped pages share navigation visibility and retire old iframe Bridge sessions on plugin-only updates', { category: 'unit', reason: 'A fixed real Shell/Gateway in Chromium renders controlled H5 and MiniApp content and delayed Bridge responses through production adapters.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'native', version: '1', uiApi: '5', slots: [item('page', { title: 'Native 团队页', groupId: 'team', order: -30, when: { team: 'required' } })] }])
  const external = (type: 'h5' | 'miniapp', title: string, order: number): ManagedExtension => ({
    id: `external-${type}`, name: title, version: '1', type: 'feature', extensionType: type,
    publisher: 'Fixture', source: 'https://fixture.invalid/manifest.json', permissions: ['client.state.read'], enabled: true, health: 'healthy',
    uiApi: '5', entry: f.externalEntry(`external-${type}`),
    contributions: { pages: [{ id: 'page', title, path: 'index.html', groupId: 'team', order, when: { team: 'required' } }] },
  })
  f.control.extensions = [external('h5', 'H5 团队页', -20), external('miniapp', 'MiniApp 团队页', -10)]
  try {
    await f.open('extension/native/page?team=owner&project=p')
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    await navigation.getByRole('link', { name: 'H5 团队页', exact: true }).click()
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'external-h5@1', exact: true }).waitFor()
    assert.equal(new URL(f.page.url()).hash, '#extension/external-h5/page')
    await navigation.getByRole('link', { name: 'Native 团队页', exact: true }).click()
    await f.page.getByText('native:page@1', { exact: true }).waitFor()
    assert.equal(new URL(f.page.url()).hash, '#extension/native/page')
    await f.page.getByRole('button', { name: '打开页面搜索' }).click()
    await f.page.getByRole('combobox').fill('MiniApp 团队页'); await f.page.getByRole('combobox').press('Enter')
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'external-miniapp@1', exact: true }).waitFor()
    assert.equal(new URL(f.page.url()).hash, '#extension/external-miniapp/page')
    await go(f.page, 'extension/external-h5/page?team=&project=')
    await f.page.getByText('页面不存在或扩展不可用', { exact: true }).waitFor()
    assert.equal(await f.page.locator('iframe').count(), 0)
    await go(f.page, 'custom:external-h5')
    await f.page.getByText('当前上下文不可访问该扩展页面。', { exact: true }).waitFor()
    assert.equal(await f.page.locator('iframe').count(), 0, 'retained direct routes cannot bypass visibility')
    await go(f.page, 'extension/external-h5/page?team=owner')
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'external-h5@1', exact: true }).waitFor()
    const team = navigation.getByRole('button', { name: '折叠团队空间', exact: true }).locator('..')
    assert.deepEqual((await team.getByRole('link').allTextContents()).slice(-3), ['Native 团队页', 'H5 团队页', 'MiniApp 团队页'])
    f.control.delayBridge = true
    const oldFrame = await f.page.locator('iframe').elementHandle().then(element => element!.contentFrame())
    await oldFrame!.evaluate(() => parent.postMessage({ protocol: 'icode-teams', version: 1, id: 'probe', method: 'client.state.read' }, '*'))
    await waitFor(() => f.control.bridgeResponses.length, count => count === 1, 'old iframe Bridge request reached the host', 6000)
    f.control.extensions[0] = { ...f.control.extensions[0], version: '2', contributions: { pages: [{ id: 'page', title: 'H5 个人页新版', groupId: 'personal', path: 'index.html', order: -99 }] } }
    await f.refresh()
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'external-h5@2', exact: true }).waitFor()
    await assertLocatorInnerText(f.page.locator('.shell-page-name'), 'H5 个人页新版')
    assert.equal(await team.getByRole('link', { name: 'H5 团队页', exact: true }).count(), 0)
    assert.equal(await navigation.getByRole('button', { name: '折叠个人空间', exact: true }).locator('..').getByRole('link', { name: 'H5 个人页新版', exact: true }).count(), 1)
    assert.equal(oldFrame!.isDetached(), true)
    f.control.bridgeResponses[0].writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ response: { id: 'probe', result: 'stale' } }))
    const currentFrame = await f.page.locator('iframe').elementHandle().then(element => element!.contentFrame())
    f.control.delayBridge = false
    await currentFrame!.evaluate(() => parent.postMessage({ protocol: 'icode-teams', version: 1, id: 'probe', method: 'client.state.read' }, '*'))
    await currentFrame!.waitForFunction(() => (window as any).bridgeResults.some((value: any) => value.result === 'current'))
    assert.equal(await currentFrame!.evaluate(() => (window as any).bridgeResults.some((value: any) => value.result === 'stale')), false)
    await go(f.page, 'extension/external-miniapp/page?team=owner')
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'external-miniapp@1', exact: true }).waitFor()
    assert.equal(await f.page.locator('iframe').getAttribute('sandbox'), 'allow-scripts')
    f.control.extensions[1] = { ...f.control.extensions[1], enabled: false }
    await f.refresh()
    await f.page.getByText('页面不存在或扩展不可用', { exact: true }).waitFor()
    assert.equal(await f.page.locator('iframe').count(), 0)
    assert.equal(await navigation.getByRole('link', { name: 'MiniApp 团队页', exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('Cross-runtime navigation replacement waits for edits and isolates conflicting routes without hiding healthy pages', { category: 'unit', reason: 'The real Shell consumes asynchronous Native and external inventories to exercise update admission and collision handling at the rendering boundary.', timeout: 60_000 }, async () => {
  const native = { id: 'changing-runtime', version: '1', uiApi: '5', slots: [item('page', { title: 'Native 原页面', groupId: 'team' })] }
  const f = await fixture([native, { id: 'healthy', version: '1', slots: [item('page', { title: '健康页面' })] }])
  try {
    await f.open('extension/changing-runtime/page')
    await f.page.getByText('changing-runtime:page@1', { exact: true }).waitFor()
    await f.page.getByLabel('changing-runtime:page draft').fill('keep across runtime replacement')
    f.control.plugins = f.control.plugins.filter(plugin => plugin.id !== native.id)
    f.control.extensions = [{ id: native.id, name: 'H5 替换页面', version: '2', type: 'feature', extensionType: 'h5',
      publisher: 'Fixture', source: 'https://fixture.invalid/manifest.json', permissions: [], enabled: true, health: 'healthy',
      uiApi: '5', entry: f.externalEntry(native.id), contributions: { pages: [{ id: 'page', title: 'H5 替换页面', groupId: 'shared' }] },
    }]
    await f.refresh()
    await f.page.getByText(/外部页面等待当前编辑完成并刷新/).waitFor()
    assert.equal(await f.page.getByLabel('changing-runtime:page draft').inputValue(), 'keep across runtime replacement')
    assert.equal(await f.page.locator('iframe').count(), 0)
    await f.page.getByRole('button', { name: 'changing-runtime:page save', exact: true }).click()
    await f.refresh()
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'changing-runtime@2', exact: true }).waitFor()
    await assertLocatorInnerText(f.page.locator('.shell-page-name'), 'H5 替换页面')
    f.control.plugins = [{ ...native, version: '3' }, ...f.control.plugins]
    await f.refresh()
    await f.page.getByText('扩展同步未完成', { exact: true }).waitFor()
    await f.page.getByText('页面不存在或扩展不可用', { exact: true }).waitFor()
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    assert.equal(await navigation.getByRole('link', { name: 'Native 原页面', exact: true }).count(), 0)
    assert.equal(await navigation.getByRole('link', { name: 'H5 替换页面', exact: true }).count(), 0)
    assert.equal(await navigation.getByRole('link', { name: '我的资源', exact: true }).count(), 1)
    await navigation.getByRole('link', { name: '健康页面', exact: true }).click()
    await f.page.getByText('healthy:page@1', { exact: true }).waitFor()
    f.control.extensions = []; await f.refresh()
    await navigation.getByRole('link', { name: 'Native 原页面', exact: true }).click()
    await f.page.getByText('changing-runtime:page@3', { exact: true }).waitFor()
    assert.equal(await f.page.getByText('扩展同步未完成', { exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('Retained external routes reject stale inventories and invalid grouped declarations', { category: 'unit', reason: 'A controlled out-of-order inventory reaches the actual Shell and external manager in Chromium, verifying that a retired iframe cannot be reopened by an older response.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'healthy', version: '1', slots: [item('page')] }])
  f.control.extensions = [{ id: 'retained-h5', name: '保留入口', version: '1', type: 'feature', extensionType: 'h5', publisher: 'Fixture', source: 'https://fixture.invalid/manifest.json', permissions: [], enabled: true, health: 'healthy', uiApi: '5', entry: f.externalEntry('retained-h5'), contributions: { pages: [{ id: 'page', title: '保留入口', groupId: 'personal' }] } }]
  try {
    await f.open('custom:retained-h5')
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'retained-h5@1', exact: true }).waitFor()
    f.control.holdNextInventory = 2
    f.notify()
    await waitFor(() => f.control.heldInventory.length, count => count === 2, 'Shell and manager old inventory requests held', 6000)
    f.control.extensions[0] = { ...f.control.extensions[0], version: '2', enabled: false }
    f.notify()
    await f.page.getByText('该扩展不可用或已停用。', { exact: false }).waitFor()
    assert.equal(await f.page.locator('iframe').count(), 0)
    for (const held of f.control.heldInventory) held.response.writeHead(200, { 'content-type': 'application/json' }).end(held.body)
    await f.refresh()
    assert.equal(await f.page.locator('iframe').count(), 0, 'an older enabled inventory cannot reopen the retired instance')
    f.control.extensions[0] = { ...f.control.extensions[0], version: '3', enabled: true, uiApi: undefined }
    await f.refresh()
    await f.page.getByText('当前上下文不可访问该扩展页面。', { exact: true }).waitFor()
    assert.equal(await f.page.locator('iframe').count(), 0, 'retained routes use the same API admission as normal navigation')
    f.control.extensions[0] = { ...f.control.extensions[0], version: '4', uiApi: '5' }
    await f.refresh()
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'retained-h5@4', exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('Queued inventory failures preserve the latest admitted external navigation and expose the error', { category: 'unit', reason: 'A delayed Native candidate serializes two real Shell refreshes while the second external inventory fails, exercising snapshot ownership rather than a mocked state reducer.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'waiting', version: '1', slots: [item('page')] }])
  f.control.extensions = [{ id: 'latest-h5', name: '外部初版', version: '1', type: 'feature', extensionType: 'h5', publisher: 'Fixture', source: 'https://fixture.invalid/manifest.json', permissions: [], enabled: true, health: 'healthy', uiApi: '5', entry: f.externalEntry('latest-h5'), contributions: { pages: [{ id: 'page', title: '外部初版', groupId: 'personal' }] } }]
  try {
    await f.open('extension/waiting/page')
    await f.page.getByText('waiting:page@1', { exact: true }).waitFor()
    f.control.plugins[0] = { ...f.control.plugins[0], version: '2', delay: true }
    f.control.extensions[0] = { ...f.control.extensions[0], version: '2', contributions: { pages: [{ id: 'page', title: '外部最新版本', groupId: 'shared' }] } }
    await f.refresh()
    await f.page.waitForFunction(() => (window as any).importWaiting)
    f.control.inventoryFailure = true
    f.notify()
    await f.page.evaluate(() => (window as any).releaseImport())
    await f.page.getByText('waiting:page@2', { exact: true }).waitFor()
    await f.page.getByText('injected inventory outage', { exact: true }).waitFor()
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    assert.equal(await navigation.getByRole('link', { name: '外部最新版本', exact: true }).count(), 1)
    assert.equal(await navigation.getByRole('link', { name: '外部初版', exact: true }).count(), 0)
    f.control.inventoryFailure = false
    await navigation.getByRole('link', { name: '外部最新版本', exact: true }).click()
    await f.page.frameLocator('iframe').getByRole('heading', { name: 'latest-h5@2', exact: true }).waitFor()
    await assertLocatorInnerText(f.page.locator('.shell-page-name'), '外部最新版本')
  } finally { await f.close() }
})

caseTest('Hidden plugin dialogs preserve pointer navigation and visible dialogs retain modal behavior', { category: 'unit', reason: 'Formal Shell and Gateway in Chromium verify the shared dialog CSS and real pointer navigation with a controlled plugin; no business deployment is simulated.', timeout: 60_000 }, async () => {
  const f = await fixture([
    { id: 'dialog', version: '1', dialog: true, slots: [item('page', { title: 'Dialog page' })] },
    { id: 'other', version: '1', slots: [item('page', { title: 'Other page' })] },
  ])
  try {
    await f.open('extension/dialog/page')
    const dialog = f.page.getByRole('dialog', { includeHidden: true })
    await dialog.waitFor({ state: 'hidden' })
    const navigation = f.page.getByRole('navigation', { name: '应用导航' })
    const other = navigation.getByRole('link', { name: 'Other page', exact: true })
    await other.click()
    await f.page.getByText('other:page@1', { exact: true }).waitFor()
    await navigation.getByRole('link', { name: 'Dialog page', exact: true }).click()
    await f.page.getByRole('button', { name: 'Open plugin dialog', exact: true }).click()
    await dialog.waitFor({ state: 'visible' })
    assert.equal(await other.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return Boolean(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)?.closest('[role="dialog"]'))
    }), true)
    await f.page.getByRole('button', { name: 'Close plugin dialog', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await other.click()
    await f.page.getByText('other:page@1', { exact: true }).waitFor()
    assert.deepEqual(await mounted(f.page), ['other:page'])
  } finally { await f.close() }
})

caseTest('Shell composes every declared host region with stable ordering and exclusive main content', { category: 'unit', reason: 'Formal application Shell and Gateway in Chromium with unknown plugins and controlled Core APIs; tests host contracts, not real business deployment.', timeout: 60_000 }, async () => {
  assert.deepEqual(Object.keys(hostPages).sort(), ['account','agent','agent-sessions','connections','diagnostics','home','insights','members','preferences','projects','publications','resources','settings','subscriptions','team-settings','work'])
  for (const policy of Object.values(hostPages)) assert.deepEqual(policy.regions, { main: 'one', additional: 'many' })
  assert.deepEqual(Object.keys(cardRegions), ['home.activity'])
  assert.deepEqual(supportedSlots, ['page', 'settings', 'card', 'startup', 'region', 'global-tool'])
  assert.deepEqual(workspaceModes, ['standard', 'full'])
  assert.deepEqual(entryModes, ['host', 'independent', 'legacy'])
  const f = await fixture([
    { id: 'zeta', version: '1', slots: [item('z', { hostPage: 'work', region: 'additional', order: 4 })] },
    { id: 'alpha', version: '1', slots: [item('a', { hostPage: 'work', region: 'additional', order: 4 }), item('main', { hostPage: 'work' })] },
  ])
  try {
    await f.open('work?team=owner&project=p&object=o&tab=t')
    await f.page.getByText('zeta:z@1', { exact: true }).waitFor()
    assert.deepEqual(await mounted(f.page), ['alpha:main','alpha:a','zeta:z'])
    await assertLocatorInnerText(f.page.locator('.page-header h1'), 'o')
    assert.deepEqual(await f.page.evaluate(() => (window as any).contexts['alpha:main']), { team: 'owner', project: 'p', object: 'o', tab: 't' })
    f.control.plugins.reverse(); await f.page.reload(); await f.page.getByText('zeta:z@1', { exact: true }).waitFor()
    assert.deepEqual(await mounted(f.page), ['alpha:main','alpha:a','zeta:z'])
    for (const hostPage of Object.keys(hostPages)) {
      f.control.plugins = [{ id: 'unknown', version: hostPage, slots: [item('primary', { hostPage }), item('extra', { hostPage, region: 'additional' })] }]
      await f.refresh(); await go(f.page, `${hostPage}?team=owner&project=p`)
      await f.page.getByText(`unknown:extra@${hostPage}`, { exact: true }).waitFor()
      assert.deepEqual(await mounted(f.page), ['unknown:primary','unknown:extra'])
      await assertPageNavigation(f.page, builtinPages.find(page => page.id === hostPage)!.title)
      assert.equal(await f.page.locator('[data-contribution="unknown:primary"] > h3').count(), 0)
      await assertLocatorInnerText(f.page.locator('[data-contribution="unknown:extra"] > h3'), 'extra')
      assert.deepEqual(await f.page.evaluate(() => (window as any).contexts['unknown:primary']), ['agent', 'agent-sessions'].includes(hostPage) ? {} : { team: 'owner', project: 'p' })
      if (hostPage === 'projects') {
        await go(f.page, 'projects?object=Project-A&team=owner&tab=work')
        await f.page.getByRole('heading', { name: 'Project-A', exact: true }).waitFor()
        await assertLocatorInnerText(f.page.locator('.page-header h1'), 'Project-A')
        assert.deepEqual(await f.page.getByRole('tab').allTextContents(), [], 'business page tabs belong to the page provider')
      }
    }
    f.control.plugins = [{ id: 'collision', version: '1', slots: [item('one',{hostPage:'work'}),item('two',{hostPage:'work'})] }]
    await go(f.page, 'work'); await f.refresh()
    await f.page.getByText('页面主内容提供者冲突。请停用多余贡献。').waitFor()
    assert.deepEqual(await mounted(f.page), [])
    assert.equal(await f.page.evaluate(() => (window as any).mounts.some((id:string)=>id.startsWith('collision:'))), false)
  } finally { await f.close() }
})

caseTest('Settings navigation stays reachable while long content and the secondary rail scroll independently', { category: 'unit', reason: 'Production Shell CSS and settings routing in Chromium with a controlled long contribution verify sticky geometry, inner rail scrolling, responsive reset and draft preservation.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'long-settings', version: '1', longDocument: true, slots: Array.from({ length: 24 }, (_, index) => item(`option-${index}`, { slot: 'settings', title: `设置条目 ${index}` })) }])
  try {
    await f.page.setViewportSize({ width: 1196, height: 852 })
    await f.open('settings')
    const nav = f.page.getByRole('navigation', { name: '个人信息导航' })
    await nav.locator('summary').click()
    await nav.getByRole('link', { name: '设置条目 0', exact: true }).click()
    await f.page.getByText('Settings content row 29', { exact: true }).waitFor()
    await f.page.getByLabel('long-settings:option-0 draft').fill('retained settings draft')
    const scroll = f.page.locator('.page-scroll')
    const navBefore = (await nav.boundingBox())!
    const content = (await f.page.locator('.settings-content').boundingBox())!
    await f.page.mouse.move(content.x + content.width / 2, 500)
    await f.page.mouse.wheel(0, 600)
    await f.page.waitForFunction(() => document.querySelector('.page-scroll')!.scrollTop > 300)
    const navAfter = (await nav.boundingBox())!
    assert.ok(navAfter.y >= (await scroll.boundingBox())!.y - 1 && navAfter.y <= navBefore.y + 1, 'secondary navigation remains inside the visible scroll viewport')
    assert.ok(navAfter.height <= 852 - navAfter.y, 'the sticky rail never extends below the viewport')
    assert.equal(await nav.evaluate(element => element.scrollHeight > element.clientHeight), true, 'the fixture establishes an overflowing secondary rail')
    const pageTop = await scroll.evaluate(element => element.scrollTop)
    await f.page.mouse.move(navAfter.x + navAfter.width / 2, navAfter.y + navAfter.height / 2)
    await f.page.mouse.wheel(0, 100000)
    await f.page.waitForFunction(() => { const nav = document.querySelector('.settings-layout>nav')!; return nav.scrollTop > 0 && nav.scrollTop + nav.clientHeight >= nav.scrollHeight - 2 })
    assert.ok(Math.abs((await scroll.evaluate(element => element.scrollTop)) - pageTop) <= 1, 'scrolling within the rail does not move the content')
    const last = (await nav.getByRole('link', { name: '设置条目 23', exact: true }).boundingBox())!
    assert.ok(last.y >= navAfter.y && last.y + last.height <= navAfter.y + navAfter.height + 1)
    assert.equal(await f.page.getByLabel('long-settings:option-0 draft').inputValue(), 'retained settings draft')
    await f.page.setViewportSize({ width: 640, height: 852 })
    assert.equal(await nav.evaluate(element => getComputedStyle(element).position), 'static', 'narrow layout restores normal document flow')
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
    assert.equal(await nav.getByRole('link').count(), 26, 'responsive layout retains all original and contributed settings links')
  } finally { await f.close() }
})

caseTest('Personal information combines profile and compact settings while preserving plugin settings navigation', { category: 'unit', reason: 'Real Shell in Chromium verifies profile entry, settings discovery, theme persistence and routed contribution ownership against controlled Core APIs.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'profile', version: '1', slots: [item('info', { hostPage: 'account', title: '个人信息' }), item('options', { slot: 'settings', title: '示例插件设置' })] }])
  try {
    await f.open('account')
    await f.page.getByText('profile:info@1', { exact: true }).waitFor()
    const personal = f.page.getByRole('navigation', { name: '个人信息导航' })
    const footer = f.page.locator('.sidebar-foot')
    assert.deepEqual(await footer.getByRole('link').allTextContents(), ['个人信息'])
    assert.equal(await footer.getByRole('link', { name: '个人信息与设置' }).getAttribute('aria-current'), 'page')
    assert.equal(await footer.getByRole('button', { name: /切换到(?:深|浅)色模式/ }).count(), 0)
    assert.equal(await footer.getByRole('button', { name: '打开个人信息与设置菜单' }).count(), 0)
    const connection = footer.getByRole('status', { name: '本地服务已连接' })
    await connection.hover()
    await f.page.getByRole('tooltip', { name: '本地服务已连接', exact: true }).waitFor()
    const avatarBox = await footer.locator('.sidebar-identity-card .avatar').boundingBox()
    const profileBox = await footer.getByRole('link', { name: '个人信息与设置' }).boundingBox()
    const deviceTrigger = footer.getByRole('button', { name: '切换连接设备，当前：本机' })
    const deviceBox = await deviceTrigger.boundingBox()
    assert.ok(avatarBox && profileBox && deviceBox)
    assert.ok(avatarBox.width >= 31 && avatarBox.height >= 31, `avatar should be 32x32, got ${avatarBox.width}x${avatarBox.height}`)
    assert.ok(Math.abs(profileBox.x - deviceBox.x) <= 1, 'profile name and active device line must be strictly left-aligned')
    assert.ok(profileBox.y < deviceBox.y, 'active device line sits below profile name')
    assert.equal(await f.page.locator('.remote-env-edge-bar').count(), 0, 'local mode renders no top remote edge bar')
    await deviceTrigger.click()
    const switcher = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await switcher.getByText('本机', { exact: true }).waitFor()
    await deviceTrigger.click()
    assert.deepEqual(await personal.getByRole('link').allTextContents(), ['个人资料', '客户端设置'])
    assert.equal(await personal.getByRole('link', { name: '示例插件设置', exact: true }).count(), 0)
    assert.deepEqual(await mounted(f.page), ['profile:info'])
    assert.equal(await f.page.locator('.settings-content [data-contribution="profile:info"]').count(), 1)
    await personal.getByRole('link', { name: '客户端设置', exact: true }).click()
    await f.page.getByRole('heading', { name: '外观与客户端', exact: true }).waitFor()
    assert.equal(await personal.getByRole('link', { name: '客户端设置', exact: true }).getAttribute('aria-current'), 'page')
    assert.equal(await f.page.getByRole('button', { name: '卸载 iCode Teams', exact: true }).count(), 0)
    await f.page.getByText('深色', { exact: true }).click()
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
    assert.equal(await f.page.evaluate(() => localStorage.getItem('ui.theme')), 'dark')
    await f.page.getByText('浅色', { exact: true }).click()
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    assert.equal(await f.page.evaluate(() => localStorage.getItem('ui.theme')), 'light')
    await f.page.getByText('跟随系统', { exact: true }).click()
    assert.equal(await f.page.evaluate(() => localStorage.getItem('ui.theme')), 'system')
    await f.page.getByText('浅色', { exact: true }).click()
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    const sumi = f.page.getByRole('radio', { name: '松烟', exact: true })
    assert.equal(await f.page.getByRole('radio', { name: '紫藤', exact: true }).getAttribute('aria-checked'), 'true')
    await sumi.click()
    await f.page.waitForFunction(() => document.documentElement.dataset.palette === 'sumi')
    assert.equal(await f.page.evaluate(() => localStorage.getItem('ui.palette')), 'sumi')
    assert.equal(await sumi.getAttribute('aria-checked'), 'true')
    const surfaceOf = () => f.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ui-color-surface').trim())
    assert.equal(await surfaceOf(), uiPalettes.sumi.light.colors.surface)
    await f.page.reload()
    assert.equal(await f.page.evaluate(() => document.documentElement.dataset.palette), 'sumi')
    await f.page.getByRole('heading', { name: '外观与客户端', exact: true }).waitFor()
    await f.page.evaluate(() => window.dispatchEvent(new CustomEvent('teams-ui-theme-set', { detail: { theme: 'dark', palette: 'nightfall' } })))
    await f.page.waitForFunction(() => document.documentElement.dataset.palette === 'nightfall' && document.documentElement.dataset.theme === 'dark')
    assert.equal(await surfaceOf(), uiPalettes.nightfall.dark.colors.surface)
    await f.page.evaluate(() => window.dispatchEvent(new CustomEvent('teams-ui-theme-set', { detail: { palette: 'unregistered' } })))
    assert.equal(await f.page.evaluate(() => document.documentElement.dataset.palette), 'nightfall', 'unregistered palettes are rejected, not coerced')
    await f.page.evaluate(() => window.dispatchEvent(new CustomEvent('teams-ui-theme-set', { detail: { theme: 'light', palette: 'wisteria' } })))
    await f.page.waitForFunction(() => document.documentElement.dataset.palette === 'wisteria' && document.documentElement.dataset.theme === 'light')
    assert.equal(await f.page.evaluate(() => localStorage.getItem('ui.palette')), 'wisteria')
    await f.page.getByRole('link', { name: '升级与恢复', exact: true }).waitFor()
    await f.page.getByText('高级选项', { exact: true }).click()
    await f.page.getByRole('button', { name: '卸载 iCode Teams', exact: true }).waitFor()
    await f.page.getByRole('button', { name: '卸载 iCode Teams', exact: true }).click()
    await f.page.getByRole('button', { name: /取\s*消/ }).click()
    await personal.locator('summary').click()
    await personal.getByRole('link', { name: '示例插件设置', exact: true }).click()
    await f.page.getByText('profile:options@1', { exact: true }).waitFor()
    assert.equal(await personal.getByRole('link', { name: '示例插件设置', exact: true }).getAttribute('aria-current'), 'page')
    assert.deepEqual(await mounted(f.page), ['profile:options'])
    await personal.getByRole('link', { name: '个人资料', exact: true }).click()
    await f.page.getByText('profile:info@1', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '收起导航', exact: true }).click()
    assert.equal(await footer.getByRole('link', { name: '个人信息与设置' }).isVisible(), false)
    assert.equal(await footer.getByRole('status').isVisible(), false)
    const collapsedTrigger = footer.getByRole('button', { name: '切换设备与个人信息，当前：本机' })
    await collapsedTrigger.click()
    const collapsedPopover = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await collapsedPopover.getByText('本地服务已连接', { exact: true }).waitFor()
    await collapsedPopover.getByRole('link', { name: '客户端设置', exact: true }).click()
    await f.page.getByRole('heading', { name: '外观与客户端', exact: true }).waitFor()
    await collapsedTrigger.click()
    await collapsedPopover.getByRole('link', { name: '个人信息', exact: true }).click()
    await f.page.getByText('profile:info@1', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '展开导航', exact: true }).click()
    await f.page.setViewportSize({ width: 700, height: 800 })
    assert.equal(await footer.getByRole('link', { name: '个人信息与设置' }).isVisible(), false)
    await collapsedTrigger.click()
    await collapsedPopover.getByRole('link', { name: '客户端设置', exact: true }).click()
    await f.page.getByRole('heading', { name: '外观与客户端', exact: true }).waitFor()
    await f.page.getByRole('link', { name: '系统诊断', exact: true }).click()
    await f.page.getByRole('main', { name: '系统诊断', exact: true }).waitFor()
    await assertPageNavigation(f.page, '系统诊断')
    assert.equal(await personal.count(), 0)
  } finally { await f.close() }
})

caseTest('Shell routes settings cards full pages and retained entries through the same admission and context', { category: 'unit', reason: 'Formal application Shell and Gateway in Chromium with unknown plugins and controlled Core APIs; tests host contracts, not real business deployment.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'unknown', version: '1', slots: [item('full',{workspace:'full',when:{team:'required'}}), item('prefs',{slot:'settings'}), item('card',{slot:'card',target:'home.activity'}),item('first',{slot:'card',target:'home.activity',order:-1})] }])
  try {
    await f.open('settings')
    await f.page.getByRole('navigation', { name: '个人信息导航' }).locator('summary').click()
    await f.page.getByRole('link', { name:'prefs', exact:true }).click()
    await f.page.getByText('unknown:prefs@1',{exact:true}).waitFor()
    await go(f.page,'home'); await f.page.getByText('unknown:card@1',{exact:true}).waitFor()
    assert.deepEqual(await mounted(f.page), ['unknown:first','unknown:card'])
    for (const route of ['extension/unknown/full','bundle:unknown','bundle-unknown']) {
      await go(f.page,`${route}?team=owner&object=o&tab=t`)
      await f.page.getByText('unknown:full@1',{exact:true}).waitFor()
      assert.deepEqual(await f.page.evaluate(()=>(window as any).contexts['unknown:full']),{team:'owner',object:'o',tab:'t'})
      await go(f.page,`${route}?team=&project=`)
      await f.page.waitForFunction(()=>!document.querySelector('[data-contribution]'))
      assert.deepEqual(await mounted(f.page),[])
    }
    f.control.plugins=[{id:'unknown',version:'2',slots:[item('account',{hostPage:'account',when:{team:'required'}}),item('project',{hostPage:'projects'})]}]
    await f.refresh()
    for (const route of ['account','collaboration']) {
      await go(f.page,`${route}?team=owner`);await f.page.getByText('unknown:account@2',{exact:true}).waitFor()
      await go(f.page,`${route}?team=&project=`);await f.page.waitForFunction(()=>!document.querySelector('[data-contribution]'))
    }
    await go(f.page,'projects?object=p');await f.page.getByText('项目路由缺少所属团队。请从团队项目列表进入。').waitFor()
    assert.equal(await f.page.evaluate(()=>(window as any).mounts.includes('unknown:project')),false)
    await go(f.page,'missing');await f.page.getByText('页面不存在或扩展不可用').waitFor();assert.deepEqual(await mounted(f.page),[])
    await go(f.page,'projects?object=p&team=owner');await f.page.getByText('unknown:project@2',{exact:true}).waitFor()
    const before=await f.page.evaluate(()=>(window as any).cleanups.length)
    await go(f.page,'projects?object=q&team=owner');await f.page.waitForFunction(count=>(window as any).cleanups.length>count,before)
    assert.deepEqual(await f.page.evaluate(()=>(window as any).contexts['unknown:project']),{team:'owner',project:'q',object:'q'})
  } finally {await f.close()}
})

caseTest('Shell editor leases protect only the affected bundle and survive update races without search false positives', { category: 'unit', reason: 'Formal application Shell and Gateway in Chromium with unknown plugins and controlled Core APIs; tests host contracts, not real business deployment.', timeout: 60_000 }, async () => {
  const slots=[item('one',{hostPage:'work',region:'additional'}),item('two',{hostPage:'work',region:'additional'})]
  const f=await fixture([{id:'alpha',version:'1',slots},{id:'beta',version:'1',slots:[item('other',{hostPage:'work',region:'additional'})]}])
  try {
    await f.open('work');await f.page.getByText('beta:other@1',{exact:true}).waitFor()
    await f.page.getByLabel('alpha:one draft').fill('draft')
    f.control.plugins=f.control.plugins.map(p=>({...p,version:'2'}));await f.refresh()
    await f.page.getByText('beta:other@2',{exact:true}).waitFor();assert.equal(await f.page.getByLabel('alpha:one draft').inputValue(),'draft')
    await f.page.getByLabel('alpha:two draft').fill('second')
    await f.page.getByRole('button',{name:'alpha:one save',exact:true}).click();await f.refresh()
    assert.equal(await f.page.getByText('alpha:one@1',{exact:true}).count(),1)
    await f.page.getByRole('button',{name:'alpha:two fail save',exact:true}).click();await f.refresh()
    await f.page.getByText(/^插件界面失败：save failed（诊断 ID：[0-9a-f]{32}）$/).waitFor();assert.equal(await f.page.getByLabel('alpha:two draft').inputValue(),'second')
    await f.page.evaluate(()=>{(window as any).oldCallback=(window as any).callbacks['alpha:two']})
    await f.page.getByRole('button',{name:'alpha:two save',exact:true}).click();await f.refresh()
    await f.page.getByText('alpha:two@2',{exact:true}).waitFor()
    await f.page.getByLabel('alpha:two draft').fill('new');await f.page.evaluate(()=>{(window as any).oldCallback.setDirty(false);(window as any).oldCallback.reportError(new Error('stale error'))})
    assert.equal(await f.page.getByText(/^插件界面失败：stale error/).count(),0)
    f.control.plugins[0]={...f.control.plugins[0],version:'3'};await f.refresh();assert.equal(await f.page.getByLabel('alpha:two draft').inputValue(),'new')
    await f.page.getByRole('button',{name:'alpha:two save',exact:true}).click();await f.refresh();await f.page.getByText('alpha:two@3',{exact:true}).waitFor()
    await f.page.getByLabel('alpha:one search').fill('query')
    f.control.plugins[0]={...f.control.plugins[0],version:'4',delay:true};await f.refresh()
    await f.page.waitForFunction(()=>(window as any).importWaiting)
    await f.page.getByLabel('alpha:one draft').fill('during import');await f.page.evaluate(()=>(window as any).releaseImport())
    await f.page.getByText('插件界面有更新，请先保存编辑内容',{exact:true}).waitFor()
    assert.equal(await f.page.getByText('alpha:one@3',{exact:true}).count(),1)
    await go(f.page,'home');await f.page.getByRole('dialog').waitFor()
    await f.page.getByRole('button',{name:'继续编辑',exact:true}).click();assert.equal(await f.page.getByLabel('alpha:one draft').inputValue(),'during import')
    await f.page.getByRole('button',{name:'alpha:one save',exact:true}).click();await f.refresh();await f.page.getByText('alpha:one@4',{exact:true}).waitFor()
    f.control.plugins[0]={...f.control.plugins[0],version:'5',delay:false,initDelay:true};await f.refresh()
    await f.page.waitForFunction(()=>(window as any).initWaiting)
    await f.page.getByLabel('alpha:one draft').fill('during init');await f.page.evaluate(()=>(window as any).releaseInit())
    await f.page.getByText('插件界面有更新，请先保存编辑内容', { exact: true }).waitFor()
    assert.equal(await f.page.getByLabel('alpha:one draft').inputValue(),'during init')
    f.control.plugins=f.control.plugins.filter(p=>p.id!=='alpha');await f.refresh()
    assert.equal(await f.page.getByLabel('alpha:one draft').inputValue(),'during init')
    await f.page.getByRole('button',{name:'alpha:one save',exact:true}).click();await f.refresh()
    await f.page.waitForFunction(()=>!document.querySelector('[data-contribution^="alpha:"]'))
    await go(f.page,'home');await f.page.waitForFunction(()=>!document.querySelector('[data-contribution]'))
    assert.equal(await f.page.evaluate(()=>{(window as any).signals=0;dispatchEvent(new Event('probe'));return (window as any).signals}),0)
  } finally {await f.close()}
})

caseTest('Shell isolates failed ordinary and full mounts and recovers only after replacement', { category: 'unit', reason: 'Formal application Shell and Gateway in Chromium with unknown plugins and controlled Core APIs; tests host contracts, not real business deployment.', timeout: 60_000 }, async () => {
  const f=await fixture([{id:'broken',version:'1',broken:true,slots:[item('bad',{hostPage:'work',region:'additional'})]},{id:'healthy',version:'1',slots:[item('good',{hostPage:'work',region:'additional'})]}])
  try {
    await f.open('work');await f.page.getByText(/^插件界面失败：injected mount failure（诊断 ID：[0-9a-f]{32}）$/).waitFor();await f.page.getByText('healthy:good@1',{exact:true}).waitFor()
    await f.page.getByRole('button',{name:'关闭提示',exact:true}).click()
    await f.page.getByText(/^插件界面失败：injected mount failure（诊断 ID：[0-9a-f]{32}）$/).waitFor({state:'hidden'})
    assert.equal(await f.page.getByText('healthy:good@1',{exact:true}).count(),1)
    await f.page.evaluate(async () => {
      const context = (window as any).callbacks['healthy:good']
      await context.observation.observeBrowserOperation('fixture.ui.request', {}, async () => { throw new Error('traced failure') }).catch((error: unknown) => context.reportError(error))
    })
    await f.page.getByText(/^插件界面失败：traced failure（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    await f.page.getByRole('button',{name:'关闭提示',exact:true}).click()
    f.control.plugins[0]={id:'broken',version:'2',broken:true,slots:[item('bad',{workspace:'full'})]};await f.refresh();await go(f.page,'extension/broken/bad')
    await f.page.getByText(/^插件界面失败：injected mount failure（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    f.control.plugins[0]={...f.control.plugins[0],version:'3',broken:false};await f.refresh();await f.page.getByText('broken:bad@3',{exact:true}).waitFor()
    assert.equal(await f.page.getByRole('navigation',{name:'应用导航'}).count(),1)
    f.control.plugins[0]={...f.control.plugins[0],version:'4',cleanupFailure:true};await f.refresh();await f.page.getByText('broken:bad@4',{exact:true}).waitFor()
    await go(f.page,'work');await f.page.getByText('healthy:good@1',{exact:true}).waitFor()
    await f.page.getByText(/^broken\/bad 清理失败：injected cleanup failure（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    assert.equal(await f.page.getByRole('navigation',{name:'应用导航'}).count(),1)
  } finally {await f.close()}
})

caseTest('Real auth settings contribution is reachable and executes its validated business actions', { category: 'unit', reason: 'Formal application Shell and Gateway in Chromium with unknown plugins and controlled Core APIs; tests host contracts, not real business deployment.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'auth-management', version: '1', slots: [], source: 'business/foundation/auth-management/src/client/ui/index.ts' }])
  try {
    await f.open('settings')
    await f.page.getByRole('navigation', { name: '个人信息导航' }).locator('summary').click()
    await f.page.getByRole('link', { name: '外部系统鉴权设置', exact: true }).click()
    await f.page.getByRole('heading', { name: 'Fixture service' }).waitFor()
    await f.page.getByRole('button', { name: '诊断', exact: true }).click()
    await f.page.getByText('诊断完成：未登录。', { exact: true }).waitFor()
    assert.deepEqual(f.control.authCalls, ['list', 'diagnose', 'list'])
  } finally { await f.close() }
})

caseTest('Shell rejects invalid contribution declarations before plugin mount side effects', { category: 'unit', reason: 'Formal Shell loads invalid unknown modules through Core contribution URLs and proves only the valid sibling mounts.', timeout: 60_000 }, async () => {
  const f = await fixture([
    { id: 'invalid-layout', version: '1', slots: [item('bad', { hostPage: 'work', workspace: 'full' })] },
    { id: 'unhosted-slot', version: '1', slots: [item('bad', { slot: 'command' as never })] },
    { id: 'healthy', version: '1', slots: [item('good', { hostPage: 'work' })] },
  ])
  try {
    await f.open('work'); await f.page.getByText('healthy:good@1', { exact: true }).waitFor()
    await f.page.getByText('扩展同步未完成', { exact: true }).waitFor()
    assert.deepEqual(await mounted(f.page), ['healthy:good'])
    assert.equal(await f.page.evaluate(() => (window as any).mounts.some((id: string) => !id.startsWith('healthy:'))), false)
    await assertLocatorInnerText(f.page.locator('main'), /Only independent pages may request a full workspace/)
    await assertLocatorInnerText(f.page.locator('main'), /Unsupported UI slot: command/)
  } finally { await f.close() }
})

caseTest('Native UI API 4 uses the shared attention surface with dismissal, revision and lifecycle ownership', { category: 'unit', reason: 'Real Shell mount and Gateway in Chromium exercise unknown plugin notification admission and presentation.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'notice-plugin', version: '1', notifications: true, slots: [item('notice', { hostPage: 'work' })] }])
  try {
    await f.open('work'); await f.page.getByText('notice-plugin:notice@1', { exact: true }).waitFor()
    const publish = async (revision: string) => f.page.evaluate(revision => (window as any).callbacks['notice-plugin:notice'].notifications.attention({ id: 'budget', revision, title: '预算需要关注', level: 'warning', action: { label: '查看预算', href: '#work' } }), revision)
    await publish('near-limit'); await f.page.getByText('预算需要关注', { exact: true }).waitFor()
    assert.equal(await f.page.getByRole('link', { name: '查看预算' }).getAttribute('href'), '#work')
    await f.page.getByRole('button', { name: '关闭提示：预算需要关注' }).click()
    await f.page.getByText('预算需要关注', { exact: true }).waitFor({ state: 'hidden' })
    await go(f.page, 'home'); await go(f.page, 'work'); await f.page.getByText('notice-plugin:notice@1', { exact: true }).waitFor()
    await publish('near-limit'); assert.equal(await f.page.getByText('预算需要关注', { exact: true }).count(), 0)
    await f.page.reload(); await f.page.getByText('notice-plugin:notice@1', { exact: true }).waitFor()
    await publish('near-limit'); assert.equal(await f.page.getByText('预算需要关注', { exact: true }).count(), 0)
    await publish('limit-reached'); await f.page.getByText('预算需要关注', { exact: true }).waitFor()
    await f.page.evaluate("window.callbacks['notice-plugin:notice'].notifications.attention({ id: 'process', revision: '1', title: '直接处理', level: 'info', action: { label: '处理通知', onInvoke: () => { window.noticeActions = (window.noticeActions ?? 0) + 1 } } })")
    await f.page.getByRole('button', { name: '处理通知', exact: true }).click()
    assert.equal(await f.page.evaluate(() => (window as any).noticeActions), 1)
    assert.equal(new URL(f.page.url()).hash, '#work', 'callback actions keep the current page mounted')
    await f.page.evaluate(() => { (window as any).lateNotice = (window as any).callbacks['notice-plugin:notice'].notifications })
    f.control.plugins = []; await f.refresh()
    await f.page.getByText('预算需要关注', { exact: true }).waitFor({ state: 'hidden' })
    await f.page.evaluate(() => (window as any).lateNotice.attention({ id: 'late', revision: '1', title: '过期提示', level: 'error' }))
    assert.equal(await f.page.getByText('过期提示', { exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('Completed upgrades notify once and retain details only on diagnostics; actionable upgrades can be dismissed', { category: 'unit', reason: 'Formal Shell in Chromium consumes controlled persisted upgrade receipts, routes and reloads.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'placeholder', version: '1', slots: [item('placeholder', { hostPage: 'work' })] }])
  f.control.updates = { planId: 'completed-plan', requiresConfirmation: false, items: [], execution: { planId: 'completed-plan', status: 'completed', items: [{ componentId: 'client-ui', version: '2', sha256: 'digest', hostApi: 'ui', attemptId: 'attempt', dependencies: [], phase: 'completed' }] } }
  try {
    await f.open('work')
    await f.page.getByText('客户端更新完成', { exact: true }).waitFor()
    assert.equal(await f.page.getByText('最近确认的更新：已完成', { exact: true }).count(), 0)
    await f.page.getByText('客户端更新完成', { exact: true }).waitFor({ state: 'hidden', timeout: 8000 })
    await go(f.page, 'diagnostics'); await f.page.getByText('最近确认的更新：已完成', { exact: true }).waitFor()
    await f.page.getByText('查看 1 项组件详情').click()
    await f.page.getByText('client-ui：旧版本未记录 → 2 · 已完成', { exact: true }).waitFor()
    await f.page.reload(); await f.page.getByText('最近确认的更新：已完成', { exact: true }).waitFor()
    assert.equal(await f.page.getByText('客户端更新完成', { exact: true }).count(), 0)
    f.control.updates = { planId: 'next-plan', requiresConfirmation: true, items: [{ componentId: 'client-core', version: '3', phase: 'ready' }] }
    await f.refresh(); await go(f.page, 'work')
    await f.page.getByText('客户端更新已就绪', { exact: true }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: '刷新并更新', exact: true }).count(), 1)
    await go(f.page, 'diagnostics')
    await f.page.getByRole('button', { name: '刷新并更新', exact: true }).waitFor()
    await f.page.getByRole('button', { name: '关闭提示：客户端更新已就绪' }).click()
    await f.page.getByText('客户端更新已就绪', { exact: true }).waitFor({ state: 'hidden' })
    await f.page.reload(); await f.page.getByRole('button', { name: '刷新并更新', exact: true }).waitFor()
    assert.equal(await f.page.getByText('客户端更新已就绪', { exact: true }).count(), 0)
    f.control.updates = { ...f.control.updates, requiresConfirmation: false, execution: { ...f.control.updates.execution!, planId: 'next-plan', status: 'failed', items: [] } }
    await f.refresh(); await f.page.getByText('更新未完成，请查看详情', { exact: true }).waitFor()
    const uncertain = { componentId: 'client-core', version: '3', sha256: 'a'.repeat(64), hostApi: 'component-v1', attemptId: 'uncertain-attempt', dependencies: [], phase: 'applying' as const, error: 'handoff result not yet confirmed' }
    f.control.updates = { planId: 'resume-plan', requiresConfirmation: false, items: [uncertain], execution: { planId: 'resume-plan', status: 'applying', items: [uncertain] } }
    await f.refresh(); await go(f.page, 'work')
    await f.page.getByText('更新结果尚未确认', { exact: true }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: '刷新并更新', exact: true }).count(), 1, 'uncertain handoff remains resumable from the current page')
  } finally { await f.close() }
})

caseTest('prepared restart updates preserve editing, reject replaced targets and reload only after actual application', {
  category: 'unit', reason: 'The production Shell in Chromium separates download completion, a target-bound process restart acknowledgement and actual installed completion.', timeout: 60_000,
}, async () => {
  const f = await fixture([{ id: 'restart-editor', version: '1', slots: [item('editor', { hostPage: 'work' })] }])
  const target = (id: string, phase: 'downloading' | 'prepared' | 'activating' | 'applied'): PlatformUpdateState => ({
    planId: id, requiresConfirmation: false, items: [{ componentId: 'client-core', version: '3', phase: phase === 'downloading' ? 'preparing' : 'ready' }], restartTarget: { id, phase },
  })
  const requests: string[] = [], oldExecutionRequests: string[] = []
  f.page.on('request', request => { if (/\/api\/updates\/(apply-ready|plans\/)/.test(request.url())) oldExecutionRequests.push(request.url()) })
  await f.page.route('**/api/updates/restart', async route => {
    const id = route.request().postDataJSON().targetId as string
    requests.push(id)
    if (f.control.updates.restartTarget?.id !== id) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '更新目标已替换' }) })
    f.control.updates = target(id, 'activating')
    return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ accepted: true, targetId: id }) })
  })
  try {
    f.control.updates = target('a'.repeat(64), 'prepared')
    await f.open('work')
    await f.page.getByRole('textbox', { name: 'restart-editor:editor draft' }).fill('unsaved restart draft')
    await f.page.evaluate(() => { (window as any).beforeRestart = true })
    const attentionAction = f.page.locator('.framework-attentions .ant-alert-actions button')
    await attentionAction.waitFor({ state: 'visible' })
    assert.equal(await attentionAction.count(), 1, 'upgrade attention banner exposes its action button under .framework-attentions .ant-alert-actions')
    await f.page.getByRole('button', { name: '重启并更新', exact: true }).click()
    const dialog = f.page.getByRole('dialog', { name: '重启并更新' })
    await dialog.getByText('重启会中断当前操作，未保存的更改会丢失。', { exact: true }).waitFor()
    assert.equal(await dialog.locator('button.ant-btn-primary').count(), 1, 'upgrade confirmation dialog exposes a primary confirm button')
    f.control.updates = target('b'.repeat(64), 'downloading')
    await dialog.getByRole('button', { name: '重启并更新', exact: true }).click()
    await f.page.getByText('更新未完成，请查看详情', { exact: true }).waitFor()
    assert.deepEqual(requests, ['a'.repeat(64)])
    assert.equal(await f.page.getByRole('textbox', { name: 'restart-editor:editor draft' }).inputValue(), 'unsaved restart draft')
    await f.refresh()
    await f.page.getByRole('button', { name: '重启并更新', exact: true }).waitFor({ state: 'hidden' })
    assert.equal(await f.page.getByRole('button', { name: '重启并更新', exact: true }).count(), 0, 'the superseded prepared target cannot remain actionable while its replacement downloads')
    assert.equal(await attentionAction.count(), 0, 'superseded prepared target clears the attention banner action button')
    f.control.updates = target('b'.repeat(64), 'prepared'); await f.refresh()
    await f.page.getByRole('button', { name: '重启并更新', exact: true }).click()
    await dialog.getByRole('button', { name: '稍后重启', exact: true }).click()
    assert.equal(requests.length, 1)
    await f.page.getByRole('button', { name: 'restart-editor:editor save', exact: true }).click()
    await f.page.getByRole('button', { name: '重启并更新', exact: true }).click()
    await dialog.getByRole('button', { name: '重启并更新', exact: true }).click()
    const progressDialog = f.page.getByRole('dialog', { name: '正在重启并更新' })
    await progressDialog.waitFor()
    assert.deepEqual(requests, ['a'.repeat(64), 'b'.repeat(64)])
    assert.deepEqual(oldExecutionRequests, [], 'restart updates do not wait for a remote execute or poll the legacy receipt')
    assert.equal(await f.page.evaluate(() => (window as any).beforeRestart), true, 'restart acknowledgement cannot itself refresh the page or claim installation')
    f.control.updates = target('b'.repeat(64), 'prepared')
    f.control.updates.restartTarget!.error = 'Daemon restart was rejected'
    await progressDialog.waitFor({ state: 'hidden', timeout: 10_000 })
    await f.refresh(); await go(f.page, 'diagnostics')
    await f.page.getByLabel('页面正文').getByText('Daemon restart was rejected', { exact: true }).waitFor()
    const retry = f.page.getByRole('main', { name: '系统诊断', exact: true }).getByRole('button', { name: '重启并更新', exact: true })
    await retry.and(f.page.locator(':enabled')).waitFor()
    assert.equal(requests.length, 2, 'a visible restart failure does not silently issue another restart')
    await retry.click(); await dialog.getByRole('button', { name: '重启并更新', exact: true }).click()
    await progressDialog.waitFor()
    assert.deepEqual(requests, ['a'.repeat(64), 'b'.repeat(64), 'b'.repeat(64)], 'explicit retry retains the exact prepared target')
    f.control.updates = { ...target('c'.repeat(64), 'downloading'), execution: { planId: 'b'.repeat(64), status: 'completed',
      items: [{ componentId: 'client-core', version: '3', sha256: 'e'.repeat(64), hostApi: 'component-v1', attemptId: 'b'.repeat(64), dependencies: [], phase: 'completed' }] } }
    const reloaded = f.page.waitForEvent('load')
    f.event('platform')
    await reloaded
    assert.equal(await f.page.evaluate(() => (window as any).beforeRestart), undefined, 'the confirmed target settlement reloads its UI assets even when a newer target is already downloading')
  } finally { await f.close() }
})

caseTest('accepted upgrade restart suppresses transient recovery and event alerts during downtime and resumes monitoring on failure', {
  category: 'unit', reason: 'Real Shell and Gateway in Chromium verify that expected Gateway/Daemon/Core cycling after an accepted restart does not flash false recovery panels or actionable Core restart controls, while genuine failure restores error reporting and event reconnection.', timeout: 90_000,
}, async () => {
  const f = await fixture([{ id: 'restart-quiet', version: '1', slots: [item('work', { hostPage: 'work' })] }])
  const target = (id: string, phase: 'prepared' | 'activating' | 'applied' | 'failed', error?: string): PlatformUpdateState => ({
    planId: id, productVersion: '0.2.2', requiresConfirmation: false,
    items: [{ componentId: 'client-core', version: '0.2.2', phase: phase === 'applied' ? 'completed' : phase === 'failed' ? 'failed' : phase === 'activating' ? 'applying' : 'ready', ...(error ? { error } : {}) }],
    restartTarget: { id, phase, ...(error ? { error } : {}) },
    ...(phase === 'applied' ? { execution: { planId: id, status: 'completed', items: [{ componentId: 'client-core', version: '0.2.2', sha256: 'e'.repeat(64), hostApi: 'component-v1', attemptId: id, dependencies: [], phase: 'completed' }] } } : {}),
  })
  const firstId = '1'.repeat(64), secondId = '2'.repeat(64)
  await f.page.route('**/api/updates/restart', async route => {
    const id = route.request().postDataJSON().targetId as string
    f.control.updates = target(id, 'activating')
    return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ accepted: true, targetId: id }) })
  })
  try {
    f.control.updates = target(firstId, 'prepared')
    await f.open('work')
    await f.page.getByText('更新已准备，待重启 · 0.2.2', { exact: true }).waitFor()
    await f.page.evaluate(() => {
      const state = window as any
      state.transientAlerts = []
      new MutationObserver(() => {
        const text = [...document.querySelectorAll('#recovery-heading, [role="alert"], [role="status"][aria-label="同步状态"]')]
          .map(node => (node.textContent ?? '').trim())
          .filter(value => /客户端恢复|救援服务不可用|Core 当前不可用|客户端事件连接|重启 Core|同步已暂停|同步中断|正在重连/.test(value))
        if (text.length) state.transientAlerts.push(text.join(' | '))
      }).observe(document, { subtree: true, childList: true, characterData: true })
    })
    await f.page.getByRole('button', { name: '重启并更新', exact: true }).click()
    const dialog = f.page.getByRole('dialog', { name: '重启并更新' })
    await dialog.waitFor()
    assert.equal(await f.page.getByText('正在更新客户端 · 0.2.2', { exact: true }).count(), 0)
    await dialog.getByRole('button', { name: '稍后重启', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await f.page.getByText('更新已准备，待重启 · 0.2.2', { exact: true }).waitFor()

    await f.page.evaluate(() => {
      const priorOverlay = document.createElement('div')
      priorOverlay.id = 'prior-plugin-overlay'
      priorOverlay.className = 'ant-modal-root'
      priorOverlay.style.cssText = 'position:fixed;inset:0;z-index:1100;background:rgba(0,0,0,.5);pointer-events:none'
      priorOverlay.textContent = '旧业务弹窗'
      document.body.append(priorOverlay)
    })
    assert.equal(await f.page.locator('#prior-plugin-overlay').isVisible(), true)
    await f.page.getByRole('button', { name: '重启并更新', exact: true }).click()
    await dialog.getByRole('button', { name: '重启并更新', exact: true }).click()
    const progressDialog = f.page.getByRole('dialog', { name: '正在重启并更新 · 0.2.2' })
    await progressDialog.waitFor()
    assert.equal(await progressDialog.getByRole('button').count(), 0, 'blocking restart progress modal offers no dismiss or interactive buttons')
    assert.equal(await f.page.locator('.framework-root').evaluate(el => el.hasAttribute('inert') && el.getAttribute('aria-hidden') === 'true'), true, 'underlying shell is inert and aria-hidden while upgrade restart is in progress')
    assert.equal(await f.page.evaluate(() => document.documentElement.dataset.updateRestarting), 'true', 'document root marks exclusive restart mode')
    assert.equal(await f.page.locator('.framework-attentions').count(), 0, 'shell notification surface is suppressed during upgrade restart')
    assert.equal(await f.page.locator('#prior-plugin-overlay').isVisible(), false, 'pre-existing portal overlays in document.body are hidden during upgrade restart')
    await f.page.keyboard.press('Escape')
    assert.equal(await progressDialog.isVisible(), true, 'Escape must not dismiss the blocking upgrade progress modal')
    await f.stopGateway()
    await progressDialog.getByText('服务重启中，等待恢复连接…', { exact: true }).waitFor({ timeout: 5_000 })
    await f.page.evaluate(() => {
      const lateDialog = document.createElement('div')
      lateDialog.id = 'late-account-guard-dialog'
      lateDialog.className = 'ui-dialog'
      lateDialog.setAttribute('role', 'alert')
      lateDialog.textContent = '账号状态读取失败'
      document.body.append(lateDialog)
    })
    assert.equal(await f.page.locator('#late-account-guard-dialog').isVisible(), false, 'late imperative .ui-dialog overlays appended during downtime stay hidden under exclusive restart mode')
    await f.page.waitForTimeout(4_600)
    f.control.daemonLiveness = 'stopped'
    await f.startGateway()
    await progressDialog.getByText('服务已启动，等待新版本就绪…', { exact: true }).waitFor({ timeout: 5_000 })
    await f.page.waitForTimeout(2_400)
    assert.deepEqual(await f.page.evaluate(() => (window as any).transientAlerts), [], 'expected downtime during an accepted upgrade restart must not flash recovery or disconnect alerts')
    assert.equal(await f.page.getByRole('button', { name: '重启 Core', exact: true }).count(), 0)

    f.control.daemonLiveness = 'running'
    f.control.updates = target(firstId, 'applied')
    const reloaded = f.page.waitForEvent('load', { timeout: 10_000 })
    await reloaded
    await f.page.getByText('restart-quiet:work@1', { exact: true }).waitFor()
    assert.equal(await f.page.locator('.framework-root').evaluate(el => el.hasAttribute('inert')), false)
    assert.equal(await f.page.evaluate(() => document.documentElement.dataset.updateRestarting), undefined)

    f.control.updates = target(secondId, 'prepared')
    await f.refresh()
    await f.page.getByRole('button', { name: '重启并更新', exact: true }).click()
    await dialog.getByRole('button', { name: '重启并更新', exact: true }).click()
    await progressDialog.waitFor()
    await f.stopGateway()
    await f.page.waitForTimeout(3_500)
    f.control.updates = target(secondId, 'failed', '升级校验失败，已回滚')
    await f.startGateway()
    await progressDialog.waitFor({ state: 'hidden', timeout: 10_000 })
    assert.equal(await f.page.locator('.framework-root').evaluate(el => el.hasAttribute('inert') || el.hasAttribute('aria-hidden')), false, 'shell unlocks after restart failure')
    assert.equal(await f.page.evaluate(() => document.documentElement.dataset.updateRestarting), undefined)
    assert.equal(await f.page.locator('.update-restart-host').count(), 0, 'dedicated restart overlay host is removed after restart exits')
    await f.page.getByText('更新未完成，请查看详情 · 0.2.2', { exact: true }).waitFor({ timeout: 10_000 })
    await go(f.page, 'diagnostics')
    await f.page.getByLabel('页面正文').getByText('升级校验失败，已回滚', { exact: true }).waitFor()
    await f.refresh()
    f.control.daemonLiveness = 'unresponsive'
    await f.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await f.page.getByText('Core 当前不可用：Core unresponsive after failed update', { exact: true }).waitFor({ timeout: 6_000 })
  } finally { await f.close() }
})

caseTest('page chrome contributes one application bar and retires on navigation while search and recovery remain reachable', { category: 'unit', reason: 'Chromium checks the generic shell header region lifecycle, responsive actions and global navigation using an API 6 provider, without project business knowledge.', timeout: 60_000 }, async () => {
  const f = await fixture([{ id: 'chrome-provider', version: '1', uiApi: '6', chrome: true, slots: [
    item('content', { hostPage: 'projects', region: 'main', workspace: 'full' }),
    item('header-navigation', { slot: 'region', target: 'header.projects' }),
    item('header-actions', { slot: 'region', target: 'header-actions.projects' }),
  ] }])
  try {
    await f.open('projects')
    const bar = f.page.getByRole('banner', { name: '应用顶栏' })
    await bar.getByText('chrome-provider:header-navigation', { exact: true }).waitFor()
    assert.equal(await f.page.locator('.application-bar').count(), 1)
    assert.equal(await bar.getByRole('navigation', { name: '面包屑' }).count(), 0)
    assert.equal(await bar.getByText('chrome-provider:header-actions', { exact: true }).count(), 1)
    await f.page.getByRole('button', { name: '打开页面搜索' }).click()
    await f.page.getByRole('combobox', { name: '查找页面' }).fill('系统诊断')
    await f.page.getByRole('combobox', { name: '查找页面' }).press('Enter')
    await f.page.getByRole('main', { name: '系统诊断', exact: true }).waitFor()
    assert.equal(await bar.getByText('chrome-provider:header-navigation', { exact: true }).count(), 0)
    assert.equal(await bar.getByText('chrome-provider:header-actions', { exact: true }).count(), 0)
    assert.ok(await f.page.evaluate(() => (window as unknown as { cleanups: string[] }).cleanups.includes('chrome-provider:header-navigation')))
    await f.page.setViewportSize({ width: 390, height: 800 })
    await f.page.getByRole('button', { name: '系统菜单', exact: true }).click()
    assert.equal(await f.page.getByRole('link', { name: '基础升级与恢复', exact: true }).getAttribute('href'), '?recovery=1')
    const bounds = await bar.boundingBox(); const menu = await f.page.getByRole('button', { name: '系统菜单', exact: true }).boundingBox()
    assert.ok(bounds && menu && menu.x + menu.width <= bounds.x + bounds.width)
    await f.page.getByRole('link', { name: '基础升级与恢复', exact: true }).click()
    await f.page.getByRole('link', { name: '返回工作台', exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('Shell session tabs preserve drafts and hidden routes while the assistant changes only layout', { category: 'unit', reason: 'Real Shell in Chromium verifies tab-specific mount cleanup, dirty navigation, retained routes and responsive assistant geometry.', timeout: 60_000 }, async () => {
  const { readFile } = await import('node:fs/promises')
  const groups = JSON.parse(await readFile('business/foundation/team-groups/manifest.json', 'utf8')).client
  const f = await fixture([
    { id: 'team-groups', version: '1', uiApi: groups.uiApi, uiExtensions: groups.uiExtensions, slots: groups.contributions, source: 'business/foundation/team-groups/src/client/ui/index.ts' },
    { id: 'records', version: '1', uiApi: '7', slots: [item('records', { hostPage: 'agent-sessions', hostTab: 'records' }), item('legacy', { navigation: 'hidden', title: '旧会话入口' })] },
    { id: 'sync', version: '1', uiApi: '7', slots: [item('sync', { hostPage: 'agent-sessions', hostTab: 'sync' })] },
    { id: 'generic-tool', version:'1', uiApi:'8', uiExtensions:{provides:[],consumes:[]},globalTool:true,slots:[item('assistant',{slot:'global-tool',title:'全局助手'})] },
  ])
  try {
    await f.open('agent-sessions?team=team-a')
    await f.page.getByText('records:records@1', { exact: true }).waitFor()
    assert.equal(await f.page.getByRole('navigation', { name: '应用导航' }).getByRole('link', { name: /旧会话入口|我的工作|成员与角色/ }).count(), 0)
    assert.deepEqual(await f.page.getByRole('tab').allTextContents(), ['会话记录', '同步管理'])
    await f.page.getByRole('button', { name: '切换团队' }).filter({ hasText: '团队名称'.repeat(20) }).waitFor()
    await f.page.getByLabel('records:records draft').fill('preserve this')
    await f.page.getByRole('button', { name: '全局助手', exact: true }).waitFor()
    const mounts = await f.page.evaluate(() => (window as any).mounts.length)
    await f.page.getByRole('button', { name: '全局助手', exact: true }).click()
    await f.page.getByRole('complementary', { name: '全局助手' }).waitFor()
    for (const theme of ['dark', 'light']) {
      await f.page.evaluate(theme => { document.documentElement.dataset.theme = theme }, theme)
      for (const width of [1440, 800, 640, 390, 320]) {
        await f.page.setViewportSize({ width, height: 900 })
        await f.page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth).catch(async error=>{console.log('global tool layout',await f.page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth})));await f.page.screenshot({path:'/private/tmp/pr538-generic-tool-overflow.png'});throw error})
        assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
        const bar = await f.page.getByRole('banner', { name: '应用顶栏' }).boundingBox(), menu = await f.page.getByRole('button', { name: '系统菜单', exact: true }).boundingBox()
        assert.ok(bar && menu && menu.x + menu.width <= bar.x + bar.width, `system menu remains inside the ${width}px ${theme} application bar`)
        const teamButton = f.page.getByRole('button', { name: '切换团队', exact: true })
        const teamIcon = await teamButton.locator('.ant-btn-icon').boundingBox(), clipBox = await f.page.locator('.shell-team-selector').boundingBox()
        assert.ok(teamIcon && clipBox && teamIcon.width >= 12 && teamIcon.x >= clipBox.x && teamIcon.x + teamIcon.width <= clipBox.x + clipBox.width, `long team names must preserve the complete icon at ${width}px in ${theme}: ${JSON.stringify({teamIcon,clipBox})}`)
      }
    }
    await f.page.getByRole('button', { name: '关闭全局助手' }).click()
    assert.equal(await f.page.getByLabel('records:records draft').inputValue(), 'preserve this')
    assert.equal(await f.page.evaluate(() => (window as any).mounts.length), mounts)
    await f.page.getByRole('tab', { name: '同步管理' }).click()
    await f.page.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await f.page.getByLabel('records:records draft').inputValue(), 'preserve this')
    await f.page.getByRole('tab', { name: '同步管理' }).click()
    await f.page.getByRole('button', { name: '放弃并离开' }).click()
    await f.page.getByText('sync:sync@1', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-contribution="records:records"]').count(), 0)
    assert.ok(await f.page.evaluate(() => (window as any).cleanups.includes('records:records')))
    await go(f.page, 'extension/records/legacy')
    await f.page.getByText('records:legacy@1', { exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('Collapsed sidebar keeps a circular non-clipped user avatar and accessible profile menu', {
  category: 'unit',
  reason: 'Real Shell in Chromium verifies that collapsing the global sidebar on a non-account page preserves a 1:1 circular avatar (not horizontally squished) and keeps theme toggle and profile links accessible.',
  timeout: 60_000,
}, async () => {
  const { mkdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const f = await fixture([{ id: 'profile', version: '1', slots: [item('home', { hostPage: 'home', title: '工作台内容' }), item('info', { hostPage: 'account', title: '个人信息' })] }])
  try {
    await f.page.addInitScript(() => {
      localStorage.setItem('teams.account.profile', JSON.stringify({ nickname: 'e2e-owner', color: 'rgb(79, 70, 229)' }))
    })
    await f.open('home')
    await f.page.getByRole('button', { name: '收起导航', exact: true }).click()
    const footer = f.page.locator('.framework-sidebar .sidebar-foot')
    const profileMenu = footer.getByRole('button', { name: '切换设备与个人信息，当前：本机', exact: true })
    await profileMenu.waitFor()
    const avatar = profileMenu.locator('.avatar')
    await avatar.waitFor()
    const avatarBox = (await avatar.boundingBox())!
    const buttonBox = (await profileMenu.boundingBox())!
    const sidebarBox = (await f.page.locator('.framework-sidebar').boundingBox())!
    assert.ok(avatarBox.width >= 31 && avatarBox.height >= 31, `collapsed avatar must remain 32x32, got ${avatarBox.width}x${avatarBox.height}`)
    assert.ok(Math.abs(avatarBox.width - avatarBox.height) <= 1, `collapsed avatar must stay 1:1 circular, got ${avatarBox.width}x${avatarBox.height}`)
    assert.ok(avatarBox.x >= sidebarBox.x && avatarBox.x + avatarBox.width <= sidebarBox.x + sidebarBox.width, 'collapsed avatar must not be clipped horizontally')
    assert.ok(buttonBox.x >= sidebarBox.x && buttonBox.x + buttonBox.width <= sidebarBox.x + sidebarBox.width, 'profile menu button stays inside collapsed sidebar')
    const styles = await avatar.evaluate(el => {
      const s = getComputedStyle(el)
      return { borderRadius: s.borderRadius, flexShrink: s.flexShrink }
    })
    assert.equal(styles.borderRadius, '50%')
    assert.equal(styles.flexShrink, '0')
    if (process.env.ICODE_PKG4_SCREENSHOTS) {
      await mkdir(process.env.ICODE_PKG4_SCREENSHOTS, { recursive: true })
      await f.page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'collapsed-sidebar-avatar-light.png'), animations: 'disabled' })
      await f.page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
      await f.page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'collapsed-sidebar-avatar-dark.png'), animations: 'disabled' })
      await f.page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    }
    await profileMenu.click()
    const popover = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await popover.getByRole('link', { name: '客户端设置', exact: true }).click()
    await f.page.getByRole('heading', { name: '外观与客户端', exact: true }).waitFor()
    await f.page.locator('.client-set-control .ant-segmented-item').filter({ hasText: '深色' }).click()
    await f.page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
    await profileMenu.click()
    await popover.getByRole('link', { name: '个人信息', exact: true }).click()
    await f.page.getByText('profile:info@1', { exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('Simultaneous Ant Design modals across independent plugin bundles do not overflow the call stack', {
  category: 'unit',
  reason: 'Regression for uc-tm-02-member-revocation: builds two independent esbuild plugin bundles (each with its own @rc-component/util focus trap state), mounts an overlay Modal in shell.overlays alongside a page modal.confirm in the real Shell, and verifies zero Maximum call stack size exceeded pageerrors and zero maskClosable deprecation warnings.',
  timeout: 60_000,
}, async () => {
  const bundleInline = async (contents: string) => (await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
  })).outputFiles[0]!.text

  const overlayBundle = await bundleInline(`
    import { useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { Button, ConfigProvider, Modal } from 'antd'
    export const version = '1', uiApi = '7'
    export const contributions = [{ id: 'overlay-notice', slot: 'region', title: '全局弹窗', target: 'shell.overlays' }]
    export default function(_ctx, config) {
      for (const item of contributions) config.register(item)
    }
    function OverlayNotice() {
      const [open, setOpen] = useState(true)
      if (!open) return null
      return <Modal title="全局提示弹窗" open={open} closable={false} mask={{ closable: false }} keyboard={false} footer={[<Button key="ok" type="primary" onClick={() => setOpen(false)}>我知道了</Button>]}>全局提示正文</Modal>
    }
    export function mount(container) {
      const host = document.createElement('div')
      container.append(host)
      const root = createRoot(host, { identifierPrefix: 'overlay-bundle-' })
      root.render(<ConfigProvider theme={globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? { token: { motion: false } } : undefined}><OverlayNotice /></ConfigProvider>)
      return () => { root.unmount(); host.remove() }
    }
  `)

  const pageBundle = await bundleInline(`
    import { createRoot } from 'react-dom/client'
    import { App, Button, ConfigProvider } from 'antd'
    export const version = '1', uiApi = '7'
    export const contributions = [{ id: 'page-confirm', slot: 'page', title: '页面确认', hostPage: 'home' }]
    export default function(_ctx, config) {
      for (const item of contributions) config.register(item)
    }
    function PageConfirm() {
      const { modal } = App.useApp()
      return <Button onClick={() => void modal.confirm({ title: '移出团队', content: '确认移出该成员？', okText: '确认移出', cancelText: '取消', okButtonProps: { danger: true } })}>触发移出确认</Button>
    }
    export function mount(container) {
      const host = document.createElement('div')
      container.append(host)
      const root = createRoot(host, { identifierPrefix: 'page-bundle-' })
      root.render(<ConfigProvider theme={globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? { token: { motion: false } } : undefined}><App><PageConfirm /></App></ConfigProvider>)
      return () => { root.unmount(); host.remove() }
    }
  `)

  const f = await fixture([
    { id: 'overlay-plugin', version: '1', uiApi: '7', slots: [{ id: 'overlay-notice', slot: 'region', title: '全局弹窗', target: 'shell.overlays' }], inlineModule: overlayBundle },
    { id: 'page-plugin', version: '1', uiApi: '7', slots: [{ id: 'page-confirm', slot: 'page', title: '页面确认', hostPage: 'home' }], inlineModule: pageBundle },
  ])
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  f.page.on('pageerror', error => pageErrors.push(error.message))
  f.page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  try {
    await f.open('home')
    const overlayDialog = f.page.getByRole('dialog').filter({ hasText: '全局提示弹窗' })
    await overlayDialog.waitFor()
    await f.page.getByRole('button', { name: '触发移出确认', exact: true }).evaluate(el => (el as HTMLElement).click())
    const confirmDialog = f.page.getByRole('dialog').filter({ hasText: '移出团队' })
    await confirmDialog.waitFor()
    await overlayDialog.getByRole('button', { name: '我知道了', exact: true }).evaluate(el => (el as HTMLElement).focus())
    const activeInTop = await confirmDialog.evaluate(el => el.contains(document.activeElement))
    assert.equal(activeInTop, true, 'focus must remain inside the topmost modal when two plugin modals coexist')
    await confirmDialog.getByRole('button', { name: '确认移出', exact: true }).click()
    await confirmDialog.waitFor({ state: 'hidden' })
    await overlayDialog.getByRole('button', { name: '我知道了', exact: true }).click()
    await overlayDialog.waitFor({ state: 'hidden' })
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`)
    assert.equal(consoleErrors.some(text => text.includes('maskClosable')), false, `unexpected maskClosable warning: ${consoleErrors.join('; ')}`)
  } finally { await f.close() }
})

caseTest('Shell event transport automatically recovers across Gateway outages exceeding the legacy 2s window without losing drafts', {
  category: 'unit',
  reason: 'Real Shell and Gateway in Chromium keep retrying across a >2s Gateway stop/start outage (more than 3 failed attempts), automatically reconnect without entering halted state, and preserve mounted editor drafts.',
  timeout: 45_000,
}, async () => {
  const f = await fixture([{ id: 'restart-editor', version: '1', slots: [item('editor', { hostPage: 'work' })] }])
  try {
    await trackEventTransport(f.page)
    await f.open('work')
    await eventConnected(f.page)
    const draft = f.page.getByRole('textbox', { name: 'restart-editor:editor draft' })
    await draft.fill('unsaved draft across gateway restart')
    await f.page.evaluate(() => {
      const state = window as any
      state.originalEditor = document.querySelector('textarea')
      state.haltedAlerts = []
      new MutationObserver(() => {
        const texts = [...document.querySelectorAll('[role="alert"], [role="status"][aria-label="同步状态"]')]
          .map(node => (node.textContent ?? '').trim())
          .filter(text => /同步已暂停|已停止自动重试/.test(text))
        if (texts.length) state.haltedAlerts.push(texts.join(' | '))
      }).observe(document, { subtree: true, childList: true, characterData: true })
    })
    const beforeStop = await f.page.evaluate(() => (window as any).eventSockets.length as number)
    const stoppedAt = Date.now()
    await f.stopGateway()
    await f.page.waitForFunction(base => (window as any).eventSockets.length >= base + 3, beforeStop, { timeout: 10_000 })
    assert.ok(Date.now() - stoppedAt >= 2_000, 'Gateway outage exceeded the legacy ~2s halt window')
    await f.startGateway()
    await eventConnected(f.page)
    await eventHealthy(f.page)
    assert.deepEqual(await f.page.evaluate(() => (window as any).haltedAlerts), [], 'transient Gateway restart within the backoff window must never trigger stopped-retry alerts')
    assert.equal(await draft.inputValue(), 'unsaved draft across gateway restart')
    assert.equal(await f.page.evaluate(() => (window as any).originalEditor?.isConnected === true), true, 'automatic event reconnection must not remount the editor')
    f.control.plugins.push({ id: 'after-restart', version: '1', slots: [item('fresh', { title: '重连后新页面' })] })
    f.notify()
    await f.page.getByRole('link', { name: '重连后新页面', exact: true }).waitFor()
  } finally { await f.close() }
})

caseTest('Shared client event subscription enforces bounded backoff, single reactivation probe, and strict terminal halt', {
  category: 'unit',
  reason: 'Deterministic in-process transport tests verify bounded retry exhaustion, cooldown-guarded single reactivation probing on online/visibility recovery, and strict terminal halt on 1008, invalid protocol frames, and constructor throws without waiting 20s in Chromium.',
  timeout: 15_000,
}, async () => {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  const windowTarget = new EventTarget()
  const documentTarget = new EventTarget() as EventTarget & { visibilityState: string }
  documentTarget.visibilityState = 'visible'
  let mode: 'refuse' | 'ready' | 'close-1008' | 'bad-protocol' | 'throw' = 'refuse'
  let epochCounter = 0
  const sockets: Array<{ closeCalled: boolean }> = []
  class FakeWebSocket extends EventTarget {
    closeCalled = false
    constructor(public readonly url: string | URL) {
      super()
      if (mode === 'throw') throw new Error('WebSocket constructor blocked')
      sockets.push(this)
      queueMicrotask(() => {
        if (this.closeCalled) return
        if (mode === 'refuse') {
          this.dispatchEvent(new Event('error'))
          this.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }))
        } else if (mode === 'close-1008') {
          this.dispatchEvent(Object.assign(new Event('close'), { code: 1008 }))
        } else if (mode === 'bad-protocol') {
          this.dispatchEvent(new MessageEvent('message', { data: '{"protocol":99}' }))
        } else if (mode === 'ready') {
          const frame = { protocol: 1, epoch: `epoch-${++epochCounter}`, sequence: 0, event: { type: 'resync', core: 'ready', daemon: 'ready' } }
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
        }
      })
    }
    close() { this.closeCalled = true }
  }
  const previous = {
    WebSocket: globalThis.WebSocket,
    location: globalThis.location,
    document: globalThis.document,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
  }
  Object.assign(globalThis, {
    WebSocket: FakeWebSocket,
    location: { href: 'http://127.0.0.1:45833/#home', protocol: 'http:' },
    document: documentTarget,
    addEventListener: windowTarget.addEventListener.bind(windowTarget),
    removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
  })
  try {
    const errors: Array<{ message: string; terminal: boolean }> = []
    const events: unknown[] = []
    const stop1 = subscribeSharedClientEvents({
      event: value => events.push(value),
      pause: () => {},
      error: (cause, terminal) => errors.push({ message: cause instanceof Error ? cause.message : String(cause), terminal }),
    }, { retryDelaysMs: [15, 25, 40], deadlineMs: 200, reactivationCooldownMs: 60 })
    try {
      await waitFor(() => errors.length, count => count === 4, 'bounded retry schedule exhausts after 4 attempts', 2_000)
      assert.deepEqual(errors.map(item => item.terminal), [false, false, false, true])
      assert.match(errors[3]!.message, /连续失败，已停止自动重试/)
      assert.equal(sockets.length, 4)
      await sleep(90)
      assert.equal(sockets.length, 4, 'exhausted subscription schedules zero additional timer retries')

      windowTarget.dispatchEvent(new Event('online'))
      await sleep(20)
      assert.equal(sockets.length, 5, 'after >60ms cooldown, online triggers one bounded reactivation probe')
      assert.equal(errors.length, 5)
      assert.equal(errors[4]!.terminal, true)
      windowTarget.dispatchEvent(new Event('online'))
      documentTarget.dispatchEvent(new Event('visibilitychange'))
      await sleep(25)
      assert.equal(sockets.length, 5, 'rapid reactivation events within cooldown cannot storm connections')

      await sleep(55)
      mode = 'ready'
      documentTarget.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => events.length, count => count === 1, 'reactivation probe recovers when endpoint returns', 2_000)
      assert.equal(sockets.length, 6)
    } finally { stop1() }

    for (const terminalMode of ['close-1008', 'bad-protocol', 'throw'] as const) {
      mode = terminalMode
      const beforeSockets: number = sockets.length
      const terminalErrors: Array<{ message: string; terminal: boolean }> = []
      const stopTerminal = subscribeSharedClientEvents({
        event: () => {},
        pause: () => {},
        error: (cause, terminal) => terminalErrors.push({ message: cause instanceof Error ? cause.message : String(cause), terminal }),
      }, { retryDelaysMs: [15, 25], deadlineMs: 200, reactivationCooldownMs: 30 })
      try {
        await waitFor(() => terminalErrors.length, count => count === 1, `${terminalMode} reports terminal failure immediately`, 2_000)
        assert.equal(terminalErrors[0]!.terminal, true, `${terminalMode} must be terminal`)
        if (terminalMode === 'bad-protocol') assert.match(terminalErrors[0]!.message, /客户端事件格式无效/)
        const expectedCreated = terminalMode === 'throw' ? 0 : 1
        assert.equal(sockets.length - beforeSockets, expectedCreated)
        await sleep(60)
        windowTarget.dispatchEvent(new Event('online'))
        windowTarget.dispatchEvent(new Event('pageshow'))
        documentTarget.dispatchEvent(new Event('visibilitychange'))
        documentTarget.dispatchEvent(new Event('resume'))
        await sleep(40)
        assert.equal(sockets.length - beforeSockets, expectedCreated, `${terminalMode} must never retry or auto-resume on reactivation events`)
      } finally { stopTerminal() }
    }
  } finally {
    Object.assign(globalThis, previous)
  }
})

caseTest('Remote endpoint switcher manages SSH endpoints, 4-step deploy progress, dirty guard, header routing and top 2px edge bar', {
  category: 'unit',
  reason: 'Real Shell in Chromium verifies the remote endpoint switcher popover, SSH creation modal, deploy progress, dirty-editor guard, x-icode-remote-endpoint header propagation, ?env query sync, and 2px remote top edge bar.',
  timeout: 60_000,
}, async () => {
  const f = await fixture([{ id: 'remote-editor', version: '1', slots: [item('work', { hostPage: 'work' })] }])
  try {
    const endpoints: Array<Record<string, any>> = [
      {
        config: {
          id: 'dev-container',
          name: '研发容器',
          kind: 'container',
          color: 'teal',
          ssh: { host: '192.0.2.12', user: 'dev', port: 2222 },
          allowAuthResolveEnv: false,
          createdAt: '2026-12-09T00:00:00Z',
          updatedAt: '2026-12-09T00:00:00Z',
        },
        state: 'connected',
        deployStep: 'ready',
        remoteVersion: '2.0.0',
        desiredVersion: '2.0.0',
      },
      {
        config: {
          id: 'linux-box',
          name: '测试主机',
          kind: 'linux-host',
          color: 'indigo',
          ssh: { host: '192.0.2.34', user: 'ubuntu' },
          allowAuthResolveEnv: true,
          createdAt: '2026-12-09T00:00:00Z',
          updatedAt: '2026-12-09T00:00:00Z',
        },
        state: 'syncing',
        deployStep: 'sync',
      },
      {
        config: {
          id: 'stale-box',
          name: '待同步容器',
          kind: 'container',
          color: 'amber',
          ssh: { host: '192.0.2.56', user: 'dev' },
          allowAuthResolveEnv: false,
          createdAt: '2026-12-09T00:00:00Z',
          updatedAt: '2026-12-09T00:00:00Z',
        },
        state: 'version-mismatch',
        rebuilt: true,
        remoteVersion: '1.9.0',
        desiredVersion: '2.0.0',
      },
    ]
    const seenBundleHeaders: Array<string | null> = []
    let syncCalled = false
    let disconnectCalled = false
    let takeoverConfirmPayloads: Array<Record<string, unknown> | null> = []

    await f.page.route('**/api/bundles/contributions', async route => {
      seenBundleHeaders.push(route.request().headers()['x-icode-remote-endpoint'] ?? null)
      await route.continue()
    })
    await f.page.route('**/api/remote-endpoints/ssh-hosts', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hosts: [{ alias: 'gpu-dev', hostName: '192.0.2.99', user: 'ml', port: 2200, identityFile: '~/.ssh/id_ed25519' }] }),
      })
    })
    await f.page.route('**/api/remote-endpoints/ssh-keys', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          keys: [
            {
              name: 'id_ed25519',
              privateKeyPath: '~/.ssh/id_ed25519',
              publicKeyPath: '~/.ssh/id_ed25519.pub',
              publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUITestKey ui@test',
            },
          ],
        }),
      })
    })
    await f.page.route('**/api/remote-endpoints/*/sync-version', async route => {
      syncCalled = true
      const id = route.request().url().split('/api/remote-endpoints/')[1]!.split('/')[0]!
      const target = endpoints.find(ep => ep.config.id === id)!
      target.state = 'connected'
      target.rebuilt = false
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint: target }) })
    })
    await f.page.route('**/api/remote-endpoints/*/connect', async route => {
      const id = route.request().url().split('/api/remote-endpoints/')[1]!.split('/')[0]!
      const target = endpoints.find(ep => ep.config.id === id)!
      const body = route.request().postData() ? (route.request().postDataJSON() as Record<string, unknown>) : null
      takeoverConfirmPayloads.push(body)
      if (id === 'gpu-dev' && body?.takeoverStandalone !== true) {
        target.state = 'takeover-required'
        target.standaloneDetected = {
          profile: 'prod',
          root: '/home/ml/.icode-teams',
          cliPath: '/home/ml/.local/bin/icode-teams',
          version: '1.1.45',
          running: true,
          migratablePlugins: ['project-management', 'agent-management'],
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint: target }) })
        return
      }
      target.state = 'connected'
      target.deployStep = 'ready'
      delete target.standaloneDetected
      if (body?.takeoverStandalone === true) {
        target.standaloneTakeover = {
          previousRoot: '/home/ml/.icode-teams',
          backupRoot: '/home/ml/.icode-teams.standalone-backup-20261210T070000Z',
          migratedPlugins: ['project-management', 'agent-management'],
          migratedAt: '2026-12-10T07:00:00Z',
        }
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint: target }) })
    })
    await f.page.route('**/api/remote-endpoints/*/disconnect', async route => {
      disconnectCalled = true
      const id = route.request().url().split('/api/remote-endpoints/')[1]!.split('/')[0]!
      const target = endpoints.find(ep => ep.config.id === id)!
      target.state = 'disconnected'
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint: target }) })
    })
    await f.page.route('**/api/remote-endpoints', async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as Record<string, any>
        const created = {
          config: { ...body, id: 'gpu-dev', createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z' },
          state: 'disconnected',
        }
        endpoints.push(created)
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ endpoint: created }) })
        return
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoints }) })
    })

    await f.open('work')
    const footer = f.page.locator('.sidebar-foot')
    assert.equal(await f.page.locator('.remote-env-edge-bar').count(), 0)

    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    const switcher = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await switcher.getByText('研发容器', { exact: true }).waitFor()
    await switcher.getByText('同步运行时', { exact: true }).waitFor()
    await switcher.getByText('版本不一致', { exact: true }).waitFor()
    await switcher.getByText('已重建', { exact: true }).waitFor()

    await switcher.getByRole('button', { name: '同步版本' }).click()
    await waitFor(() => syncCalled, Boolean, 'sync-version called', 4_000)

    await switcher.getByRole('button', { name: '添加远端设备' }).click()
    const addModal = f.page.getByRole('dialog', { name: '添加远端设备' })
    await addModal.getByText('公钥：~/.ssh/id_ed25519.pub').waitFor()
    assert.equal(await addModal.getByText('从 ~/.ssh/config 选择').count(), 0)
    await addModal.getByText('账号密码', { exact: true }).click()
    await addModal.getByText('连接时弹窗输入密码，默认连上后自动配置免密').waitFor()
    assert.equal(await addModal.getByText('本机私钥').count(), 0)
    assert.equal(await addModal.getByText('从 ~/.ssh/config 选择').count(), 0)
    await addModal.getByText('SSH 密钥', { exact: true }).click()
    await addModal.getByPlaceholder('例如：dev-container').fill('GPU 节点')
    await addModal.getByPlaceholder('host 或 IP').fill('192.0.2.99')
    await addModal.getByText('高级连接选项', { exact: true }).click()
    await addModal.getByRole('switch', { name: '允许委托短期环境变量' }).click()
    await addModal.getByRole('button', { name: '仅保存' }).click()
    await addModal.waitFor({ state: 'hidden' })

    await f.page.getByRole('textbox', { name: 'remote-editor:work draft' }).fill('unsaved local edit')
    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    await switcher.getByText('研发容器', { exact: true }).click()
    await f.page.getByRole('button', { name: '继续编辑' }).click()
    await f.page.getByRole('button', { name: '继续编辑' }).waitFor({ state: 'hidden' })
    assert.equal(await f.page.locator('.remote-env-edge-bar').count(), 0, 'canceling dirty guard keeps local endpoint')

    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    await switcher.getByText('研发容器', { exact: true }).click()
    await f.page.getByRole('button', { name: '放弃并切换' }).click()
    const edgeBar = f.page.locator('.remote-env-edge-bar')
    await edgeBar.waitFor()
    const edgeBox = (await edgeBar.boundingBox())!
    assert.equal(Math.round(edgeBox.height), 2, 'remote edge bar must be 2px tall')
    assert.equal(await edgeBar.getAttribute('data-remote-endpoint'), 'dev-container')
    assert.equal(await edgeBar.getAttribute('data-remote-color'), 'teal')
    assert.ok(f.page.url().includes('env=dev-container'), `expected ?env=dev-container in ${f.page.url()}`)
    await footer.getByRole('status', { name: '研发容器已连接', exact: true }).waitFor()
    await waitFor(() => seenBundleHeaders.includes('dev-container'), Boolean, 'x-icode-remote-endpoint header attached', 4_000)

    await footer.getByRole('button', { name: '切换连接设备，当前：研发容器' }).click()
    await switcher.getByRole('button', { name: '断开 研发容器' }).click()
    await waitFor(() => disconnectCalled, Boolean, 'disconnect called', 4_000)
    await switcher.getByText('本机', { exact: true }).click()
    await edgeBar.waitFor({ state: 'hidden' })
    assert.equal(f.page.url().includes('env='), false, 'returning to local clears ?env query param')

    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    await switcher.getByText('GPU 节点', { exact: true }).click()
    const takeoverDialog = f.page.getByRole('dialog', { name: '覆盖远端独立版 Teams？' })
    await takeoverDialog.waitFor()
    await takeoverDialog.getByText('将迁移 2 项本地业务数据（不含登录凭据）', { exact: true }).waitFor()
    await takeoverDialog.getByRole('button', { name: '覆盖并迁移' }).click()
    await waitFor(() => takeoverConfirmPayloads.some(payload => payload?.takeoverStandalone === true), Boolean, 'takeoverStandalone submitted', 4_000)
    await edgeBar.waitFor()
    assert.equal(await edgeBar.getAttribute('data-remote-endpoint'), 'gpu-dev')
  } finally { await f.close() }
})

caseTest('Remote endpoint connect auto-polls while pending, shows immediate transitional feedback and 4-step deploy progress without manual refresh', {
  category: 'unit',
  reason: 'Real Shell in Chromium verifies that initiating POST /connect from disconnected immediately renders transitional feedback, automatically polls /api/remote-endpoints every 1.5s while POST /connect hangs, advances the 4-step progress strip to 同步运行时 and 启动 Core without manual refresh, and properly surfaces takeover-required.',
  timeout: 60_000,
}, async () => {
  const f = await fixture([{ id: 'remote-poll-editor', version: '1', slots: [item('work', { hostPage: 'work' })] }])
  try {
    const endpoint: Record<string, any> = {
      config: {
        id: 'auto-poll-box',
        name: '公网容器',
        kind: 'container',
        color: 'teal',
        ssh: { host: '198.51.100.88', user: 'dev' },
        allowAuthResolveEnv: false,
        createdAt: '2026-12-10T00:00:00Z',
        updatedAt: '2026-12-10T00:00:00Z',
      },
      state: 'disconnected',
    }
    let connectPending = false
    let pollsDuringConnect = 0
    let releaseFirstConnect: (() => void) | undefined
    let releaseTakeoverConnect: (() => void) | undefined
    let connectAttempts = 0

    await f.page.route('**/api/remote-endpoints/auto-poll-box/connect', async route => {
      connectAttempts += 1
      const body = route.request().postData() ? (route.request().postDataJSON() as Record<string, unknown>) : null
      connectPending = true
      if (connectAttempts === 1) {
        endpoint.state = 'syncing'
        endpoint.deployStep = 'sync'
        await new Promise<void>(resolve => { releaseFirstConnect = resolve })
        connectPending = false
        endpoint.state = 'takeover-required'
        delete endpoint.deployStep
        endpoint.standaloneDetected = {
          profile: 'test',
          root: '/home/dev/.icode-teams-test',
          cliPath: '/home/dev/.local/bin/icode-teams-test',
          version: '1.1.45-test.1',
          running: false,
          migratablePlugins: ['project-management'],
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint }) })
        return
      }
      assert.equal(body?.takeoverStandalone, true)
      endpoint.state = 'syncing'
      endpoint.deployStep = 'sync'
      await new Promise<void>(resolve => { releaseTakeoverConnect = resolve })
      connectPending = false
      endpoint.state = 'connected'
      endpoint.deployStep = 'ready'
      delete endpoint.standaloneDetected
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint }) })
    })
    await f.page.route('**/api/remote-endpoints', async route => {
      if (connectPending) {
        pollsDuringConnect += 1
        if (connectAttempts === 1 && pollsDuringConnect >= 2) {
          endpoint.state = 'starting'
          endpoint.deployStep = 'start'
        }
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoints: [endpoint] }) })
    })

    await f.open('work')
    const footer = f.page.locator('.sidebar-foot')
    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    const switcher = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await switcher.getByText('公网容器', { exact: true }).waitFor()
    const progressStrip = switcher.getByRole('status', { name: '公网容器 部署进度' })
    assert.equal(await progressStrip.count(), 0, 'disconnected endpoint must not render deploy progress strip before connect')

    await switcher.getByText('公网容器', { exact: true }).click()

    await progressStrip.waitFor({ state: 'visible', timeout: 1_000 })
    await assertLocatorText(switcher.locator('.remote-deploy-step.active'), '建立通道', 'connect click must immediately render transitional 建立通道 feedback before first poll completes')

    await f.page.waitForFunction(
      () => document.querySelector('.remote-deploy-step.active')?.textContent?.trim() === '同步运行时',
      undefined,
      { timeout: 4_500 },
    )
    assert.ok(pollsDuringConnect >= 1, 'UI must automatically poll /api/remote-endpoints while POST /connect is pending')
    await assertLocatorText(switcher.locator('.remote-deploy-step.done'), '建立通道', '建立通道 must transition to done once server reports syncing')

    await f.page.waitForFunction(
      () => document.querySelector('.remote-deploy-step.active')?.textContent?.trim() === '启动 Core',
      undefined,
      { timeout: 4_500 },
    )
    assert.ok(pollsDuringConnect >= 2, 'subsequent auto-poll must advance deploy step to 启动 Core')

    releaseFirstConnect?.()
    const takeoverDialog = f.page.getByRole('dialog', { name: '覆盖远端独立版 Teams？' })
    await takeoverDialog.waitFor()
    await switcher.getByText('检测到独立版', { exact: true }).waitFor()

    const pollsBeforeTakeover = pollsDuringConnect
    await takeoverDialog.getByRole('button', { name: '覆盖并迁移' }).click()
    await progressStrip.waitFor({ state: 'visible', timeout: 1_000 })
    await f.page.waitForFunction(
      () => document.querySelector('.remote-deploy-step.active')?.textContent?.trim() === '同步运行时',
      undefined,
      { timeout: 4_500 },
    )
    assert.ok(pollsDuringConnect > pollsBeforeTakeover, 'takeover connect must continue auto-polling until completion')

    releaseTakeoverConnect?.()
    const edgeBar = f.page.locator('.remote-env-edge-bar')
    await edgeBar.waitFor()
    assert.equal(await edgeBar.getAttribute('data-remote-endpoint'), 'auto-poll-box')
  } finally { await f.close() }
})

caseTest('Password-authenticated remote device prompts on connect, defaults to auto passwordless setup, retries inline on auth error, and upgrades on success', {
  category: 'unit',
  reason: 'Real Shell in Chromium verifies adding a password-auth remote device via 添加并连接 opens SSH 登录认证 with 连上后自动配置免密登录 checked by default, surfaces SSH_AUTH_FAILED inline for retry, submits { password, setupPasswordless: true }, and switches to the connected endpoint.',
  timeout: 60_000,
}, async () => {
  const f = await fixture([{ id: 'remote-pwd-work', version: '1', slots: [item('work', { hostPage: 'work' })] }])
  try {
    const endpoints: Array<Record<string, any>> = []
    const connectPayloads: Array<Record<string, unknown>> = []

    await f.page.route('**/api/remote-endpoints/ssh-hosts', async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hosts: [] }) })
    })
    await f.page.route('**/api/remote-endpoints/ssh-keys', async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ keys: [] }) })
    })
    await f.page.route('**/api/remote-endpoints/pwd-dev/connect', async route => {
      const body = route.request().postDataJSON() as Record<string, unknown>
      connectPayloads.push(body)
      if (body.password === 'bad-pass') {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'SSH 认证失败：用户名或密码不正确', code: 'SSH_AUTH_FAILED' }),
        })
        return
      }
      const target = endpoints[0]!
      target.state = 'connected'
      target.deployStep = 'ready'
      target.config.ssh.authMode = 'key'
      target.config.ssh.identityFile = '~/.ssh/id_ed25519'
      target.passwordlessSetup = { status: 'configured', identityFile: '~/.ssh/id_ed25519' }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint: target }) })
    })
    await f.page.route('**/api/remote-endpoints', async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as Record<string, any>
        const created = {
          config: { ...body, id: 'pwd-dev', createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z' },
          state: 'disconnected',
        }
        endpoints.push(created)
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ endpoint: created }) })
        return
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoints }) })
    })

    await f.open('work')
    const footer = f.page.locator('.sidebar-foot')
    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    const switcher = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await switcher.getByRole('button', { name: '添加远端设备' }).click()

    const addModal = f.page.getByRole('dialog', { name: '添加远端设备' })
    await addModal.getByText('账号密码', { exact: true }).click()
    await addModal.getByPlaceholder('host 或 IP').fill('203.0.113.15')
    await addModal.getByPlaceholder('root / dev').fill('root')
    await addModal.getByPlaceholder('例如：dev-container').fill('密码容器')
    await addModal.getByRole('button', { name: '添加并连接' }).click()
    await addModal.waitFor({ state: 'hidden' })

    const pwdModal = f.page.getByRole('dialog', { name: 'SSH 登录认证' })
    await pwdModal.waitFor()
    const setupCheckbox = pwdModal.getByRole('checkbox', { name: '连上后自动配置免密登录' })
    assert.equal(await setupCheckbox.isChecked(), true, 'auto-passwordless setup must be checked by default')

    await pwdModal.getByPlaceholder('输入远端主机登录密码').fill('bad-pass')
    await pwdModal.getByRole('button', { name: '连 接' }).click()
    await pwdModal.getByText('SSH 认证失败：用户名或密码不正确').waitFor()

    await pwdModal.getByPlaceholder('输入远端主机登录密码').fill('good-pass')
    await pwdModal.getByRole('button', { name: '连 接' }).click()
    await pwdModal.waitFor({ state: 'hidden' })

    assert.equal(connectPayloads.length, 2)
    assert.deepEqual(connectPayloads[1], { password: 'good-pass', setupPasswordless: true })
    const edgeBar = f.page.locator('.remote-env-edge-bar')
    await edgeBar.waitFor()
    assert.equal(await edgeBar.getAttribute('data-remote-endpoint'), 'pwd-dev')
  } finally { await f.close() }
})

caseTest('Mid-session remote disconnect stays non-blocking, keeps account-access pinned local, and supports reconnect or switch-to-local', {
  category: 'unit',
  reason: 'Verifies that a remote endpoint disconnecting after workbench startup never triggers a blocking account overlay, surfaces a non-blocking reconnect banner inside main, keeps sidebar switcher interactive, and wires reconnect/switch actions.',
  timeout: 60_000,
}, async () => {
  const f = await fixture([{ id: 'remote-disconnect-work', version: '1', slots: [item('work', { hostPage: 'work' })] }])
  try {
    const endpoint = {
      config: {
        id: 'drop-box',
        name: '远端容器',
        kind: 'container',
        ssh: { host: '192.0.2.88', user: 'root', port: 22 },
        color: 'teal',
        allowAuthResolveEnv: false,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      state: 'connected' as 'connected' | 'disconnected',
      lastError: undefined as string | undefined,
    }
    let connectCalls = 0
    const accountHeaders: Array<string | null> = []

    await f.page.route('**/api/bundles/account-access/call', async route => {
      accountHeaders.push(route.request().headers()['x-icode-remote-endpoint'] ?? null)
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { account: { userId: 'u-1', username: 'alice' } } }) })
    })
    await f.page.route('**/api/remote-endpoints', async route => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoints: [endpoint] }) })
    })
    await f.page.route('**/api/remote-endpoints/drop-box/connect', async route => {
      connectCalls += 1
      endpoint.state = 'connected'
      endpoint.lastError = undefined
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint }) })
    })
    await f.page.route('**/api/remote-endpoints/drop-box/disconnect', async route => {
      endpoint.state = 'disconnected'
      endpoint.lastError = 'remote endpoint is not connected'
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint }) })
    })

    await f.open('work')
    const footer = f.page.locator('.sidebar-foot')
    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    const switcher = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await switcher.getByText('远端容器', { exact: true }).click()
    await f.page.locator('.remote-env-edge-bar[data-remote-endpoint="drop-box"]').waitFor()

    await f.page.evaluate(async () => {
      await fetch('/api/bundles/account-access/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }) })
    })
    assert.ok(accountHeaders.length >= 1)
    assert.equal(accountHeaders.some(header => header === 'drop-box'), false, 'account-access must never route to remote endpoint on #work')

    await footer.getByRole('button', { name: /切换连接设备，当前：远端容器/ }).click()
    await switcher.getByRole('button', { name: '断开 远端容器' }).click()

    const banner = f.page.locator('[data-remote-disconnect-banner="drop-box"]')
    await banner.waitFor({ state: 'visible' })
    await assertLocatorText(banner, /远端设备「远端容器」已断开/)
    assert.equal(await f.page.locator('.ui-dialog').count(), 0, 'disconnect must never mount a full-screen blocking .ui-dialog overlay')

    await banner.getByRole('button', { name: '重新连接' }).click()
    await banner.waitFor({ state: 'hidden' })
    assert.equal(connectCalls, 1)

    await footer.getByRole('button', { name: /切换连接设备，当前：远端容器/ }).click()
    await switcher.getByRole('button', { name: '断开 远端容器' }).click()
    await banner.waitFor({ state: 'visible' })
    await banner.getByRole('button', { name: '切回本机' }).click()
    await f.page.locator('.remote-env-edge-bar').waitFor({ state: 'hidden' })
    assert.equal(new URL(f.page.url()).searchParams.get('env'), null)
  } finally { await f.close() }
})

caseTest('resolveRemoteUiBundles enforces local UI intersection for remote headless views', {
  category: 'unit',
  reason: 'Unit tests the pure remote UI bundle intersection helper (preventing local Core 404s for desktop-absent remote bundles).',
}, () => {
  const localBundles = [
    { id: 'account-access', version: '2.0.0', uiApi: '8' as const, module: '/api/bundles/account-access/ui.js?v=2.0.0&d=local-a', contributions: [] },
    { id: 'team-collaboration', version: '2.0.0', uiApi: '9' as const, module: '/api/bundles/team-collaboration/ui.js?v=2.0.0&d=local-tc', contributions: [] },
  ]
  const remoteBundles = [
    { id: 'account-access', version: '2.0.1', uiApi: '8' as const, module: '/api/bundles/account-access/ui.js?v=2.0.1&d=remote-a', contributions: [] },
    { id: 'client-configuration', version: '1.0.0', uiApi: '3' as const, module: '/api/bundles/client-configuration/ui.js?v=1.0.0&d=remote-cc', contributions: [] },
    { id: 'icode-bench', version: '1.2.0', uiApi: '10' as const, module: '/api/bundles/icode-bench/ui.js?v=1.2.0&d=remote-ib', contributions: [] },
    { id: 'team-collaboration', version: '2.0.0', uiApi: '9' as const, module: '/api/bundles/team-collaboration/ui.js?v=2.0.0&d=remote-tc', contributions: [] },
    { id: 'team-collaboration', version: '2.0.0', uiApi: '9' as const, module: '/api/bundles/team-collaboration/ui.js?v=2.0.0&d=remote-tc-dup', contributions: [] },
  ]
  const resolved = resolveRemoteUiBundles(remoteBundles, localBundles)
  assert.deepEqual(resolved.map(b => b.id), ['account-access', 'team-collaboration'])
  assert.equal(resolved[0]!.module, '/api/bundles/account-access/ui.js?v=2.0.0&d=local-a', 'must adopt local descriptor module/version')
  assert.equal(resolved[1]!.module, '/api/bundles/team-collaboration/ui.js?v=2.0.0&d=local-tc')
})

caseTest('remote view avoids 404 for desktop-absent bundles, sanitizes module load errors, and streams cold-start 4-step deploy progress automatically', {
  category: 'unit',
  reason: 'Verifies end-to-end in Chromium: (1) switching to ?env=<id> intersects remote contributions with local Core UI bundles so desktop-absent bundles never fire 404 or show the warning banner; (2) genuine local UI module 404 formats a clean Chinese message without raw English dynamic import URL; (3) clicking Connect expands 4-step progress immediately and polls live stage transitions without manual refresh.',
  timeout: 45_000,
}, async () => {
  const f = await fixture([{ id: 'remote-work', version: '1.0.0', slots: [item('work', { hostPage: 'work', region: 'main' })] }])
  try {
    let connectPollCount = 0
    let allowStartStage = false
    let releaseConnect: (() => void) | undefined
    let failNextConnect = false
    const endpoints: Array<Record<string, any>> = [
      {
        config: {
          id: 'dev-container',
          name: '研发容器',
          kind: 'container',
          color: 'teal',
          ssh: { host: '192.0.2.55', user: 'dev' },
          allowAuthResolveEnv: false,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:00:00Z',
        },
        state: 'connected',
        deployStep: 'ready',
      },
      {
        config: {
          id: 'cold-box',
          name: '冷启容器',
          kind: 'container',
          color: 'indigo',
          ssh: { host: '192.0.2.66', user: 'dev' },
          allowAuthResolveEnv: false,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:00:00Z',
        },
        state: 'disconnected',
      },
    ]

    const absentUiRequests: string[] = []
    const missingIds = ['client-configuration', 'icode-bench', 'enterprise-connections', 'scm-platform', 'user-guide']
    let forceBrokenLocalWorkUi = false

    await f.page.route('**/api/bundles/contributions', async route => {
      const target = route.request().headers()['x-icode-remote-endpoint'] ?? 'local'
      const upstream = await route.fetch()
      const body = await upstream.json() as { bundles?: Array<Record<string, unknown>> }
      if (target === 'dev-container' && upstream.status() === 200 && Array.isArray(body.bundles)) {
        const extra = missingIds.map(id => ({
          id,
          version: '1.0.0',
          uiApi: '8',
          module: `/api/bundles/${id}/ui.js?v=1.0.0&d=remote-only`,
          contributions: [],
        }))
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ bundles: [...body.bundles, ...extra] }),
        })
        return
      }
      await route.fulfill({ status: upstream.status(), contentType: 'application/json', body: JSON.stringify(body) })
    })
    await f.page.route('**/api/bundles/*/ui.js*', async route => {
      const url = route.request().url()
      if (missingIds.some(id => url.includes(`/api/bundles/${id}/ui.js`))) {
        absentUiRequests.push(url)
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'bundle is not loaded' }) })
        return
      }
      if (forceBrokenLocalWorkUi && url.includes('/api/bundles/remote-work/ui.js')) {
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'bundle is not loaded' }) })
        return
      }
      await route.continue()
    })
    await f.page.route('**/api/remote-endpoints/cold-box/connect', async route => {
      if (failNextConnect) {
        endpoints[1].state = 'error'
        endpoints[1].deployStep = undefined
        endpoints[1].lastError = 'SSH 握手超时'
        await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'SSH 握手超时' }) })
        return
      }
      await new Promise<void>(resolve => { releaseConnect = resolve })
      endpoints[1].state = 'connected'
      endpoints[1].deployStep = 'ready'
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoint: endpoints[1] }) })
    })
    await f.page.route('**/api/remote-endpoints', async route => {
      if (releaseConnect && endpoints[1].state !== 'connected') {
        connectPollCount += 1
        if (!allowStartStage) {
          endpoints[1].state = 'syncing'
          endpoints[1].deployStep = 'sync'
        } else {
          endpoints[1].state = 'starting'
          endpoints[1].deployStep = 'start'
        }
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ endpoints }) })
    })

    await f.open('work')
    const footer = f.page.locator('.sidebar-foot')

    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    const switcher = f.page.getByRole('dialog', { name: '设备切换与管理' })
    const contributionsRead = await observeBrowserReads(f.page, { path: '/api/bundles/contributions' }, { path: '/api/bundles/contributions' })
    const remoteContributions = f.page.waitForResponse(res => res.url().includes('/api/bundles/contributions') && res.request().headers()['x-icode-remote-endpoint'] === 'dev-container')
    await switcher.getByText('研发容器', { exact: true }).click()
    await Promise.all([
      remoteContributions,
      f.page.locator('.remote-env-edge-bar[data-remote-endpoint="dev-container"]').waitFor(),
    ])
    await contributionsRead()
    assert.deepEqual(absentUiRequests, [], 'remote view must not request ui.js for desktop-absent bundles')
    assert.equal(await f.page.getByText('扩展同步未完成', { exact: true }).count(), 0, 'positive remote switch must not display extension error banner')

    await footer.getByRole('button', { name: '切换连接设备，当前：研发容器' }).click()
    await switcher.getByRole('button', { name: '连接 冷启容器' }).click()
    const progressStrip = switcher.getByRole('status', { name: '冷启容器 部署进度' })
    await progressStrip.waitFor({ timeout: 4_000 })
    await progressStrip.locator('.remote-deploy-step.active', { hasText: '建立通道' }).waitFor({ timeout: 4_000 })
    await progressStrip.locator('.remote-deploy-step.active', { hasText: '同步运行时' }).waitFor({ timeout: 8_000 })
    allowStartStage = true
    await progressStrip.locator('.remote-deploy-step.active', { hasText: '启动 Core' }).waitFor({ timeout: 8_000 })
    releaseConnect?.()
    releaseConnect = undefined
    await f.page.locator('.remote-env-edge-bar[data-remote-endpoint="cold-box"]').waitFor({ timeout: 8_000 })

    endpoints[1].state = 'disconnected'
    endpoints[1].deployStep = undefined
    failNextConnect = true
    await footer.getByRole('button', { name: '切换连接设备，当前：冷启容器' }).click()
    await switcher.getByText('本机', { exact: true }).click()
    await footer.getByRole('button', { name: '切换连接设备，当前：本机' }).click()
    await switcher.getByRole('button', { name: '刷新设备状态' }).click()
    await switcher.getByRole('button', { name: '连接 冷启容器' }).click()
    await switcher.getByText('连接失败', { exact: true }).waitFor({ timeout: 4_000 })
    assert.equal(await switcher.getByRole('status', { name: '冷启容器 部署进度' }).count(), 0)

    forceBrokenLocalWorkUi = true
    await f.page.reload()
    const banner = f.page.locator('.shell-inline-banner')
    await banner.waitFor({ timeout: 5_000 })
    const bannerText = await banner.textContent() ?? ''
    assert.ok(bannerText.includes('扩展前端模块加载失败'), `expected sanitized Chinese error, got: ${bannerText}`)
    assert.equal(bannerText.includes('Failed to fetch dynamically imported module'), false, `must not expose raw English dynamic import error: ${bannerText}`)
  } finally {
    await f.page.unrouteAll({ behavior: 'ignoreErrors' })
    await f.close()
  }
})

caseTest('Navigation failure on cloud-scoped route stays decoupled from extension sync banner and clears on local navigation', {
  category: 'unit',
  reason: 'Verifies installBrowserUiNavigation and useClientFramework keep navigation timeouts/rejections strictly separate from extensionError on both initial hydration and interactive clicks.',
  timeout: 30_000,
}, async () => {
  const f = await fixture([
    {
      id: 'nav-guard',
      version: '1',
      uiApi: '8',
      uiExtensions: {
        provides: [{ id: 'nav-guard.selection', version: 1 }],
        consumes: [],
        navigation: { state: 'nav-guard.selection', contextKeys: ['navGuardScope'] },
      },
      slots: [
        { id: 'home', slot: 'page', title: '工作台', hostPage: 'home', region: 'main' },
        { id: 'team-page', slot: 'page', title: '团队设置', hostPage: 'team-settings', region: 'main' },
      ],
      inlineModule: `
        export const version = '1';
        export const uiApi = '8';
        export const uiExtensions = {
          provides: [{ id: 'nav-guard.selection', version: 1 }],
          consumes: [],
          navigation: { state: 'nav-guard.selection', contextKeys: ['navGuardScope'] },
        };
        export const contributions = [
          { id: 'home', slot: 'page', title: '工作台', hostPage: 'home', region: 'main' },
          { id: 'team-page', slot: 'page', title: '团队设置', hostPage: 'team-settings', region: 'main' },
        ];
        export default function (_ctx, config) {
          const ref = { id: 'nav-guard.selection', version: 1 };
          const owner = config.provide(ref);
          owner.fail(Object.assign(new Error('business call exceeded its 10000ms budget'), { code: 'business-call-timeout' }));
          config.navigation(ref, {
            async prepare(location) {
              if (Object.hasOwn(location.params, 'team')) {
                throw Object.assign(new Error('business call exceeded its 10000ms budget'), { code: 'business-call-timeout' });
              }
              return { commit() {} };
            },
            context: () => ({}),
          });
          return contributions.map(config.register);
        }
        export function mount(container, context) {
          if (context.contributionId === 'home') {
            container.innerHTML = '<div data-nav-home><a href="#team-settings?team=team-1">打开指定团队</a><a href="#settings">本地设置</a></div>';
          } else {
            container.innerHTML = '<div data-nav-team-offline>团队离线页正文</div>';
          }
          return () => container.replaceChildren();
        }
      `,
    },
  ])
  try {
    await f.open('team-settings?team=team-1')
    await f.page.locator('[data-nav-team-offline]').waitFor()
    await f.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 150)))
    assert.equal(await f.page.getByText('扩展同步未完成', { exact: true }).count(), 0, 'initial navigation failure must never trigger 扩展同步未完成')
    assert.equal(await f.page.locator('[data-navigation-error="true"]').count(), 0, 'initial hydration failure does not stack redundant shell banner over page body')

    await f.page.getByRole('link', { name: '工作台', exact: true }).click()
    await f.page.locator('[data-nav-home]').waitFor()

    await f.page.getByRole('link', { name: '打开指定团队', exact: true }).click()
    const navBanner = f.page.locator('[data-navigation-error="true"]')
    await navBanner.waitFor()
    const navText = await navBanner.textContent() ?? ''
    assert.ok(navText.includes('页面切换未完成') && navText.includes('云端服务暂不可达'), `expected friendly offline navigation banner, got: ${navText}`)
    assert.equal(await f.page.getByText('扩展同步未完成', { exact: true }).count(), 0, 'interactive navigation failure must never trigger 扩展同步未完成')

    await f.page.getByRole('link', { name: '本地设置', exact: true }).click()
    await navBanner.waitFor({ state: 'hidden' })
  } finally {
    await f.close()
  }
})

caseTest('Sidebar footer shows client version inline with device, full version on hover, clickable avatar and visible affordances', {
  category: 'unit',
  reason: 'Real Shell in Chromium verifies sidebar footer client version visibility, hover tooltip for long/modified versions, avatar click navigation to account, and always-visible row chevrons.',
  timeout: 60_000,
}, async () => {
  const f = await fixture([{ id: 'profile', version: '1', slots: [item('home', { hostPage: 'home', title: '工作台内容' }), item('info', { hostPage: 'account', title: '个人信息' })] }])
  try {
    f.control.productVersion = { version: '1.4.2-test.20261217', status: 'modified', differences: ['team-collaboration'] }
    await f.page.addInitScript(() => {
      localStorage.setItem('teams.account.profile', JSON.stringify({ nickname: '周宇', color: 'rgb(79, 70, 229)' }))
    })
    await f.open('home')
    const footer = f.page.locator('.framework-sidebar .sidebar-foot')
    const deviceTrigger = footer.getByRole('button', { name: '切换连接设备，当前：本机', exact: true })
    await deviceTrigger.waitFor()
    assert.equal(await deviceTrigger.getAttribute('data-client-version'), 'v1.4.2-test.20261217')
    await assertLocatorText(deviceTrigger.locator('.sidebar-device-name'), '本机')
    await assertLocatorText(deviceTrigger.locator('.sidebar-device-version'), 'v1.4.2-test.20261217')
    assert.equal(await deviceTrigger.locator('.sidebar-version-modified-dot').count(), 1)

    const chevronOpacities = await footer.evaluate(el => ({
      profile: Number(getComputedStyle(el.querySelector('.sidebar-row-chevron')!).opacity),
      device: Number(getComputedStyle(el.querySelector('.sidebar-device-chevron')!).opacity),
    }))
    assert.ok(chevronOpacities.profile > 0.5, `profile chevron should be visible at rest, got ${chevronOpacities.profile}`)
    assert.ok(chevronOpacities.device > 0.5, `device triangle should be visible at rest, got ${chevronOpacities.device}`)

    await deviceTrigger.locator('.sidebar-device-summary').hover()
    await f.page.getByRole('tooltip', { name: '本机 · 客户端版本 v1.4.2-test.20261217 · 组件有差异（team-collaboration）', exact: true }).waitFor()

    const profileLink = footer.getByRole('link', { name: '个人信息与设置', exact: true })
    await assertLocatorText(profileLink, '周宇')
    await footer.locator('.sidebar-identity-card .avatar').click()
    await f.page.getByText('profile:info@1', { exact: true }).waitFor()
    assert.equal(await profileLink.getAttribute('aria-current'), 'page')

    await deviceTrigger.click()
    const switcher = f.page.getByRole('dialog', { name: '设备切换与管理' })
    await assertLocatorText(switcher.locator('.remote-endpoint-version'), 'v1.4.2-test.20261217')
    await deviceTrigger.click()
    await f.page.getByRole('button', { name: '系统菜单', exact: true }).click()
    await f.page.getByText('正式环境 · v1.4.2-test.20261217', { exact: true }).waitFor()
  } finally {
    await f.close()
  }
})

caseTest('context menu preserves object actions, native editing and selection', {
  category: 'unit', reason: 'Exercise the shell and a separately bundled DOM plugin across real browser pointer and keyboard events.',
}, async () => {
  const f = await fixture([])
  try {
    const { page } = f
    await page.goto(f.origin)
    await page.locator('.ant-app').waitFor()
    const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
      import { openContextMenu } from './framework/client/ui/src/contracts/context-menu.ts'
      const row = document.createElement('div')
      row.id = 'probe-row'
      row.style.cssText = 'position:fixed;bottom:0;right:0;z-index:1000;background:white'
      row.innerHTML = '<input><a href="#test">link</a><span>object</span>'
      document.body.append(row)
      row.oncontextmenu = event => openContextMenu(event, [
        { key: 'open', label: '打开对象', onClick: () => row.dataset.open = 'yes' },
        { key: 'edit', label: '编辑对象', disabled: true, onClick: () => row.dataset.open = 'invalid' },
      ])
    ` }, bundle: true, write: false, platform: 'browser' })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const row = page.locator('#probe-row')
    const target = row.locator('span')
    const menu = page.getByRole('menu', { name: '快捷操作' })
    await target.click({ button: 'right' })
    await menu.waitFor()
    assert.ok(await menu.evaluate(element => {
      const rect = element.getBoundingClientRect()
      return rect.right <= innerWidth && rect.bottom <= innerHeight
    }))
    await assertLocatorAttribute(menu.getByRole('menuitem', { name: '编辑对象' }), 'aria-disabled', 'true')
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    await target.click({ button: 'right' })
    await menu.getByText('打开对象').click()
    await assertLocatorAttribute(row, 'data-open', 'yes')
    await menu.waitFor({ state: 'hidden' })
    assert.deepEqual(await row.evaluate(element => {
      const results = ['input', 'a', 'span'].map(selector => element.querySelector(selector)!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: selector === 'span' }),
      ))
      const span = element.querySelector('span')!
      getSelection()!.selectAllChildren(span)
      return [...results, span.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))]
    }), [true, true, true, true])
  } finally { await f.close() }
})

caseTest('hover copy with native context menu copies visible values and declared sources without taking over protected content', {
  category: 'unit', reason: 'Verify clipboard payloads and native menu boundaries across DOM, modal and embedded documents.',
}, async () => {
  const f = await fixture([])
  try {
    const { page } = f
    await page.clock.install()
    await page.goto(f.origin)
    await page.locator('.ant-app').waitFor()
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
      import { textCopy, bindMarkdownCopy, bindViewerCopy } from './framework/client/ui/src/contracts/context-menu.ts'
      const dialog = document.body.appendChild(document.createElement('dialog'))
      dialog.innerHTML = '<table><tr><td><span>字段值</span></td></tr></table><article><p>正文<strong>内容</strong></p><pre><code>  a &lt; b</code></pre></article><div data-no-copy><span>敏感</span></div><button>操作</button><span id="short">abc…</span><iframe></iframe>'
      const article = dialog.querySelector('article')
      bindMarkdownCopy(article, 'old')
      bindMarkdownCopy(article, '正文**内容**')
      const frame = dialog.querySelector('iframe')
      bindViewerCopy(frame)
      frame.srcdoc = '<p>轨迹</p>'
      textCopy([{label:'复制编号',copy:'abc1234567890'}],{preview:true})(dialog.querySelector('#short'))
      dialog.showModal()
    ` }, bundle: true, write: false, platform: 'browser' })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const dialog = page.locator('dialog[open]')
    const copy = async (label: string, expected: string) => {
      await dialog.getByRole('button', { name: label, exact: true }).click()
      await page.waitForFunction(async text => (await navigator.clipboard.readText()) === text, expected)
    }
    const popup = dialog.locator('[data-text-copy]')
    await dialog.locator('#short').hover()
    await popup.getByText('abc1234567890').waitFor()
    await popup.hover()
    await copy('复制编号', 'abc1234567890')
    await popup.locator('.anticon-check').waitFor()
    await dialog.getByText('操作', { exact: true }).hover()
    await popup.waitFor({ state: 'hidden' })
    await dialog.locator('[data-no-copy] span').hover()
    await page.clock.runFor(430)
    await assertLocatorCount(popup, 0)
    await dialog.locator('td span').hover()
    await copy('复制单元格内容', '字段值')
    await dialog.locator('strong').hover()
    await copy('复制段落', '正文内容')
    await dialog.locator('code').hover()
    await copy('复制代码', '  a < b')
    await dialog.locator('strong').hover()
    await copy('复制 Markdown', '正文**内容**')
    await dialog.frameLocator('iframe').getByText('轨迹').hover()
    await copy('复制段落', '轨迹')
    assert.equal(await dialog.locator('[data-no-copy] span').evaluate(element =>
      element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))), true)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText() { return Promise.reject(new Error('denied')) } },
    }))
    await dialog.locator('td span').hover()
    await dialog.getByRole('button', { name: '复制单元格内容' }).click()
    await dialog.getByText('复制失败，请检查剪贴板权限').waitFor()
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
    await dialog.locator('td span').hover()
    await dialog.getByRole('button', { name: '复制单元格内容' }).click()
    await dialog.getByText('当前环境不支持复制').waitFor()
  } finally { await f.close() }
})
