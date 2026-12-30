// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { formatActionError } from '../../../domain/agent-adapter-icode/src/client/ui/upgrade-feedback.js'
import { build } from 'esbuild'
import { upgradeFailure } from '../../../domain/agent-adapter-icode/src/client/upgrade-messages.js'
import { upgradePresentation } from '../../../domain/agent-adapter-icode/src/client/ui/upgrade-presentation.js'
import { launchTestBrowser, assertLocatorInnerText, assertLocatorText, assertLocatorAttribute, assertLocatorDisabled, assertLocatorCount, assertLocatorHidden } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { decodeTeamsOtlp } from '../../../../observability/telemetry/src/otlp.js'
import { designSystemCss } from '../../../../framework/client/ui/src/design-system.js'
import { chrysHttpArchiveFixtureOrigin } from '../../support/chrys-archive-transport.js'

flowTest('iCode UI unwraps Core responses for status, catalog, upgrade and polling', { category: 'business', timeout: 60_000 }, async flow => {
  const bundle = await build({ stdin: { contents: "import { mount } from './business/domain/agent-adapter-icode/src/client/ui/lifecycle.ts'; import { browserObservation, setBrowserTelemetryTestHook } from './observability/telemetry/src/adapters/browser/telemetry.ts'; window.records=[]; setBrowserTelemetryTestHook(record=>window.records.push(record)); mount(document.querySelector('main'), { observation:browserObservation, contributionId:'test', device:'local', preview:false, signal:new AbortController().signal, setDirty(value) { window.dirty=value }, reportError(error) { throw error } });", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const telemetry: TelemetryRecord[] = []
  const transportedTelemetry: TelemetryRecord[] = []
  const actions: Array<Record<string, unknown>> = []
  const entry = '/isolated/chrys-a'
  const installation = (path: string) => ({ entry: path, target: path, method: 'pyapp', owner: 'user', version: '1.0.0', paths: { config: { path: '/isolated/.chrys', confidence: 'verified' } } })
  let failedOperation = { startedAt: '2026-09-07T00:00:00.000Z', installationEntry: entry, id: 'op-1', toVersion: '2.0.0', state: 'finished', result: 'failed', installationEffect: 'unchanged', cleanupComplete: true, failedStep: 'download', error: 'iCode artifact download failed (502)', recoveryPath: '/isolated/previous-chrys' }
  const blockedStart = new Date(Date.now() - 3 * 60_000 - 5_000).toISOString()
  const blockedOperation = {
    startedAt: blockedStart,
    installationEntry: entry,
    id: 'op-wait',
    toVersion: '2.0.0',
    state: 'preparing', step: 'wait',
    idleWait: {
      owner: '/isolated/home',
      startedAt: blockedStart,
      checkedAt: blockedStart,
      deadline: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      blockers: [{ pid: 4321, executable: 'icode.exe', reason: 'injected', sessions:[{id:'3320093d-497a-4000-8000-123456789abc',title:'修复登录问题',cwd:'/work/project'}] }],
    },
  }
  let blocked = false
  let requestId: unknown
  let failed = false
  let httpError = false
  let indeterminate = false
  let multiple = false
  let resumeActive = false
  let resumed = false
  let reviewed: Record<string, unknown> | undefined
  let catalogState: 'published' | 'withdrawn' | 'unusable' = 'published'
  let catalogOrigin=chrysHttpArchiveFixtureOrigin
  let artifactOrigin=catalogOrigin
  const release = (version: string, platform = 'macos-aarch64') => ({ version, publishedAt: version === '2.0.0' ? '2026-09-07T00:00:00Z' : '2026-09-08T00:00:00Z', artifacts: [{ id: `${version}:${platform}`, platform, fileName: 'chrys.tar.gz', size: 1, sha256: 'a'.repeat(64),url:artifactOrigin+'/package' }] })
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); return res.end(bundle.outputFiles[0].text) }
    if (req.method !== 'POST') { res.setHeader('content-type', 'text/html'); return res.end(`<style>${designSystemCss}</style><main></main><script type="module" src="/app.js"></script>`) }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.startsWith('/api/otlp/')) {
        transportedTelemetry.push(...decodeTeamsOtlp(JSON.parse(body), req.url.endsWith('/traces') ? 'traces' : 'logs', 'local'))
        return res.end('{}')
      }
      const input = JSON.parse(body) as Record<string, unknown>
      actions.push(input)
      if (httpError) { res.writeHead(403); return res.end(JSON.stringify({ error: 'access denied' })) }
      let result: unknown
      if (input.action === 'status') result = { status: { installed: true, versionKnown: true, version: resumed ? '2.0.0' : '1.0.0', platform: 'macos-aarch64', discovery: { state: multiple ? 'multiple' : 'selected', selected: multiple ? undefined : entry, installations: multiple ? [installation(entry), installation('/isolated/chrys-b')] : [installation(entry)] }, ...(indeterminate ? { observation: { enabled: true, inFlight: 1, pending: 4, failed: 2, dropped: 3 } } : {}), ...(blocked ? { operation: blockedOperation } : resumeActive ? { operation: { ...failedOperation, state: resumed ? 'finished' : 'preparing', result: resumed ? 'completed' : undefined, step: resumed ? undefined : 'download', actualVersion: resumed ? '2.0.0' : undefined, error: undefined } } : failed ? { operation: reviewed ?? (indeterminate ? { ...failedOperation, state: 'installing', result: undefined, failedStep: 'install' } : failedOperation) } : {}) } }
      else if (input.action === 'catalog' && indeterminate) { res.writeHead(503); return res.end(JSON.stringify({ error: 'catalog unavailable' })) }
      else if (input.action === 'catalog') result = { archiveOrigin:catalogOrigin, releases: catalogState === 'unusable' ? [release('2.6.0', 'windows-x86_64')] : catalogState === 'withdrawn' ? [release('2.0.0'), release('2.1.0')] : [release('2.0.0'), release('2.5.0')] }
      else if (input.action === 'operation-abandon') {
        reviewed = { ...failedOperation, abandonedAt: new Date().toISOString() }
        result = { operation: reviewed, active: false, observedAt: new Date().toISOString(), actions: { retry: false, abandon: false, recover: false, reconcile: false, cancel: false, terminate: false } }
      }
      else if (input.action === 'operation-reconcile') {
        reviewed = { ...failedOperation, state: 'finished', result: 'completed', installationEffect: 'target-verified', actualVersion: failedOperation.toVersion, error: undefined }
        result = { operation: reviewed, active: false, observedAt: new Date().toISOString(), actions: { retry: false, recover: false, reconcile: false, cancel: false, terminate: false } }
      } else if (input.action === 'upgrade') { reviewed = undefined; requestId = input.requestId; failedOperation = { ...failedOperation, id: 'op-' + input.version, toVersion: String(input.version) }; failed = true; result = { operation: { ...failedOperation, requestId, state: 'preparing', step: 'prepare', result: undefined, error: undefined } } }
      else if (input.action === 'operation-process-plan') {
        result = { plan: { id: 'current-plan', operationId: blockedOperation.id, installationEntry: entry, scope: input.scope,
          expiresAt: new Date(Date.now() + 60_000).toISOString(), processes: blockedOperation.idleWait.blockers.map(row => ({ ...row, canTerminate: true })) } }
      }
      else if (input.action === 'operation-current') {
        const operation = blocked ? blockedOperation : resumeActive ? { ...failedOperation, state: 'finished', result: 'completed', actualVersion: '2.0.0', error: undefined } : failed ? reviewed ?? (indeterminate ? { ...failedOperation, state: 'installing', result: undefined, failedStep: 'install' } : { ...failedOperation, requestId }) : undefined
        if (resumeActive) resumed = true
        result = { operation, active: blocked, observedAt: new Date().toISOString(), actions: { cancel: blocked, terminate:blocked, retry: operation?.state === 'finished' && 'result' in operation && operation.result === 'failed' && !reviewed, abandon: operation?.state === 'finished' && 'result' in operation && operation.result === 'failed' && !reviewed, reconcile: operation?.state === 'installing' && !('step' in operation && operation.step) } }
      }
      else if (input.action === 'operation-lookup') result = { operation: input.requestId === requestId ? reviewed ?? { ...failedOperation, requestId } : undefined }
      else if (input.action === 'operation') { if (resumeActive) { resumed = true; result = { operation: { ...failedOperation, state: 'finished', result: 'completed', actualVersion: '2.0.0', error: undefined } } } else { failed = true; result = { operation: failedOperation } } }
      else { res.writeHead(400); return res.end(JSON.stringify({ error: `unexpected action ${input.action}` })) }
      res.end(JSON.stringify({ result }))
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage()
  page.setDefaultTimeout(5_000)
  const eventually = async (predicate: () => boolean, message: string) => {
    const deadline = Date.now() + 5_000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(message)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  const versionOptions = () => page.evaluate(() => Array.from(document.querySelectorAll<HTMLOptionElement>('[data-version-field] select option')).map(option => option.textContent))
  const operation=flow.operation({
    name:'chrys.ui.request',componentId:'web-ui',terminal:'ok',
    operationId:()=>telemetry.find(record=>record.kind==='span'&&record.name==='chrys.ui.request'&&record.attributes?.action==='upgrade')?.operationId,
    read:()=>telemetry,
    checkpoints:{verified:{event:'chrys.ui.response',attributes:{action:'upgrade',status:200}}},
  })
  try {
    await operation.checkpoint('verified',async(assert:Assertions)=>{
      await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
      await page.waitForFunction(() => (document.querySelector('[data-version-field] select') as HTMLSelectElement)?.value === '2.0.0')
      assert.ok(actions.some(input => input.action === 'catalog' && !Object.hasOwn(input, 'method')), 'the only catalog request carries no install method')
      assert.deepEqual(await versionOptions(), ['2.0.0', '2.5.0'], 'the catalog lists every version with a package for this platform')
      assert.equal(actions.some(input=>Object.hasOwn(input,'archiveOrigin')),false,'the UI never declares a trusted Archive origin in commands')
      assert.equal(await page.locator('[data-form] select[name=method]').count(), 0, 'the install form offers no install source')
      assert.equal(await page.locator('[data-install-location]').count(), 0, 'the install form offers no install directory')
      await assertLocatorInnerText(page.locator('[data-status]'), '')
      await page.evaluate(() => { for (const panel of document.querySelectorAll<HTMLElement>('[data-lifecycle-view]')) panel.hidden = panel.dataset.lifecycleView !== 'maintenance' })
      catalogOrigin='http://archive.example:8082/invalid-path'
      await page.locator('[data-refresh]').click()
      await page.getByText(/目标版本暂无法读取：invalid iCode archive origin/).waitFor()
      assert.equal(await page.locator('[data-form] button[type=submit]').isEnabled(),false)
      catalogOrigin='http://other.example:8082'
      await page.locator('[data-refresh]').click()
      await page.getByText(/目标版本暂无法读取：invalid iCode artifact URL/).waitFor()
      assert.equal(await page.locator('[data-form] button[type=submit]').isEnabled(),false)
      artifactOrigin=catalogOrigin
      await page.locator('[data-refresh]').click()
      await page.waitForFunction(() => !(document.querySelector('[data-form] button[type=submit]') as HTMLButtonElement).disabled)
      catalogOrigin=chrysHttpArchiveFixtureOrigin
      artifactOrigin=catalogOrigin
      await page.locator('[data-refresh]').click()
      await page.waitForFunction(()=>(document.querySelector('[data-version-field] select') as HTMLSelectElement)?.value==='2.0.0')
      await page.locator('[data-purge-data]').evaluate(input => { (input.closest('[data-lifecycle-view]') as HTMLElement).hidden = false; input.closest('details')!.open = true })
      await page.locator('[data-purge-data]').check()
      assert.notEqual(await page.evaluate(() => (window as any).dirty), true, 'destructive action confirmation is not an unsaved draft')
      await page.locator('[data-purge-data]').uncheck()
      const submit = page.locator('[data-form] button[type=submit]')
      assert.equal(await submit.isEnabled(), true)
      multiple = true
      await page.locator('[data-refresh]').click()
      await page.waitForFunction(() => !(document.querySelector('[data-select-form]') as HTMLElement).hidden)
      assert.equal(await page.locator('[data-select-form] select').inputValue(), entry)
      assert.equal(await submit.isEnabled(), false)
      multiple = false
      await page.locator('[data-refresh]').click()
      await page.waitForFunction(() => !(document.querySelector('[data-form] button[type=submit]') as HTMLButtonElement).disabled)
      await submit.click()
      await page.getByRole('button', { name: '升级并验证', exact: true }).click()
      const card = page.locator('[data-operation-card]')
      await page.getByRole('heading',{name:'安装包下载失败',exact:true}).waitFor()
      await assertLocatorAttribute(card, 'data-tone', 'danger')
      assert.doesNotMatch(await card.innerText(),/运行阻塞|PID|旧版备份|阶段：/)
      assert.deepEqual(await card.locator('ol li').allTextContents(), ['下载与校验','等待退出','安装','核对版本与启动'])
      await card.getByRole('button', { name: '查看技术详情', exact: true }).click()
      await assertLocatorInnerText(card.locator('[data-technical-detail] pre'), /502/)
      blocked=true; await page.locator('[data-refresh]').click()
      await page.locator('[data-upgrade-sessions]').waitFor()
      await assertLocatorAttribute(card, 'data-tone', 'info')
      await assertLocatorInnerText(card, /需要退出 1 个会话/)
      await assertLocatorInnerText(card, /3320093d497a/)
      await assertLocatorInnerText(card, /修复登录问题/)
      await assertLocatorInnerText(card, /\/work\/project/)
      assert.doesNotMatch(await card.innerText(),/已等待|运行阻塞|PID 4321/)
      blocked=false;await page.locator('[data-refresh]').click()
      await page.getByRole('heading',{name:'安装包下载失败',exact:true}).waitFor()
      assert.equal(actions.find(input => input.action === 'upgrade')?.version, '2.0.0')
      assert.equal(actions.find(input => input.action === 'upgrade')?.expectedEntry, entry)
      assert.equal(Object.hasOwn(actions.find(input => input.action === 'upgrade')!, 'method'), false, 'the offline channel carries no install method')
      assert.equal(Object.hasOwn(actions.find(input => input.action === 'upgrade')!, 'installDirectory'), false, 'the offline channel carries no install directory')
      assert.ok(actions.some(input => input.action === 'operation-current'))
      await page.waitForFunction(() => !(document.querySelector('[data-form] button[type=submit]') as HTMLButtonElement).disabled)
      assert.equal(await submit.isEnabled(), true)
      await page.locator('[data-version-field] select').selectOption('2.5.0')
      const statusCalls = actions.filter(input => input.action === 'status').length
      await submit.click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await assertLocatorInnerText(dialog, /确认升级 iCode/)
      await assertLocatorInnerText(dialog, /2\.5\.0/)
      await assertLocatorInnerText(dialog, /若需退出会话，将另行确认/)
      assert.equal(actions.filter(input=>input.action==='operation-abandon').length,0)
      await page.getByRole('button', { name: '升级并验证', exact: true }).click()
      await eventually(() => actions.filter(input => input.action === 'status').length > statusCalls, 'the post-operation refresh did not reload the catalog')
      await page.waitForFunction(() => !(document.querySelector('[data-form] button[type=submit]') as HTMLButtonElement).disabled)
      assert.equal(actions.filter(input => input.action === 'upgrade').at(-1)?.version, '2.5.0', 'the selected version reaches the adapter unchanged')
      catalogState = 'withdrawn'
      await page.locator('[data-refresh]').click()
      await page.waitForFunction(() => { const options = document.querySelector<HTMLSelectElement>('[data-version-field] select'); return options?.options.length === 2 && options.options[1].textContent === '2.1.0' })
      assert.deepEqual(await versionOptions(), ['2.0.0', '2.1.0'], 'the refreshed catalog drops the withdrawn version')
      assert.equal(await page.locator('[data-version-field] select').inputValue(), '2.0.0', 'the withdrawn version is replaced by the first published version instead of being submitted')
      assert.equal(await submit.isEnabled(), true)
      catalogState = 'unusable'
      await page.locator('[data-refresh]').click()
      await page.getByText('版本目录暂无适用于本机的安装包，请稍后重新读取。', { exact: true }).waitFor()
      assert.deepEqual(await versionOptions(), [], 'a catalog without a package for this platform offers no target versions')
      assert.equal(await submit.isEnabled(), false)
      catalogState = 'published'
      httpError = true
      await page.locator('[data-refresh]').click()
      await page.waitForFunction(() => {
        const id = /^access denied（诊断 ID：([0-9a-f]{32})）$/.exec(document.querySelector('[data-status]')?.textContent ?? '')?.[1]
        return id && (window as unknown as { records: TelemetryRecord[] }).records.some(record => record.traceId === id && record.status === 'error')
      })
      await assertLocatorInnerText(page.locator('[data-operation]'), /当前结果未知/)
      httpError = false; indeterminate = true; reviewed = undefined
      await page.locator('[data-refresh]').click()
      await page.getByText('目标版本暂无法读取', { exact: false }).waitFor()
      await assertLocatorInnerText(page.locator('[data-catalog-error]'), /目标版本暂无法读取.*catalog unavailable/)
      assert.equal((await page.locator('[data-version-field] select').inputValue()) ?? '', '', 'the version select falls back to a disabled placeholder when the catalog is unavailable')
      assert.equal(await page.evaluate(() => { const option = document.querySelector<HTMLSelectElement>('[data-version-field] select')?.selectedOptions[0]; return option?.disabled === true && option?.textContent === '暂无版本' }), true)
      assert.equal(await submit.isEnabled(), false)
      await page.getByText('版本目录不可用', { exact: false }).waitFor()
      await assertLocatorInnerText(page.locator('[data-status]'), /无法读取版本列表.*catalog unavailable/)
      await assertLocatorInnerText(page.locator('[data-overview-instance]'), /1.0.0/)
      await assertLocatorText(page.locator('[data-observation]'), /升级观测接口已接入.*未结束 5.*失败 2.*丢弃 3/)
      await assertLocatorText(page.locator('[data-operation]'), /升级 iCode 2\.5\.0/)
      await assertLocatorInnerText(page.locator('[data-upgrade-task]'), /请检查安装状态，确认 iCode 能否正常启动/)
      await assertLocatorCount(page.locator('[data-upgrade-task] [data-step=active]'), 0, { assertions: assert })
      assert.equal(await submit.isEnabled(), false)
      assert.equal(await page.locator('[data-confirmation]').count(), 0)
      assert.equal(await page.getByLabel('核对结论', { exact: true }).count(), 0)
      await page.getByRole('button', { name: '检查安装状态', exact: true }).click()
      await page.getByRole('heading', { name: '已升级至 2.5.0', exact: true }).waitFor()
      const check = actions.find(input => input.action === 'operation-reconcile')!
      assert.equal(check.operationId, 'op-2.5.0')
      assert.equal(Object.hasOwn(check, 'outcome'), false)
      assert.equal(Object.hasOwn(check, 'evidence'), false)
      assert.equal(actions.some(input => input.action === 'confirm-operation'), false)
      await page.waitForFunction(() => (window as unknown as { records: TelemetryRecord[] }).records.some(record => record.kind === 'span' && record.name === 'chrys.ui.request' && record.attributes?.action === 'operation-reconcile'))
      telemetry.push(...await page.evaluate(() => (window as unknown as { records: TelemetryRecord[] }).records))
      failedOperation = { ...failedOperation, id: 'op-resumed', toVersion: '2.0.0' }
      indeterminate = false; failed = false; resumeActive = true
      const earlierPolls = actions.filter(input => input.action === 'operation-current').length
      await page.reload()
      await page.evaluate(() => { for (const panel of document.querySelectorAll<HTMLElement>('[data-lifecycle-view]')) panel.hidden = panel.dataset.lifecycleView !== 'maintenance' })
      await page.waitForFunction(()=>document.querySelector('[data-current-version]')?.textContent==='当前版本：2.0.0')
      await page.getByRole('button', { name: '关闭提示', exact: true }).click()
      await assertLocatorHidden(page.locator('[data-upgrade-task]'), 'the synchronised result can be dismissed')
      assert.equal(actions.filter(input => input.action === 'operation-current').length, earlierPolls + 1)
      await assertLocatorInnerText(page.locator('[data-upgrade-availability]'), /已达到所选版本 2.0.0，无需重复升级/)
      assert.equal(await page.locator('[data-form] button[type=submit]').isEnabled(), false)
      assert.equal(await page.locator('[data-maintenance-records]').evaluate(element => element.parentElement?.dataset.lifecycleView), 'maintenance', '升级记录区块在 maintenance 视图顶层，与其他折叠卡平级')
      assert.match(upgradeFailure({toVersion:'2.0.0',error:'iCode artifact checksum mismatch'}).title,/校验失败/)
      assert.match(upgradeFailure({toVersion:'2.0.0',error:'EBUSY: resource busy'}).title,/正在使用/)
      assert.match(upgradePresentation({id:'rb',toVersion:'2.0.0',actualVersion:'1.0.0',fromVersion:'1.0.0',state:'finished',result:'rolled-back',startedAt:new Date().toISOString()}).title,/已恢复 1.0.0/)
      assert.equal(formatActionError(new Error('custom failure')),'custom failure')
    })
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
