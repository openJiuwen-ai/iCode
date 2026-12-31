// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { designSystemCss } from '../../../../framework/client/ui/src/design-system.js'

caseTest('iCode installation guide shows the config directory and submits an offline package installation without an install-location field', { category: 'unit', reason: 'A controlled browser fixture verifies the installation guide form and its submitted native request without installing user software.', timeout: 30_000 }, async () => {
  const bundle = await build({ stdin: { contents: `import { mount } from './business/domain/agent-adapter-icode/src/client/ui/lifecycle.ts'; window.requests=[]; mount(document.querySelector('main'), {signal:new AbortController().signal,setDirty(){},reportError(error){throw error}}, undefined, {view:'install',async request(input){window.requests.push(input); if(input.action==='status')return {status:{installed:location.search.includes('upgrade'),versionKnown:location.search.includes('upgrade'),version:location.search.includes('upgrade')?'0.9.0':undefined,platform:'macos-aarch64',installation:{entry:'/users/test/.local/bin/icode',configDirectory:'/users/test/.chrys'},operation:window.currentOperation,discovery:{state:'none',installations:[]}}}; if(input.action==='operation-current')return {operation:window.currentOperation,active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:!!window.currentOperation,resume:!!window.currentOperation,abandon:!!window.currentOperation,reconcile:false}}; if(input.action==='catalog')return {releases:[{version:'1.0.0',publishedAt:'2026-10-06',artifacts:[{id:'1.0.0:macos-aarch64',platform:'macos-aarch64',fileName:'icode-1.0.0-macos-aarch64.tar.gz',sha256:'${'a'.repeat(64)}',size:1024}]}]}; if(input.action==='upgrade'||input.action==='operation'){window.currentOperation={id:'fixture',requestId:input.requestId,previousMethod:'none',installationEntry:'/users/test/.local/bin/icode',cleanupComplete:true,installationEffect:'unchanged',state:'finished',result:'failed',toVersion:'1.0.0',startedAt:'2026-10-06',error:'fixture stops before installation'};return {operation:window.currentOperation}}; if(input.action==='operation-diagnostics')return {operationId:input.operationId,state:'finished',result:'failed',summary:{stage:'准备安装',cause:'安装未完成',installation:'未更改原安装',nextAction:'继续升级'},error:window.currentOperation.error,related:[],text:''};throw Error(input.action)}});`, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer((req, res) => { if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(bundle.outputFiles[0].text) } else { res.setHeader('content-type', 'text/html'); res.end(`<style>${designSystemCss}</style><main></main><script type="module" src="/app.js"></script>`) } })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(); const page = await browser.newPage(); page.setDefaultTimeout(5000); page.on('pageerror', error => process.stderr.write(error.stack + '\n'))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    await page.goto(base)
    await page.waitForFunction(() => (document.querySelector('[data-version-field] select') as HTMLSelectElement)?.value === '1.0.0')
    assert.equal(await page.locator('[name=installDirectory]').count(), 0, 'the guide offers no install directory input')
    assert.equal(await page.locator('[data-form] select[name=method]').count(), 0, 'the guide offers no install source')
    assert.equal(await page.locator('[data-install-data]').isVisible(), false)
    await page.getByText('安装说明', { exact: true }).click()
    await assertLocatorInnerText(page.locator('[data-install-data]'), /配置与会话使用 \/users\/test\/\.chrys/)
    await page.locator('[data-form] button[type=submit]').click()
    await page.locator('[data-upgrade-task]').getByRole('heading', { name: '上次安装未完成', exact: true }).waitFor()
    assert.equal(await page.locator('[data-operation]').isVisible(), false)
    await page.getByText('上次安装详情', { exact: true }).click()
    await page.locator('[data-operation]').filter({hasText:'安装未完成'}).waitFor()
    await page.locator('[data-upgrade-task]').getByRole('button', { name: '查看技术详情', exact: true }).click()
    await page.locator('[data-technical-detail]').filter({hasText:'fixture stops before installation'}).waitFor()
    await page.getByRole('button',{name:'查看诊断',exact:true}).click()
    await page.getByText('技术日志',{exact:true}).click()
    await page.locator('[data-technical-log]').filter({hasText:'fixture stops before installation'}).waitFor()
    await page.getByRole('dialog',{name:'升级诊断'}).getByRole('button',{name:'关闭',exact:true}).click()
    const submitted = await page.evaluate(() => (window as any).requests.find((input: any) => input.action === 'upgrade'))
    assert.equal(submitted.version, '1.0.0')
    assert.equal(Object.hasOwn(submitted, 'installDirectory'), false, 'the offline installation carries no install directory')
    assert.equal(Object.hasOwn(submitted, 'method'), false, 'the offline installation carries no install method')
    await page.locator('[data-upgrade-task]').getByRole('button', { name: '重试升级', exact: true }).click()
    await page.waitForFunction(() => (window as any).requests.filter((input: any) => input.action === 'upgrade').length === 2)
    const retried = await page.evaluate(() => (window as any).requests.filter((input: any) => input.action === 'upgrade').at(-1))
    assert.equal(retried.expectedEntry, null, 'a failed first installation still expects no adopted instance')
    assert.equal(retried.retryOf, 'fixture')
    assert.notEqual(retried.requestId, submitted.requestId, 'an explicit retry is distinct from resending an unknown request')
    await page.goto(`${base}/?upgrade`)
    await page.getByText('当前版本：0.9.0', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '升级 iCode', exact: true }).isVisible(), true)
    assert.equal(await page.locator('[data-install-location]').count(), 0)
    assert.equal(await page.locator('[data-form] label').first().getAttribute('data-version-field'), '')
    await assertLocatorInnerText(page.locator('[data-form] label[data-version-field]'), '目标版本\n1.0.0')
  } finally { await browser.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
})
