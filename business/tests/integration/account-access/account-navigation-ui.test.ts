// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {caseTest, checkpoint as assert} from '../../../../engineering/testing/flow-test.js'
import {build} from 'esbuild'
import { launchTestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import {createServer} from 'node:http'
import {once} from 'node:events'

caseTest('Teams account navigation redirects logged-out routes, returns after login, and keeps connection failures distinct', {category:'unit', reason:'Real browser exercises the account plugin navigation lifecycle against controlled HTTP identity responses.', timeout:60_000}, async()=>{
  let authenticated=false, failed=false, invalid=false
  let statusRequests=0
  const source=await build({stdin:{contents:`import {installAccountNavigationGuard} from './business/foundation/account-access/src/client/ui/index.ts';
import {installAccountIdentity,uiExtensions} from './business/foundation/account-access/src/client/ui/identity-provider.ts';
import {UiStateRuntime} from './framework/client/ui/src/ui-state-runtime.ts';
import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
const runtime=new UiStateRuntime(),lease=runtime.prepare('account-access',uiExtensions);
const config={register(){return()=>{}},state:lease.access,provide:lease.provide.bind(lease),onRefresh:lease.onRefresh.bind(lease),navigation:lease.navigation.bind(lease),navigate:{async go(hash){location.hash=hash;return true}},observation:browserObservation,signal:lease.controller.signal};
installAccountIdentity(config);runtime.activate(lease);const dispose=installAccountNavigationGuard(config);
window.disposeGuard=()=>{dispose();lease.dispose()};
document.querySelector('[data-login]').onclick=async()=>{await fetch('/fixture-login',{method:'POST'});window.dispatchEvent(new Event('teams-account-session-changed'))};document.querySelector('[data-check]').onclick=()=>window.dispatchEvent(new Event('teams-account-session-changed'));document.querySelector('[data-dispose]').onclick=()=>window.disposeGuard();`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
  const server=createServer(async(req,res)=>{
    if(req.url==='/app.js'){res.setHeader('content-type','text/javascript');res.end(source.outputFiles[0].text);return}
    if(req.url==='/fixture-login'){authenticated=true;res.end('{}');return}
    if(req.url==='/api/bundles/account-access/call'){
      let body='';for await(const chunk of req)body+=chunk;const action=JSON.parse(body).action;
      if(action==='status')statusRequests++;
      res.setHeader('content-type','application/json');res.statusCode=failed?503:200;
      const result=action==='request-identity'?{contractVersion:1,subject:'fixture-user-id',serviceBindingId:'sha256:'+'a'.repeat(64)}:{account:invalid?undefined:authenticated?{userId:'fixture-user-id',username:'fixture-user'}:null};
      res.end(JSON.stringify(failed?{error:'fixture backend disconnected'}:{result}));return
    }
    res.setHeader('content-type','text/html');res.end('<button data-login>Fixture login</button><button data-check>Check account</button><button data-dispose>Dispose guard</button><script type="module" src="/app.js"></script>')
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser(), page=await browser.newPage()
  const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`
  try{
    await page.goto(origin+'/#agent');await page.waitForURL('**/#account')
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('teams.account.return-route')),'#agent')
    await page.getByRole('button',{name:'Fixture login'}).click();await page.waitForURL('**/#agent')
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('teams.account.return-route')),null)
    const beforeNavigation=statusRequests
    for(const route of ['#projects','#home','#agent']) {
      await page.evaluate(hash=>new Promise<void>(resolve=>{
        window.addEventListener('hashchange',()=>queueMicrotask(resolve),{once:true});location.hash=hash
      }),route)
    }
    assert.equal(statusRequests,beforeNavigation,'switching modules reuses the confirmed navigation state')
    assert.equal(await page.getByText('正在检查登录状态…',{exact:true}).count(),0)
    await page.getByRole('button',{name:'Check account'}).click();
    await page.waitForFunction(()=>document.querySelector('[role=alert]')===null);
    assert.ok(statusRequests >= beforeNavigation,'explicit refresh reads real identity without changing navigation');
    await page.evaluate(()=>{location.hash='#agent'})
    authenticated=false;failed=true
    await page.getByRole('button',{name:'Check account'}).click();await page.getByRole('alert').waitFor()
    assert.equal(new URL(page.url()).hash,'#agent')
    await assertLocatorInnerText(page.getByRole('alert'), /fixture backend disconnected/)
    failed=false;invalid=true
    await page.getByRole('button',{name:'重试',exact:true}).click();await page.getByText(/账号状态缺少真实主体/).waitFor()
    assert.equal(new URL(page.url()).hash,'#agent')
    invalid=false
    await page.getByRole('button',{name:'重试',exact:true}).click();await page.waitForURL('**/#account')
    await page.getByRole('button',{name:'Dispose guard'}).click();await page.getByRole('button',{name:'Fixture login'}).click()
    assert.equal(new URL(page.url()).hash,'#account')
  }finally{await browser.close();await new Promise<void>(r=>server.close(()=>r()))}
})

caseTest('Account registration distinguishes a saved account from failed device binding', {category:'unit', reason:'Browser fixture verifies that both registration and OAuth completion reload through the startup gate once the session is committed even when device binding fails, then surface status.deviceBindError persistently across remounts until claim-device succeeds.', timeout:60_000}, async()=>{
  let account: { userId: string; username: string } | null = null, oauthStage: 'awaiting-completion' | undefined, deviceBindError: string | undefined, pageLoads = 0
  const source=await build({stdin:{contents:`import {mount} from './business/foundation/account-access/src/client/ui/index.ts'; import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
import {installAccountIdentity,uiExtensions} from './business/foundation/account-access/src/client/ui/identity-provider.ts';
import {UiStateRuntime} from './framework/client/ui/src/ui-state-runtime.ts';
const runtime=new UiStateRuntime(),lease=runtime.prepare('account-access',uiExtensions);
installAccountIdentity({state:lease.access,provide:lease.provide.bind(lease),onRefresh:lease.onRefresh.bind(lease),observation:browserObservation,signal:lease.controller.signal});
runtime.activate(lease);
let unmount: (() => void) | undefined;
const mountPage = () => { unmount?.(); const controller = new AbortController(); const cleanup = mount(document.querySelector('main')!,{state:lease.access,observation:browserObservation,signal:controller.signal,setDirty(){},reportError(){},contributionId:'fixture',preview:false}); unmount = () => { controller.abort(); cleanup?.(); }; };
(window as any).remountAccount = mountPage;
mountPage();`,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
  const server=createServer(async(req,res)=>{
    if(req.url==='/app.js'){res.setHeader('content-type','text/javascript');res.end(source.outputFiles[0].text);return}
    if(req.url==='/api/bundles/account-access/call'||req.url==='/api/bundles/account-access/call-bound'){
      let text='';for await(const chunk of req)text+=chunk
      const command=JSON.parse(text);res.setHeader('content-type','application/json')
      const identity = { contractVersion: 1, subject: account?.userId, serviceBindingId: 'sha256:' + 'a'.repeat(64) }
      if (command.action === 'request-identity' && account) { res.end(JSON.stringify({ result: identity })); return }
      if (command.action === 'profile-get' || command.action === 'avatar-image') {
        assert.equal(req.url, '/api/bundles/account-access/call-bound')
        assert.deepEqual(JSON.parse(String(req.headers['x-icode-expected-identity'])), identity)
        res.end(JSON.stringify({ result: command.action === 'avatar-image' ? null : { ...account, confirmationRequired: false, directoryConfigured: false, enterpriseIdentity: false } }))
        return
      }
      if(command.action==='register'){account={userId:'fixture-id',username:'fixture-user'};deviceBindError='账号已登录，但当前设备绑定失败：unauthorized';res.statusCode=400;res.end(JSON.stringify({error:deviceBindError}));return}
      if(command.action==='oauth-login'){oauthStage='awaiting-completion';res.end(JSON.stringify({result:{oauth:oauthStage,authorizeUrl:'https://idp.fixture.example/authorize'}}));return}
      if(command.action==='oauth-complete'){account={userId:'oauth-id',username:'oauth-user'};oauthStage=undefined;deviceBindError='账号已登录，但当前设备绑定失败：oauth-bind-failed';res.statusCode=400;res.end(JSON.stringify({error:deviceBindError}));return}
      if(command.action==='claim-device'){deviceBindError=undefined;res.end(JSON.stringify({result:{account,device:{bound:true}}}));return}
      if (!['status', 'login-methods'].includes(command.action)) { res.writeHead(400).end('{"error":"unexpected action"}'); return }
      res.end(JSON.stringify({result:command.action==='login-methods'?[{id:'local',kind:'local',name:'账号密码'},{id:'oauth',kind:'oauth2',name:'W3'}]:{account,...(account&&deviceBindError?{deviceBindError}:{}),...(oauthStage&&!account?{oauth:oauthStage}:{})}}));return
    }
    if(req.url==='/favicon.ico'){res.statusCode=204;res.end();return}
    if(req.url==='/')pageLoads++
    res.setHeader('content-type','text/html');res.end('<main></main><script type="module" src="/app.js"></script>')
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser(),page=await browser.newPage()
  try{
    await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
    await page.evaluate(()=>sessionStorage.setItem('teams.account.return-route','#projects'))
    await page.locator('[data-method="local"]').click()
    assert.equal(await page.locator('[data-action="register"]').getAttribute('class'),'ui-button')
    assert.equal(await page.locator('[data-action="back"]').getAttribute('class'),'ui-button')
    await page.locator('[name=username]').fill('fixture-user');await page.locator('[name=password]').fill('fixture-password')
    await page.getByRole('button',{name:'注册新账号',exact:true}).click()
    await page.locator('[data-account-status]').waitFor()
    assert.equal(pageLoads,2,'committed session reloads back through the startup gate even when device binding fails')
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('teams.account.return-route')),null,'return-route is cleared so the binding error stays visible after reload')
    await assertLocatorInnerText(page.locator('[data-status]'), /账号已登录，但当前设备绑定失败：unauthorized/)
    await page.evaluate(()=>(window as any).remountAccount())
    await page.locator('[data-account-status]').waitFor()
    await assertLocatorInnerText(page.locator('[data-status]'), /账号已登录，但当前设备绑定失败：unauthorized/, 'deviceBindError survives page remounts')
    assert.equal(await page.getByRole('button',{name:'绑定当前设备',exact:true}).count(),1)
    assert.equal(await page.locator('[name=password]').count(),0)
    await page.getByRole('button',{name:'绑定当前设备',exact:true}).click()
    await page.getByText(/当前设备已绑定到 fixture-user/).waitFor()
    await page.evaluate(()=>(window as any).remountAccount())
    await page.locator('[data-account-status]').waitFor()
    assert.equal(await page.locator('[data-status]').isHidden(),true,'cleared deviceBindError stays cleared after remount')
    account=null;deviceBindError=undefined
    await page.clock.install()
    await page.reload()
    await page.locator('[data-method="oauth"]').click()
    await page.locator('[data-oauth-login]').click()
    await page.clock.runFor(2_000)
    await page.locator('[data-account-status]').waitFor()
    assert.equal(pageLoads,4,'OAuth session commit with failed device binding also reloads through the startup gate')
    await assertLocatorInnerText(page.locator('[data-status]'), /账号已登录，但当前设备绑定失败：oauth-bind-failed/)
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})


caseTest('Account identity stays pending during core-starting 503 and recovers on refresh, while other 503 errors fail explicitly', {
  category: 'unit',
  reason: 'Verifies that accountIdentityState treats 503 code=core-starting and in-flight deviceBindingPending as pending without prematurely publishing identity, recovers when binding settles or Core ready triggers onRefresh, and keeps unrelated 503/500 errors as explicit failures.',
  timeout: 60_000,
}, async () => {
  let mode: 'core-starting' | 'binding' | 'ready' | 'other-503' = 'core-starting'
  const source = await build({
    stdin: {
      contents: `import { installAccountIdentity, uiExtensions } from './business/foundation/account-access/src/client/ui/identity-provider.ts';
import { accountIdentityState } from './business/foundation/account-access/src/contract.ts';
import { UiStateRuntime } from './framework/client/ui/src/ui-state-runtime.ts';
import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts';
const runtime = new UiStateRuntime(), lease = runtime.prepare('account-access', uiExtensions);
// The runtime coalesces consecutive pending snapshots. Observe the actual owner
// notification after each response, even when the rendered text stays identical.
let pendingReports = 0;
const provide = (ref, handle) => {
  const owner = lease.provide(ref, handle);
  return { ...owner, pending() { owner.pending(); document.getElementById('status').dataset.pending = String(++pendingReports) } };
};
const config = { register(){ return () => {} }, state: lease.access, provide, onRefresh: lease.onRefresh.bind(lease), navigation: lease.navigation.bind(lease), navigate: { async go(){ return true } }, observation: browserObservation, signal: lease.controller.signal };
installAccountIdentity(config); runtime.activate(lease);
const statusEl = document.getElementById('status')!;
const render = () => { const snap = runtime.read(accountIdentityState); statusEl.textContent = JSON.stringify({ status: snap.status, error: snap.status === 'ready' ? undefined : snap.error, subject: snap.status === 'ready' ? snap.value.identity?.subject : undefined }); };
runtime.subscribe(render); render();
(window as any).triggerRefresh = () => lease.refresh();`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true, write: false, format:'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' },
  })
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(source.outputFiles[0].text); return }
    if (req.url === '/api/bundles/account-access/call') {
      let body = ''; for await (const chunk of req) body += chunk
      const action = JSON.parse(body).action
      res.setHeader('content-type', 'application/json')
      if (mode === 'core-starting') {
        res.statusCode = 503
        res.end(JSON.stringify({ code: 'core-starting', error: 'Core is starting and initializing plugins' }))
        return
      }
      if (mode === 'other-503') {
        res.statusCode = 503
        res.end(JSON.stringify({ error: 'unrelated backend 503' }))
        return
      }
      const result = action === 'request-identity'
        ? { contractVersion: 1, subject: 'u-recover', serviceBindingId: 'sha256:' + 'b'.repeat(64) }
        : { account: { userId: 'u-recover', username: 'recover-user' }, ...(mode === 'binding' ? { deviceBindingPending: true } : {}) }
      res.end(JSON.stringify({ result }))
      return
    }
    res.setHeader('content-type', 'text/html')
    res.end('<pre id="status"></pre><script type="module" src="/app.js"></script>')
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage()
  try {
    const startup503 = page.waitForResponse(response => response.status() === 503)
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await startup503
    await page.locator('#status[data-pending="1"]').waitFor()
    const duringStartup = JSON.parse(await page.locator('#status').innerText()) as { status: string; error?: string }
    assert.equal(duringStartup.status, 'pending', 'core-starting 503 must keep accountIdentityState pending, not failed')
    mode = 'binding'
    const bindingResponse = page.waitForResponse(response => response.url().endsWith('/api/bundles/account-access/call') && response.status() === 200)
    await page.evaluate(() => (window as any).triggerRefresh())
    await bindingResponse
    await page.waitForFunction(() => Number(document.getElementById('status')!.dataset.pending) >= 2)
    const duringBinding = JSON.parse(await page.locator('#status').innerText()) as { status: string; subject?: string }
    assert.equal(duringBinding.status, 'pending', 'deviceBindingPending keeps accountIdentityState pending so navigation guards cannot race bindDevice')
    mode = 'ready'
    await page.waitForFunction(() => JSON.parse(document.getElementById('status')!.textContent!).status === 'ready')
    const recovered = JSON.parse(await page.locator('#status').innerText()) as { status: string; subject?: string }
    assert.equal(recovered.subject, 'u-recover')
    mode = 'other-503'
    await page.evaluate(() => (window as any).triggerRefresh())
    await page.waitForFunction(() => JSON.parse(document.getElementById('status')!.textContent!).status === 'failed')
    const failed = JSON.parse(await page.locator('#status').innerText()) as { status: string; error?: string }
    assert.match(failed.error ?? '', /unrelated backend 503/, 'unrelated 503 without code=core-starting must fail explicitly')
  } finally { await browser.close(); await new Promise<void>(r => server.close(() => r())) }
})
