// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { matchesPendingMcp } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'
import { launchResourceUiBrowser as launchTestBrowser, applicationFixtureHandler, captureResourceUi } from './application-ui-fixtures.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { assertLocatorCount, assertLocatorDisabled, assertLocatorEnabled, assertLocatorInnerText, assertLocatorInnerTextContains, assertLocatorValue, assertLocatorVisible } from '../../../../engineering/testing/browser.js'

const owner = { adapterId: 'chrys', instanceId: 'ins-1', environment: 'local' }
const resource = { id: 'res-1', name: 'test-mcp', category: 'mcp', toolType: null, revision: 'r1'.repeat(1), scope: 'user', payload: { kind: 'mcp', transport: 'stdio', command: 'demo', env: { TOKEN: '${credential:TOKEN}' } } }

caseTest('legacy refusal closes the local Agent application dialog and never continues its batch', {
  category: 'unit', reason: 'The application overlay uses a local lifetime; a legacy reply must close it and show the upgrade page without applying further selected targets.', timeout: 30_000,
}, async () => {
  const legacy = { guard: 'resource-library-status-v1', state: 'legacy', paths: ['C:/fixture/Teams/configuration-resources.json'] }
  const built = await compileUi(`const handle=body=>{
    if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
    if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',requiresCredentials:[],requiresParameters:[]},{owner:{...owner,instanceId:'two'},name:'Other',requiresCredentials:[],requiresParameters:[]}]};
    if(body.action==='local.apply')return ${JSON.stringify(legacy)};
    throw Error('unexpected '+body.action);
  }`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(5000)
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp', exact: true }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent', exact: true }).click()
    await page.getByRole('heading', { name: '应用到 Agent：test-mcp', exact: true }).waitFor()
    const choices = page.getByRole('dialog').getByRole('checkbox')
    await choices.nth(0).check(); await choices.nth(1).check()
    await page.getByRole('button', { name: '应用所选（2）', exact: true }).click()
    await page.locator('[data-legacy-library]').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.equal(await page.locator('[role=alertdialog]').count(), 0)
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.apply').length), 1)
  } finally { await browser.close() }
})

caseTest('待处理操作仅在对应 MCP 操作时核实，退出不改变连接', {
  category: 'unit', reason: '列表不再常驻核对任务，移除前核实，用户退出不发出结束、删除或解绑请求。'
}, async () => {
  const built = await compileUi(`const handle=body=>{
    if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},pendingMcpApplications:[{pinId:'p1',resourceId:resource.id,nativeId:'mcp/demo',expectedKey:'key'}],acquired:[],derived:[]};
    if(body.action==='catalog.list'||body.action==='acquisition.list')return [];
    if(body.action==='local.apply-targets')return {targets:[]};
    if(body.action==='local.mcp.reconcile')return {state:'unconfirmed',message:'上次操作无法确认'};
    throw new Error('unexpected '+body.action);
  }`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    const remove = page.getByRole('button', { name: '移除资源', exact: true })
    await remove.waitFor()
    assert.equal(await page.getByText('MCP 操作结果待核对').count(), 0)
    assert.equal(await page.evaluate(() => (window as any).calls.some((item: any) => item.action === 'local.mcp.reconcile')), false)
    await remove.click()
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    const calls = await page.evaluate(() => (window as any).calls.map((item: any) => item.action))
    assert.deepEqual(calls.filter((action: string) => /^local\.(mcp|remove|unapply)/.test(action)), ['local.mcp.reconcile'])
  } finally { await browser.close() }
})

caseTest('MCP 整卡移除按角色展示连接和不可达风险，不承诺保留已勾选的程序', {
  category: 'unit', reason: '不可达时只解除本机记录，单独取消的保留说明不能影响整卡删除确认。'
}, async () => {
  const built = await compileUi(`const handle=body=>{
    if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
    if(body.action==='catalog.list'||body.action==='acquisition.list')return [];
    if(body.action==='local.apply-targets')return {targets:[]};
    if(body.action==='local.remove-plan')return {resourceId:resource.id,resourceName:resource.name,resourceRevision:resource.revision,revision:'r1',operation:'remove',hasRecoverableSource:false,
      applications:['Code','QA'].map(role=>({category:'mcp',target:'icode',targetName:'iCode · '+role,nativeId:role+'/mcp/test-mcp',mcpBindingId:role,key:'approved',
        ...(role==='Code'?{policy:{kind:'remove-entry'}}:{policy:{kind:'record-only',reason:'unreachable'},unreachable:{reason:'discovery-failed',message:'不可达'}})})),
      mcp:{key:'signed',hasOriginal:true,installations:[{id:'one',directory:'/runs/one',blocked:false,reason:'',expectedKey:'one'}]}};
    if(body.action==='local.remove-cascade')return {removed:false,state:'partial-failure',stage:'unapply',unapplied:[],remaining:body.applications,currentRevision:'r1',error:'解绑失败',
      retained:[{target:'icode',nativeId:'QA/mcp/test-mcp',result:{status:'failed',message:'无法读取',binding:'retained',effects:[{kind:'entry',state:'unknown'}]}}],
      failed:{target:'icode',nativeId:'Code/mcp/test-mcp',result:{status:'failed',message:'解绑失败',binding:'unknown',effects:[{kind:'entry',state:'removed'}]}}};
    throw new Error('unexpected '+body.action);
  }`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '移除资源', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const text = await dialog.innerText()
    assert.match(text, /iCode · Code/)
    assert.match(text, /iCode · QA/)
    assert.match(text, /删除后将无法启动程序/)
    assert.doesNotMatch(text, /程序文件保留|已安装文件将保留/)
    await dialog.getByRole('checkbox', { name: '/runs/one' }).uncheck()
    assert.doesNotMatch(await dialog.innerText(), /删除后将无法启动程序/)
    await dialog.getByRole('button', { name: '删除资源并取消 2 个应用' }).click()
    await page.getByText(/iCode · QA.*原生条目结果未确认.*iCode · Code.*原生条目已删除.*应用记录结果未确认/s).first().waitFor({ timeout: 5000 })
  } finally { await browser.close() }
})

caseTest('移除 MCP 默认选中可清理目录，只提交用户确认的目录', {
  category: 'unit', reason: '用真实界面验证默认选中、取消无请求、展示运行数据损失警告和逐目录保留。',
}, async () => {
  const built = await compileUi(`const handle=body=>{
    if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
    if(body.action==='catalog.list'||body.action==='acquisition.list')return [];
    if(body.action==='local.apply-targets')return {targets:[]};
    if(body.action==='local.remove-plan')return {resourceId:resource.id,resourceName:resource.name,resourceRevision:resource.revision,revision:'r1',operation:'remove',hasRecoverableSource:false,applications:[],mcp:{key:'signed',hasOriginal:true,installations:['one','two','unsafe'].map(id=>({id,directory:'/runs/'+id,blocked:id==='unsafe',reason:id==='unsafe'?'归属变化':'',expectedKey:id}))}};
    if(body.action==='local.remove')return {resources:[],applications:[],revision:'r2',warnings:['旧版安装原件已保留。\\n/test/originals/demo']};
    throw new Error('unexpected '+body.action);
  }`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    const remove = page.getByRole('button', { name: '移除资源', exact: true })
    await remove.click()
    const dialog = page.getByRole('dialog')
    const choice = dialog.getByRole('checkbox', { name: '/runs/two' })
    const warning = dialog.getByText(/将删除这份 MCP 程序文件.*如有手工复制配置.*本机修改、配置和运行数据/s)
    assert.equal(await choice.isChecked(), true)
    await warning.waitFor()
    assert.equal(await dialog.getByRole('checkbox', { name: '/runs/unsafe' }).count(), 0)
    await dialog.getByText(/归属变化/).waitFor()
    await choice.uncheck()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'local.remove')), false)
    await remove.click()
    assert.equal(await choice.isChecked(), true)
    await dialog.getByRole('checkbox', { name: '/runs/one' }).uncheck()
    await dialog.getByRole('button', { name: '删除资源', exact: true }).click()
    await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.remove'))
    const result = await page.evaluate(() => (window as any).calls.find((call: any) => call.action === 'local.remove').body.mcpRemoval)
    assert.deepEqual(result.deleteIds, ['two'])
    assert.equal(result.plan.key, 'signed')
    const toast = page.getByRole('status', { name: 'MCP 已移除' })
    await toast.getByText(/已按你的选择保留 1 份程序文件和运行数据/).waitFor({ timeout: 5000 })
    assert.doesNotMatch(await toast.innerText(), /\/test\/originals/)
    await toast.getByText('查看详情').click()
    await assertLocatorInnerTextContains(toast, '/test/originals/demo')
  } finally { await browser.close() }
})

async function compileUi(handleSource: string) {
  const { build } = await import('esbuild')
  return build({ stdin: { contents: `
import { mount } from './business/domain/agent-resources/src/client/ui/index.ts';
import { uiCss } from './framework/client/ui/src/styles.ts';
const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
window.calls=[];
window.pageLifetime=new AbortController();
const resource=${JSON.stringify(resource)};
const owner=${JSON.stringify(owner)};
${handleSource}
${applicationFixtureHandler}
window.pendingLocalReads = 0;
const observation = {
  observeBrowserOperation: (n,a,run) => run({event(){},result(){}}),
  async tracedJson(name,url,init) {
    const body = JSON.parse(init.body);
    window.calls.push({action:body.action,body});
    const read = ['local.page','local.detail','local.apply-targets'].includes(body.action);
    if (read) window.pendingLocalReads++;
    try { return {response:{ok:true,status:200},value:{result:await fixtureHandle(body)}} }
    catch (error) {
      if (error instanceof TypeError) throw error;
      return {response:{ok:false,status:500},value:{error:error.message}};
    } finally { if (read) window.pendingLocalReads-- }
  }
};
mount(document.getElementById('root'),{device:'local',preview:false,state:resourceState,contributionId:'agent-resource-local',signal:window.pageLifetime.signal,setDirty(){},reportError(e){throw e},observation});
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' } })
}

caseTest('apply dialog applies each role row immediately with credentials collected once', { category: 'unit', reason: 'A real browser drives the production agent-resources UI mount against a stubbed observation channel; the dialog orchestrates apply.targets, single credential collection and immediate per-row resource.apply through the forwarders.' }, async () => {
  const built = await compileUi(`const handle=(body)=>{
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',requiresCredentials:['TOKEN'],requiresParameters:['DIRECTORY']},{owner:{...owner,instanceId:'ins-2'},name:'Pi',disabledReason:'该适配器不支持 MCP'}]};
  if(body.action==='local.apply')return {appliedRevision:'r2',nativeId:'mcp/server'};
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('heading', { name: '应用到 Agent：test-mcp' }).waitFor()
    await page.getByText('iCode').waitFor()
    await assertLocatorInnerText(page.locator('.resource-dialog'), /该适配器不支持 MCP/)
    assert.equal(await page.locator('.resource-dialog .resource-loading').count(), 0, 'no centered loading banner in the dialog')
    const pending = page.locator('.resource-dialog .arc-warmup-note')
    await pending.waitFor({ state: 'hidden' })
    assert.equal(await pending.isVisible(), false, 'the dialog pending indicator is hidden after loading')
    await page.getByLabel('凭据 TOKEN').waitFor()
    assert.equal(await page.getByLabel('凭据 TOKEN').getAttribute('type'),'password')
    assert.equal(await page.getByLabel('本机参数 DIRECTORY').getAttribute('type'),'text')
    await page.getByLabel('本机参数 DIRECTORY').fill('/test/workspace')
    assert.equal(await page.getByRole('button', { name: '应用 应用此目标' }).isDisabled(), true)
    assert.equal(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'local.apply')), false)
    await page.getByLabel('凭据 TOKEN').fill('tok-123')
    await page.getByRole('button', { name: '应用 应用此目标' }).click()
    const saved = page.getByText('iCode：已保存 · 生效未确认', { exact: true })
    await saved.waitFor()
    assert.equal(await page.getByText(/已验证加载/).count(), 0, 'saving without runtime evidence must not claim the configuration is loaded')
    await saved.focus()
    await page.getByRole('tooltip').getByText('原生配置已保存；缺少目标会话的加载证据', { exact: true }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.map(call => call.action), ['local.page', 'acquisition.list', 'local.apply-targets', 'local.apply-targets', 'local.apply', 'local.page', 'local.apply-targets'])
    const applyCall = calls.find(call => call.action === 'local.apply')!
    assert.equal(applyCall.body.expectedRevision, 'r1')
    assert.deepEqual(applyCall.body.credentials, { TOKEN: 'tok-123' })
    assert.deepEqual(applyCall.body.parameters,{DIRECTORY:'/test/workspace'})
  } finally { await browser.close() }
})

caseTest('apply dialog disables rows while a row applies and re-enables them after completion', { category: 'unit', reason: 'Immediate per-row execution must serialize: while one row applies, other role rows and the credential inputs go inert so revision-chained applies never overlap; they come back after the run finishes.' }, async () => {
  const built = await compileUi(`const handle=(body)=>{
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner:{...owner,instanceId:'ins-1'},name:'iCode-A',applicationTargets:[['Code','Code'],['QA','QA']],requiresCredentials:[],requiresParameters:[]},{owner:{...owner,instanceId:'ins-2'},name:'iCode-B',requiresCredentials:[],requiresParameters:[]}]};
  if(body.action==='local.apply'){window.__release=window.__release||null;return new Promise(resolve=>{window.__release=()=>resolve({appliedRevision:'r2',nativeId:'mcp/a'})});}
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('heading', { name: '应用到 Agent：test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用 Code' }).click()
    const busyButton = page.locator('.resource-dialog button[data-apply][data-busy]')
    await busyButton.waitFor()
    assert.equal(await page.locator('.resource-dialog .arc-spin').count() >= 2, true, 'the clicked button and the pending result row both spin immediately')
    await page.getByText('iCode-A · Code：正在应用…').waitFor()
    assert.ok(await page.getByRole('button', { name: '应用 QA' }).isDisabled(), 'other role rows are disabled while applying')
    assert.ok(await page.getByRole('button', { name: '应用 应用此目标' }).isDisabled(), 'whole-target rows are disabled while applying')
    await page.getByRole('button', { name: '关闭', exact: true }).waitFor()
    await page.evaluate(() => (window as unknown as { __release: () => void }).__release())
    await page.getByText('iCode-A · Code：已保存 · 生效未确认', { exact: true }).waitFor()
    await page.getByRole('button', { name: '应用 QA' }).waitFor({ state: 'attached' })
    assert.equal(await page.locator('.resource-dialog button[data-busy]').count(), 0, 'spinner clears after completion')
    await page.getByRole('button', { name: '关闭', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '后台继续' }).count(), 0, 'no renamed close button')
  } finally { await browser.close() }
})

caseTest('apply dialog confirms before overwriting a pre-existing native entry and aborts on cancel', { category: 'unit', reason: 'Overwrite confirmation is lazy: resource.apply refuses to write when the draft points at a pre-existing native entry (same id, not this resource binding) and returns an overwrite signal; the dialog then shows a danger confirm, re-issuing with confirmedOverwrite after 确认, nothing after 取消. A fresh entry (no signal) applies directly.' }, async () => {
  const built = await compileUi(`const handle=(body)=>{
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode-A',applicationTargets:[['Code','Code'],['QA','QA']],requiresCredentials:[],requiresParameters:[]}]};
  if(body.action==='local.apply')return (body.confirmedOverwrite===true||body.applicationTarget==='Code')?{appliedRevision:'r2',nativeId:'mcp/server'}:{overwrite:true,nativeId:'mcp/server',targetKey:'c'.repeat(64)};
  throw new Error('unexpected '+body.action);
}`)
  const callsOf = (page: import('playwright').Page) => page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls.map(call => call.action))
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('button', { name: '应用 Code' }).click()
    await page.getByText('iCode-A · Code：已保存 · 生效未确认', { exact: true }).waitFor()
    assert.equal((await callsOf(page)).filter(action => action === 'local.apply').length, 1, '无覆盖信号的行一次直接应用')
    await page.getByRole('button', { name: '应用 QA' }).click()
    const confirm = page.getByRole('dialog')
    await confirm.getByText('iCode-A · QA 中已存在同名连接「test-mcp」。').waitFor()
    const overwrite = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: '覆盖已有的 MCP？' }) }).last()
    await assertLocatorInnerText(overwrite.getByRole('note'), /无法恢复.*Teams 管理/)
    assert.doesNotMatch(await overwrite.innerText(), /取消应用|mcp\/server/)
    await overwrite.getByRole('button', { name: '确认覆盖', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls.filter(call => call.action === 'local.apply' && (call.body as { confirmedOverwrite?: true }).confirmedOverwrite === true).length === 1)

    const cancelPage = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await cancelPage.setContent('<html><body><main id="root"></main></body></html>')
    await cancelPage.addScriptTag({ content: built.outputFiles![0].text })
    await cancelPage.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await cancelPage.getByRole('button', { name: '应用到 Agent' }).click()
    await cancelPage.getByRole('button', { name: '应用 QA' }).click()
    await cancelPage.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    const cancelCalls = await cancelPage.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.equal(cancelCalls.filter(call => call.action === 'local.apply' && (call.body as { confirmedOverwrite?: true }).confirmedOverwrite === true).length, 0, '取消覆盖确认后不重发覆盖写入')
    await cancelPage.getByRole('button', { name: '应用 QA' }).waitFor()
  } finally { await browser.close() }
})

caseTest('apply dialog applies a single role row independently and surfaces its failure without blocking other rows', { category: 'unit', reason: 'Plan A replaces batch chaining: each role row is its own action with its own result line and the revision chain still advances from every success; one failing row must not stop the others from being applied.' }, async () => {
  const built = await compileUi(`const handle=(body)=>{
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r2'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner:{...owner,instanceId:'ins-1'},name:'iCode-A',applicationTargets:[['Code','Code'],['QA','QA']],requiresCredentials:[],requiresParameters:[]},{owner:{...owner,instanceId:'ins-2'},name:'iCode-B',requiresCredentials:[],requiresParameters:[]}]};
  if(body.action==='local.apply'){window.__applies=window.__applies||[];window.__applies.push(body.expectedRevision);if(window.__applies.length===1)throw new Error('目标不可用');return {appliedRevision:'r2',nativeId:'mcp/a'};}
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('heading', { name: '应用到 Agent：test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用 Code' }).click()
    await page.getByText('iCode-A · Code：目标不可用').waitFor()
    await page.getByRole('button', { name: '应用 Code' }).click()
    await page.getByText('iCode-A · Code：已保存 · 生效未确认', { exact: true }).waitFor()
    await page.getByRole('button', { name: '应用 应用此目标' }).click()
    await page.getByText('iCode-B：已保存 · 生效未确认', { exact: true }).waitFor()
    const applies = await page.evaluate(() => (window as unknown as { __applies: string[] }).__applies)
    assert.deepEqual(applies, ['r2', 'r2', 'r2'], 'the failure refreshes the chain from the catalog and later actions reuse it')
  } finally { await browser.close() }
})

caseTest('apply dialog prefills the model api key stored in local content so re-entry is not required', { category: 'unit', reason: 'A real browser drives the production agent-resources UI mount: for an iCode model whose local yaml already carries a concrete api_key (not a credential placeholder), the credential field opens prefilled and apply proceeds without typing the key again.' }, async () => {
  const model = { id: 'res-9', name: 'gpt-model', category: 'model', toolType: 'icode', revision: 'r1', scope: 'user', payload: { kind: 'native', format: 'yaml', content: 'id: res-9\nname: gpt-model\nprovider: openai\nmodel_id: gpt-4\napi_key: sk-local-123\n' } }
  const built = await compileUi(`const handle=(body)=>{
  const resource=${JSON.stringify(model)};
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',requiresCredentials:['MODEL_API_KEY'],requiresParameters:[]}]};
  if(body.action==='local.apply')return {appliedRevision:'r2',nativeId:'model/gpt-model'};
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'gpt-model' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('button[data-apply]').click()
    assert.equal(await dialog.getByLabel('凭据 MODEL_API_KEY').inputValue(), 'sk-local-123')
    await dialog.getByText('iCode：已保存 · 生效未确认', { exact: true }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.find(call => call.action === 'local.apply')?.body.credentials, { MODEL_API_KEY: 'sk-local-123' })
  } finally { await browser.close() }
})

caseTest('apply dialog reports an unparsable local model instead of silently skipping the credential prefill', { category: 'unit', reason: 'The model api_key prefill parses the local yaml; when that content cannot be parsed the dialog must say so and leave the credential empty, so users never read an absent prefill as "this target needs no key".' }, async () => {
  const model = { id: 'res-9', name: 'broken-model', category: 'model', toolType: 'icode', revision: 'r1', scope: 'user', payload: { kind: 'native', format: 'yaml', content: 'id: res-9\n\tmodel_id: gpt-4\n' } }
  const built = await compileUi(`const handle=(body)=>{
  const resource=${JSON.stringify(model)};
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',requiresCredentials:['MODEL_API_KEY'],requiresParameters:[]}]};
  if(body.action==='local.apply')return {appliedRevision:'r2',nativeId:'model/gpt-4'};
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'broken-model' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    const dialog = page.getByRole('dialog')
    const warning = dialog.locator('p').filter({ hasText: '凭据不会预填，请按目标 Agent 要求手动填写。' })
    await warning.waitFor()
    const text = await warning.textContent() ?? ''
    assert.match(text, /^本机模型内容无法解析（.+?），凭据不会预填，请按目标 Agent 要求手动填写。$/)
    assert.doesNotMatch(text, /undefined|\[object Object\]/, 'the reason is the parse failure itself')
    await dialog.getByLabel('凭据 MODEL_API_KEY').waitFor()
    assert.equal(await dialog.locator('button[data-apply]').isDisabled(), true)
    assert.equal(await dialog.getByLabel('凭据 MODEL_API_KEY').inputValue(), '', 'no prefill when the local content cannot be parsed')
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls)
    assert.equal(calls.filter(call => call.action === 'local.apply').length, 0, 'the apply is not issued with an empty key')
  } finally { await browser.close() }
})

caseTest('cancel failure that is not an unreachable-target error surfaces verbatim without the rescue confirmation', { category: 'unit', reason: 'The unreachable-target rescue confirmation (allow-unreachable catalog-only unbind) must only be offered for genuinely unreachable targets; source or consistency failures must surface their original error so the page never reports a removal that was never executed natively.' }, async () => {
  const built = await compileUi(`const handle=(body)=>{
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[{resourceId:'res-1',target:'[\\"chrys\\",\\"ins-1\\"]',category:'mcp',nativeId:'mcp/server',appliedRevision:'r1'}],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',target:'[\\"chrys\\",\\"ins-1\\"]',requiresCredentials:[],requiresParameters:[],applied:true}]};
  if(body.action==='local.unapply-plan')return {resourceId:body.localId,resourceName:resource.name,category:resource.category,target:body.target,targetName:'Agent',nativeId:body.nativeId,revision:body.expectedRevision,key:'plan-1',policy:{kind:'remove-entry'}};
  if(body.action==='local.unapply')throw new Error('示例来源错误：Skill 不在受管库');
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('heading', { name: '应用到 Agent：test-mcp' }).waitFor()
    await page.getByText('已应用').first().waitFor()
    await page.getByRole('button', { name: '取消 iCode', exact: true }).click()
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await page.getByText('示例来源错误：Skill 不在受管库').first().waitFor()
    assert.equal(await page.getByText('仅移除本机应用记录').count(), 0, 'no rescue confirmation for a source error')
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const unapplies = calls.filter(call => call.action === 'local.unapply')
    assert.equal(unapplies.length, 1, 'no allowUnreachable retry after a source error')
    assert.equal(unapplies[0]!.body.allowUnreachable, undefined)
  } finally { await browser.close() }
})

caseTest('apply dialog renders existing applications by managed-instance key and unapply sends the backend plan key for native removal', { category: 'unit', reason: 'Application records bind the managed-instance key (adapterId+instanceId), not the adapter port target; the dialog must render those links and cancel them through the backend-resolved unapply plan so apply-created native entries are removed while pre-existing ones are preserved.' }, async () => {
  const built = await compileUi(`const handle=(body)=>{
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[{resourceId:'res-1',target:'[\\"pi\\",\\"pi\\"]',category:'mcp',nativeId:'mcp/server',appliedRevision:'r1'}],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner:{adapterId:'pi',instanceId:'pi',environment:'local'},name:'Pi',target:'[\\"pi\\",\\"pi\\"]',requiresCredentials:[],requiresParameters:[],applied:true}]};
  if(body.action==='local.unapply-plan')return {resourceId:body.localId,resourceName:resource.name,category:resource.category,target:body.target,targetName:'Agent',nativeId:body.nativeId,revision:body.expectedRevision,key:'plan-1',policy:{kind:'remove-entry'}};
  if(body.action==='local.unapply')return {status:'completed',effects:[{kind:'entry',state:'removed'}],binding:'removed',resources:[resource],applications:[],revision:'r2'};
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('heading', { name: '应用到 Agent：test-mcp' }).waitFor()
    await page.getByText('已应用').first().waitFor()
    await page.getByRole('button', { name: '取消 Pi', exact: true }).click()
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'local.unapply'))
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const unapply = calls.find(call => call.action === 'local.unapply')!
    assert.equal(unapply.body.localId, 'res-1')
    assert.equal(unapply.body.target, '["pi","pi"]')
    assert.equal(unapply.body.nativeId, 'mcp/server')
    assert.equal(unapply.body.expectedRevision, 'r1')
    assert.equal(unapply.body.expectedPlanKey, 'plan-1')
    assert.equal(unapply.body.owner, undefined, 'the backend resolves ownership from the stored application')
  } finally { await browser.close() }
})

caseTest('apply dialog states a shared-source skill is not directly applicable and renders no apply rows', { category: 'unit', reason: '来源资源（非受管 Skill）不可应用：服务端四适配器一律显式拒绝并引导另存本地副本。弹窗不得渲染任何应用行（角色行/单行），只呈现说明文案，防止用户走到必然失败的请求。' }, async () => {
  const skill = { id: 'res-2', name: 'browser-agent', category: 'skill', toolType: null, revision: 'r1', scope: 'user', payload: { kind: 'skill', directory: 'C:\\Users\\demo\\.agents\\skills\\browser-agent', content: '---\nname: browser-agent\n---\n# x' } }
  const built = await compileUi(`const handle=(body)=>{
  const resource=${JSON.stringify(skill)};
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',target:'["chrys","ins-1"]',applicationTargets:[['Code','Code'],['QA','QA']],requiresCredentials:[],requiresParameters:[],skillSource:'shared'},{owner:{...owner,adapterId:'pi',instanceId:'pi-1'},name:'Pi',target:'["pi","pi-1"]',requiresCredentials:[],requiresParameters:[],skillSource:'shared'}]};
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'browser-agent' }).waitFor()
    await page.getByRole('button', { name: '应用到本机' }).click()
    const dialog = page.locator('.resource-dialog')
    await dialog.getByText('此 Skill 来自 Agent 工具目录；请先另存本地副本，再应用副本。').first().waitFor()
    assert.equal(await dialog.getByRole('button', { name: '应用 Code' }).count(), 0, 'no per-role apply row')
    assert.equal(await dialog.getByRole('button', { name: '应用 QA' }).count(), 0, 'no per-role apply row')
    assert.equal(await dialog.getByRole('button', { name: '应用 应用此目标' }).count(), 0, 'no generic single apply row')
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.equal(calls.some(call => call.action === 'local.apply'), false, 'no apply request is issued for a source resource')
  } finally { await browser.close() }
})

caseTest('apply dialog bulk-apply executes per agent group and skips the failing group remainder', { category: 'unit', reason: 'Bulk rows stay checkable at all times; the apply-selected run groups by agent instance: when one role fails on an instance the remaining rows of that instance are skipped with an explicit note (channel-level failure repeats), while other instances keep executing their rows.' }, async () => {
  const built = await compileUi(`const handle=(body)=>{
  if(body.action==='acquisition.list')return [];
  if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets')return {targets:[
    {owner:{...owner,instanceId:'ins-1'},name:'iCode-A',applicationTargets:[['Code','Code'],['QA','QA']],requiresCredentials:[],requiresParameters:[]},
    {owner:{...owner,adapterId:'pi',instanceId:'pi-1'},name:'Pi-A',applicationTargets:[['review','评审']],requiresCredentials:[],requiresParameters:[]}]};
  if(body.action==='local.apply'){if(body.owner.instanceId==='ins-1'&&body.applicationTarget==='QA')throw new Error('QA 角色写入失败');return {appliedRevision:'r2',nativeId:'mcp/'+body.applicationTarget};}
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    const dialog = page.locator('.resource-dialog')
    await dialog.getByRole('heading', { name: '应用到 Agent：test-mcp' }).waitFor()
    await dialog.getByRole('checkbox', { name: '全选 iCode-A 的可应用行' }).check()
    await dialog.getByRole('checkbox', { name: '选择 评审' }).check()
    await dialog.getByRole('button', { name: '应用所选（3）' }).click()
    await dialog.getByText('iCode-A · Code：已保存 · 生效未确认', { exact: true }).waitFor()
    await dialog.getByText(/iCode-A · QA：失败，已跳过该实例剩余/).waitFor()
    await dialog.getByText('Pi-A · 评审：已保存 · 生效未确认', { exact: true }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const applies = calls.filter(call => call.action === 'local.apply')
    assert.equal(applies.length, 3, 'the failing instance does not stop other instances')
    assert.deepEqual(applies.map(call => [(call.body.owner as Record<string, unknown>).instanceId, call.body.applicationTarget]), [['ins-1', 'Code'], ['ins-1', 'QA'], ['pi-1', 'review']])
    await dialog.getByRole('button', { name: '应用所选（1）', exact: true }).waitFor()
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 QA', exact: true }).isChecked(), true)
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 Code', exact: true }).isChecked(), false)
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 评审', exact: true }).isChecked(), false)
    await captureResourceUi(page, '03-bulk-partial-success')
  } finally { await browser.close() }
})

caseTest('unconfirmed batch result stops further writes and requires an explicit fresh read', {
  category: 'unit', reason: '请求连接中断不能当作明确失败继续批量写入；必须保留选择、停止后续写，并只在用户重新读取后恢复操作。',
}, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.mode = 'unknown' })
    await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行' }).check()
    await dialog.getByRole('button', { name: '应用所选（2）', exact: true }).click()
    await dialog.getByText(/Code：结果未确认/).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '应用所选（2）', exact: true }).isDisabled(), true)
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'local.apply').length), 1)
    await captureResourceUi(f.page, '13-unconfirmed-stops-batch')
    await f.page.evaluate(() => { (window as any).audit.mode = 'normal' })
    await dialog.getByRole('button', { name: '重新读取', exact: true }).click()
    await f.page.waitForFunction(() => { const button = [...document.querySelectorAll('button')].find(button => button.textContent === '应用所选（2）'); return button && !button.disabled })
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'local.apply').length), 1)
  } finally { await f.close() }
})

async function statefulDialog(initial: 'empty' | 'current' | 'outdated' = 'empty', inputs = false, pendingCode = false) {
  const built = await compileUi(`
const withInputs=${inputs};
if(!withInputs)resource.payload.env={};
resource.revision='entry-new';
const target=JSON.stringify([owner.adapterId,owner.instanceId]);
const other={...resource,id:'res-other',name:'other-resource'};
const applied=new Set(${initial === 'current' ? "['Code']" : '[]'});let removed=false,revision=1;
window.audit={pause:false,holdRefresh:false,refreshFails:false,holdTargets:false,mode:'normal',unapplyMode:'normal',crossChange:false,hideWritten:false};
const applications=()=>${initial === 'outdated' ? "[{resourceId:resource.id,target,category:'mcp',nativeId:'Code/mcp/test-mcp',appliedRevision:'entry-old'}]" : "[...applied].map(role=>({resourceId:resource.id,target,category:'mcp',nativeId:role+'/mcp/test-mcp',appliedRevision:resource.revision}))"};
const links=()=>{if(removed)return [];const rows=[...applications()];if(window.audit.crossChange&&revision>1)rows.push({resourceId:other.id,target:'["pi","pi-1"]',category:'mcp',nativeId:'mcp:other-resource',appliedRevision:other.revision});return rows};
const handle=async(body)=>{
 if(body.action==='acquisition.list')return [];
 if(body.action==='local.list'){
  const resources=window.audit.hideWritten&&revision>1&&!body.localId?[other]:[resource,other];
  const snapshot={pendingMcpApplications:${pendingCode ? "[{pinId:'old',expectedKey:'key',resourceId:resource.id,bindingId:'new',nativeId:'Code/mcp/test-mcp',target}]" : '[]'},catalog:{resources,applications:links().filter(link=>resources.some(item=>item.id===link.resourceId)),revision:'catalog-'+revision},acquired:[],derived:[]};
  if(window.audit.holdNextRead){
    window.audit.holdNextRead=false;
    await new Promise(resolve=>window.releaseRead=resolve);
    window.readReleased=true;
  } else if(window.audit.holdRefresh&&revision>1)await new Promise(resolve=>window.releaseRefresh=resolve);
  if(window.audit.failRead)throw Error('测试读取失败');
  if(window.audit.refreshFails&&(revision>1||removed))throw Error('列表读取失败');
  return snapshot;
 }
 if(body.action==='catalog.list'||body.action==='local.account')return [];
 if(body.action==='identity')return {account:{userId:'u',username:'User'},roster:{groups:[]}};
 if(body.action==='local.apply-targets'){
  // 目标读取取当前目录，不能由最后抵达浏览器的旧分页响应倒推服务端状态。
  const catalog={resources:[resource,other],applications:links(),revision:'catalog-'+revision};
  const name=window.audit.holdOther?'iCode 已更新':'iCode';
  const reply=await window.__resourceApplicationFixture(body,{targets:[{owner,name,target,applicationTargets:[['Code','Code'],['QA','QA']],requiresCredentials:withInputs?['TOKEN']:[],requiresParameters:withInputs?['ROOT']:[]}]},{catalog});
  if(window.audit.holdOther&&body.localId===other.id){
    await new Promise(resolve=>window.releaseOther=resolve);
    throw Error('另一张卡的目标暂不可用');
  }
  if(window.audit.holdTargets){window.audit.holdTargets=false;return new Promise(resolve=>{window.releaseTargets=()=>resolve(reply)})}
  return reply;
 }
 if(body.action==='local.apply'){
  if(window.audit.mode==='resource-changed'){
    resource.revision='entry-changed';resource.payload.command='other-tool';revision++;
    throw Error('资源目录已变化，请重新读取');
  }
  if(window.audit.mode==='overwrite'||window.audit.mode==='overwrite'+body.applicationTarget)return {overwrite:true,...(window.audit.takeover?{mcpTakeover:window.audit.takeover}:{}),nativeId:body.applicationTarget+'/mcp/test-mcp',targetKey:'c'.repeat(64)};
  if(window.audit.mode==='partial-unknown'&&body.applicationTarget==='QA')throw new TypeError('连接中断');
  if(!window.audit.pause&&window.audit.mode==='failed')throw Error('目标拒绝写入');
  if(!window.audit.pause&&window.audit.mode==='unknown')throw new TypeError('连接中断');
  if(window.audit.pause)await new Promise(resolve=>window.releaseApply=resolve);
  if(window.audit.mode==='failed')throw Error('目标拒绝写入');
  if(window.audit.mode==='unknown')throw new TypeError('连接中断');
  applied.add(body.applicationTarget);window.audit.written=[...applied];revision++;
  return {appliedRevision:'catalog-'+revision,nativeId:body.applicationTarget+'/mcp/test-mcp'};
 }
 if(body.action==='local.unapply-plan'&&window.audit.holdPlan)await new Promise(resolve=>window.releasePlan=resolve);
 if(body.action==='local.unapply-plan')return {resourceId:body.localId,resourceName:resource.name,category:resource.category,target:body.target,targetName:'iCode',nativeId:body.nativeId,revision:body.expectedRevision,key:'plan-1',policy:{kind:'remove-entry',...(window.audit.unapplyMode==='modified'?{modified:true}:{})}};
 if(body.action==='local.unapply'){
  if(window.audit.unapplyMode==='confirmation-required')return {status:'confirmation-required',reason:'local-modifications',target:'/install',effects:[{kind:'installation',state:'modified'}],binding:'retained'};
  if(window.audit.pause)await new Promise(resolve=>window.releaseApply=resolve);
  removed=true;revision++;return {status:'completed',effects:[{kind:'entry',state:'removed'}],binding:'removed',resources:[resource,other],applications:[],revision:'catalog-'+revision};
 }
 throw Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser(), page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
  await page.setContent('<!doctype html><main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
  const card = page.locator('article.ui-section').filter({ has: page.getByRole('heading', { name: 'test-mcp', exact: true }) })
  await card.waitFor()
  const waitForReads = () => page.waitForFunction(() =>
    (window as any).pendingLocalReads === 0 &&
    !document.querySelector('[data-resource-results][aria-busy=true], .arc-warmup-note:not([hidden])'))
  return { page, card, waitForReads, async open() { await card.getByRole('button', { name: '应用到 Agent', exact: true }).click(); return page.locator('.resource-dialog').first() }, close: () => browser.close() }
}

for (const kind of ['model', 'mcp']) for (const refresh of ['成功', '失败', '被手动刷新取代']) caseTest(`回焦刷新${refresh}时编辑，使用最新的 ${kind} 内容和版本`, {
  category: 'unit', reason: '刷新成功时复用列表，失败时仅重读目标资源，过期响应不能打开编辑表单。',
}, async () => {
  const built = await compileUi(`
const model=${kind === 'model'};
const handle=async body=>{
 if(body.action==='acquisition.list')return [];
 if(body.action==='local.apply-targets')return {targets:[]};
 if(body.action==='local.update-model'||body.action==='local.mcp.preview')throw Error('资源已被修改');
 if(body.action!=='local.list')throw Error('unexpected '+body.action);
 const revision=window.updated?'new':'old';
 if(window.updated&&!window.releaseEditRead){
   await new Promise(resolve=>window.releaseEditRead=resolve);
   if(${refresh === '失败'})throw Error('刷新失败');
 }else if(window.updated&&${refresh === '被手动刷新取代'})await new Promise(resolve=>window.releaseManual=resolve);
 const payload=model?{kind:'native',format:'json',content:JSON.stringify({provider:'openai',model_id:revision})}:{kind:'mcp',transport:'http',url:'https://example.test/'+revision};
 const item={...resource,category:model?'model':'mcp',toolType:model?'icode':null,payload,revision};
 return {catalog:{resources:[item],applications:[],revision:'catalog-'+revision},acquired:[],derived:[]};
};`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(6000)
    await page.setContent('<!doctype html><main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    const edit = page.getByRole('button', { name: '编辑', exact: true })
    await edit.waitFor()
    await page.evaluate(() => { (window as any).updated = true; window.dispatchEvent(new Event('focus')) })
    await page.waitForFunction(() => !!(window as any).releaseEditRead)
    await edit.click()
    await assertLocatorVisible(page.getByRole('button', { name: '正在读取…', exact: true }))
    await assertLocatorCount(page.getByRole('dialog'), 0)
    if (refresh === '被手动刷新取代') {
      await page.getByRole('button', { name: '刷新', exact: true }).click()
      await page.waitForFunction(() => !!(window as any).releaseManual)
    }
    await page.evaluate(() => (window as any).releaseEditRead())
    if (refresh === '被手动刷新取代') {
      await page.getByRole('button', { name: '编辑', exact: true, includeHidden: true }).waitFor({ state: 'attached' })
      await assertLocatorCount(page.getByRole('dialog'), 0)
      await page.evaluate(() => (window as any).releaseManual())
      await edit.click()
    } else if (refresh === '失败') {
      await page.getByRole('button', { name: '知道了' }).click()
      await assertLocatorEnabled(edit)
      await assertLocatorCount(page.getByRole('dialog'), 0)
      await edit.click()
    }
    const field = page.getByRole('dialog').getByLabel(kind === 'model' ? '模型 ID' : 'HTTP 地址')
    await assertLocatorValue(field, kind === 'model' ? 'new' : 'https://example.test/new')
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.page').length), refresh === '被手动刷新取代' ? 3 : 2)
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.detail').length), refresh === '失败' ? 1 : 0)
    await page.getByRole('dialog').getByRole('button', { name: kind === 'model' ? '保存' : '识别并预览', exact: true }).click()
    await assertLocatorVisible(page.getByRole('dialog').getByText(/资源已被修改/))
    const action = kind === 'model' ? 'local.update-model' : 'local.mcp.preview'
    assert.equal(await page.evaluate(action => (window as any).calls.find((call: any) => call.action === action).body.expectedResourceRevision, action), 'new')
  } finally { await browser.close() }
})

caseTest('另一张资源卡的状态返回时保留当前按钮和键盘焦点', {
  category: 'unit', reason: '异步目标查询只更新对应卡片，空格键按下到松开期间不应丢失点击。',
}, async () => {
  const f = await statefulDialog('current')
  try {
    const { page } = f
    await f.waitForReads()
    await page.evaluate(() => { (window as any).audit.holdOther = true })
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await page.waitForFunction(() => !!(window as any).releaseOther)
    await assertLocatorVisible(f.card.getByText(/iCode 已更新/))
    const button = await f.card.getByRole('button', { name: '取消应用', exact: true }).elementHandle()
    await button.focus()
    await page.keyboard.down('Space')
    await page.evaluate(() => (window as any).releaseOther())
    await f.waitForReads()
    await page.keyboard.up('Space')
    await page.locator('article').getByText(/另一张卡的目标暂不可用/).waitFor()
    await page.getByRole('dialog').getByRole('heading', { name: '取消应用' }).waitFor()
    assert.equal(await button.evaluate(element => element.isConnected), true)
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.unapply-plan').length), 1)
  } finally { await f.close() }
})

for (const input of ['鼠标', '空格键']) caseTest(`窗口回焦刷新在${input}按下期间返回，松开后只核对一次取消应用`, {
  category: 'unit', reason: '后台读取不能锁住已有卡片或在点击中途换掉按钮。慢核对有反馈，放弃确认不写入。',
}, async () => {
  const f = await statefulDialog('current')
  try {
    const { page } = f
    await f.waitForReads()
    await page.evaluate(() => {
      Object.assign((window as any).audit, { holdNextRead: true, holdPlan: true })
      window.dispatchEvent(new Event('focus'))
    })
    await page.waitForFunction(() => !!(window as any).releaseRead)
    const button = f.card.getByRole('button', { name: '取消应用', exact: true })
    assert.equal(await button.evaluate(element => !!element.closest('[inert]')), false)
    if (input === '鼠标') { await button.hover(); await page.mouse.down() }
    else { await button.focus(); await page.keyboard.down('Space') }
    await page.evaluate(() => (window as any).releaseRead())
    await page.waitForFunction(() => (window as any).pendingLocalReads === 0)
    if (input === '鼠标') await page.mouse.up()
    else await page.keyboard.up('Space')
    await page.waitForFunction(() => !!(window as any).releasePlan)
    await f.waitForReads()
    const checking = f.card.getByRole('button', { name: '正在核对…' })
    await assertLocatorDisabled(checking)
    await page.evaluate(() => (window as any).releasePlan())
    const confirm = page.getByRole('dialog')
    await confirm.getByRole('button', { name: '取消', exact: true }).click()
    await confirm.waitFor({ state: 'detached' })
    await assertLocatorEnabled(button)
    const actions = await page.evaluate(() => (window as any).calls.map((call: any) => call.action))
    assert.deepEqual(actions.filter((action: string) => action.startsWith('local.unapply')), ['local.unapply-plan'])
  } finally { await f.close() }
})

for (const reopen of [false, true]) caseTest(`application never carries inputs across content revisions on ${reopen ? 'immediate reopen' : 'write rejection'}`, {
  category: 'unit', reason: 'A new catalog revision may carry changed resource content. Even with identical placeholder names, the existing dialog cannot authorize another write or reuse credentials.',
}, async () => {
  const f = await statefulDialog('empty', true)
  try {
    const dialog = await f.open()
    await dialog.getByLabel('凭据 TOKEN').fill('fixture-value')
    await dialog.getByLabel('本机参数 ROOT').fill('fixture-root')
    await dialog.getByRole('checkbox', { name: '选择 QA' }).check()
    await f.page.evaluate(hold => Object.assign((window as any).audit, { mode: 'resource-changed', holdNextRead: hold }), reopen)
    await dialog.getByRole('button', { name: '应用 Code' }).click()
    if (reopen) {
      await f.page.waitForFunction(() => !!(window as any).releaseRead)
      await dialog.getByRole('button', { name: '关闭' }).click()
      await f.open()
      await dialog.getByRole('button', { name: '关闭' }).waitFor()
      await f.page.evaluate(() => (window as any).releaseRead())
    }
    await dialog.getByText('资源内容已变化，请关闭弹窗后重新读取', { exact: true }).waitFor()
    assert.equal(await dialog.locator('input[type=password], input[type=text], input:checked').count(), 0)
    assert.equal(await dialog.locator('[data-apply]:enabled, [data-cancel]:enabled').count(), 0)
    assert.equal(await dialog.getByRole('button', { name: '应用所选' }).isDisabled(), true)
    assert.equal(await dialog.getByRole('button', { name: '重新读取' }).count(), 0)
    if (!reopen) await captureResourceUi(f.page, 'revision-change')
    await dialog.getByRole('button', { name: '关闭' }).click()
    await f.open()
    await dialog.getByLabel('凭据 TOKEN').waitFor()
    assert.equal(await dialog.getByLabel('凭据 TOKEN').inputValue(), '')
    assert.equal(await dialog.getByLabel('本机参数 ROOT').inputValue(), '')
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'local.apply').length), 1)
  } finally { await f.close() }
})

for (const navigationFirst of [true, false]) caseTest(`write readback and manual refresh release list controls with navigation finishing ${navigationFirst ? 'first' : 'last'}`, {
  category: 'unit', reason: 'Both requests overlap after close. The latest page owns the loading state even when the previous request resolves out of order. Verify an actual pointer click on a card.',
}, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.pause = true })
    await dialog.getByRole('button', { name: '应用 Code' }).click()
    await f.page.waitForFunction(() => !!(window as any).releaseApply)
    await dialog.getByRole('button', { name: '关闭' }).click()
    await f.page.evaluate(() => { (window as any).audit.holdNextRead = true })
    await f.page.getByRole('button', { name: '刷新', exact: true }).click()
    await f.page.waitForFunction(() => !!(window as any).releaseRead)
    await f.page.evaluate(hold => { const w = window as any; w.audit.holdRefresh = hold; w.releaseApply() }, navigationFirst)
    if (navigationFirst) await f.page.waitForFunction(() => !!(window as any).releaseRefresh)
    else await f.card.getByText('最新', { exact: true }).waitFor()
    await f.page.evaluate(() => (window as any).releaseRead())
    await f.page.waitForFunction(() => (window as any).readReleased)
    if (navigationFirst) await f.page.evaluate(() => { const w = window as any; w.audit.holdRefresh = false; w.releaseRefresh() })
    await f.card.getByText('最新', { exact: true }).waitFor()
    const results = f.page.locator('[data-resource-results]')
    assert.equal(await results.evaluate((node: HTMLElement) => node.inert), false)
    assert.equal(await results.getAttribute('aria-busy'), null)
    if (!navigationFirst) await captureResourceUi(f.page, 'close-and-refresh')
    await f.open()
    await dialog.getByRole('button', { name: '取消 iCode · Code' }).waitFor()
  } finally { await f.close() }
})

caseTest('an application dialog reopened during a failed read has one inline recovery action', {
  category: 'unit', reason: 'The new dialog joins the pending read, receives its failure and retries that read without duplicate error modals or replaying the write.',
}, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.holdNextRead = true })
    await dialog.getByRole('button', { name: '应用 Code' }).click()
    await f.page.waitForFunction(() => !!(window as any).releaseRead)
    await dialog.getByRole('button', { name: '关闭' }).click()
    await f.open()
    await dialog.getByRole('button', { name: '关闭' }).waitFor()
    await f.page.evaluate(() => { const w = window as any; w.audit.failRead = true; w.releaseRead() })
    await dialog.getByText(/测试读取失败/).waitFor()
    assert.equal(await f.page.locator('[role=dialog], [role=alertdialog]').count(), 1)
    await captureResourceUi(f.page, 'reopen-read-failed')
    await f.page.evaluate(() => { (window as any).audit.failRead = false })
    await dialog.getByRole('button', { name: '重新读取' }).click()
    await dialog.getByRole('button', { name: '取消 iCode · Code' }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'local.apply').length), 1)
  } finally { await f.close() }
})

caseTest('an unconfirmed write still needs verification on close after a failed manual read', {
  category: 'unit', reason: 'Only a successful read settles an unconfirmed write. Closing after a failed manual read must verify the list without repeating the operation.',
}, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.mode = 'unknown' })
    await dialog.getByRole('button', { name: '应用 Code' }).click()
    await f.page.evaluate(() => { (window as any).audit.failRead = true })
    await dialog.getByRole('button', { name: '重新读取' }).click()
    await dialog.getByText(/刷新失败：测试读取失败/).waitFor()
    await f.page.evaluate(() => { (window as any).audit.failRead = false })
    await dialog.getByRole('button', { name: '关闭' }).click()
    await f.page.waitForFunction(() => (window as any).calls.filter((c: any) => c.action === 'local.page').length === 3)
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'local.apply').length), 1)
  } finally { await f.close() }
})

caseTest('application selection projects row checks, counts and tri-state selection from confirmed results', { category: 'unit', reason: 'A real production dialog receives changed application rows. One success removes only that row; all-success empties selection, while failure preserves it. All-select follows individual checks.' }, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open(), code = dialog.getByRole('checkbox', { name: '选择 Code', exact: true }), qa = dialog.getByRole('checkbox', { name: '选择 QA', exact: true }), all = dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行', exact: true })
    await code.check(); assert.equal(await all.evaluate((node: HTMLInputElement) => node.indeterminate), true)
    await qa.check(); assert.equal(await all.isChecked(), true)
    await captureResourceUi(f.page, '01-selected-all')
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    await f.page.waitForFunction(() => { const button = document.querySelector<HTMLButtonElement>('[aria-label="应用 QA"]'); return button && !button.disabled })
    assert.equal(await dialog.getByRole('button', { name: '应用所选（1）', exact: true }).count(), 1)
    assert.equal(await qa.isChecked(), true)
    await captureResourceUi(f.page, '02-single-success-keeps-other-selection')
    await f.page.evaluate(() => { (window as any).audit.mode='failed' })
    await dialog.getByRole('button', { name: '应用 QA', exact: true }).click()
    await dialog.getByText(/目标拒绝写入/).waitFor(); assert.equal(await qa.isChecked(), true)
    await captureResourceUi(f.page, '04-failure-keeps-selection')
    await f.page.evaluate(() => { (window as any).audit.mode='normal' })
    await dialog.getByRole('button', { name: '应用所选（1）', exact: true }).click()
    await dialog.getByRole('button', { name: '取消 iCode · QA', exact: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '应用所选', exact: true }).isDisabled(), true)
    assert.equal(await dialog.locator('[data-row-key]:checked').count(), 0)
    await captureResourceUi(f.page, '05-all-success')
  } finally { await f.close() }
})

for (const operation of ['apply', 'sync', 'bulk', 'unapply'] as const) caseTest(`closing ${operation} retains the resource busy state across list repaint until its submitted work settles`, { category: 'unit', reason: 'Controlled pending writes prove that closing cannot release another entry for the same resource. A different resource remains usable; no second write is submitted, and the entry recovers after settlement.' }, async () => {
  const f = await statefulDialog(operation === 'sync' ? 'outdated' : operation === 'unapply' ? 'current' : 'empty')
  try {
    await f.page.evaluate(() => { (window as any).audit.pause=true })
    if (operation === 'sync') await f.card.getByRole('button', { name: '同步', exact: true }).click()
    else await f.open()
    const dialog = f.page.locator('.resource-dialog').first()
    if (operation === 'apply') await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    if (operation === 'bulk') { await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行', exact: true }).check(); await dialog.getByRole('button', { name: '应用所选（2）', exact: true }).click() }
    if (operation === 'unapply') { await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).click(); await f.page.getByRole('button', { name: '确认', exact: true }).click() }
    await f.page.waitForFunction(() => typeof (window as any).releaseApply === 'function')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    const pages = await f.page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.page').length)
    await f.page.evaluate(() => { const w=window as any;w.setResourceIdentity({revision:2,status:'ready',value:{identity:{contractVersion:1,subject:'user-b',serviceBindingId:'sha256:'+'a'.repeat(64)},identityRevision:'user-b'}}) })
    await f.page.waitForFunction(previous => (window as any).calls.filter((call: any) => call.action === 'local.page').length > previous, pages)
    await f.waitForReads()
    for (const label of ['应用到 Agent', '移除资源', ...(operation === 'sync' ? ['同步'] : []), ...(operation === 'unapply' ? ['取消应用'] : [])]) assert.equal(await f.card.getByRole('button', { name: label, exact: true }).isDisabled(), true, label)
    const other = f.page.locator('article.ui-section').filter({ has: f.page.getByRole('heading', { name: 'other-resource', exact: true }) })
    assert.equal(await other.getByRole('button', { name: '应用到 Agent', exact: true }).isEnabled(), true)
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any)=>['local.apply','local.unapply'].includes(c.action)).length), 1)
    await captureResourceUi(f.page, `06-${operation}-closed-still-busy`)
    await f.page.evaluate(() => { const w=window as any;w.audit.pause=false;w.releaseApply() })
    await f.page.waitForFunction(() => [...document.querySelectorAll('button')].some(b=>b.textContent==='应用到 Agent'&&!b.disabled&&!b.closest('article')?.textContent?.includes('other-resource')))
    const writes = await f.page.evaluate(() => (window as any).calls.filter((c: any)=>['local.apply','local.unapply'].includes(c.action)).length)
    assert.equal(writes, operation === 'bulk' ? 2 : 1)
    await captureResourceUi(f.page, `07-${operation}-completed`)
  } finally { await f.close() }
})

for (const operation of ['apply', 'unapply'] as const) caseTest(`${operation} retains success after refresh failure and retries only the read`, { category: 'unit', reason: 'A successful mutation followed by a failed list read must not leave the dialog inert, re-enable stale actions or replay the mutation; the explicit read retry restores authoritative rows.' }, async () => {
  const f = await statefulDialog(operation === 'unapply' ? 'current' : 'empty')
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.refreshFails=true })
    await dialog.getByRole('button', { name: operation === 'apply' ? '应用 Code' : '取消 iCode · Code', exact: true }).click()
    if (operation === 'unapply') await f.page.getByRole('button', { name: '确认', exact: true }).click()
    await dialog.getByText(/操作已结束，刷新失败：列表读取失败/).waitFor()
    assert.equal(await dialog.locator('[inert]').count(), 0)
    assert.equal(await dialog.getByRole('button', { name: '应用 QA', exact: true }).isDisabled(), true)
    assert.equal(await dialog.getByRole('button', { name: '重新读取', exact: true }).isEnabled(), true)
    await captureResourceUi(f.page, `08-${operation}-refresh-failed`)
    await f.page.evaluate(() => { (window as any).audit.refreshFails=false })
    await dialog.getByRole('button', { name: '重新读取', exact: true }).click()
    await f.page.waitForFunction(() => [...document.querySelectorAll<HTMLButtonElement>('[data-apply]')].some(b=>b.getAttribute('aria-label')==='应用 QA'&&!b.disabled))
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any)=>['local.apply','local.unapply'].includes(c.action)).length), 1)
    await captureResourceUi(f.page, `09-${operation}-read-recovered`)
  } finally { await f.close() }
})

caseTest('post-apply refresh stays busy and declining bulk overwrite is cancellation without a confirmed write', { category: 'unit', reason: 'Controlled refresh latency prevents a second click on the stale row. Declining a separate batch confirmation retains selections and reports cancellation rather than a failure.' }, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.holdRefresh=true })
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    await f.page.waitForFunction(() => typeof (window as any).releaseRefresh==='function')
    assert.equal(await dialog.getByRole('button', { name: '应用 Code', exact: true }).isDisabled(), true)
    await captureResourceUi(f.page, '10-refresh-in-progress')
    await f.page.evaluate(() => { const w=window as any;w.audit.holdRefresh=false;w.releaseRefresh() })
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.mode='overwrite' })
    await dialog.getByRole('checkbox', { name: '选择 QA', exact: true }).check()
    await dialog.getByRole('button', { name: '应用所选（1）', exact: true }).click()
    await captureResourceUi(f.page, '11-overwrite-confirmation')
    await f.page.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.getByText(/QA：已取消本次应用/).waitFor()
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 QA', exact: true }).isChecked(), true)
    assert.equal(await dialog.getByText(/QA：失败/).count(), 0)
    assert.equal(await f.page.evaluate(() => (window as any).calls.filter((c: any)=>c.action==='local.apply'&&c.body.confirmedOverwrite).length), 0)
    await captureResourceUi(f.page, '12-overwrite-cancelled')
  } finally { await f.close() }
})


caseTest('unapply controller reconfirms changed plans and stops when modified content is not approved', { category: 'unit', reason: 'All UI entry points use one controller; stale plans require renewed approval and rejecting deletion of modified content must stop the operation without retrying or treating it as success.' }, async () => {
  const { runApplicationUnapply } = await import('../../../domain/agent-resources/src/client/ui/application-unapply.js')
  const address = { resourceId: 'r', target: 't', nativeId: 'opaque-native-key', expectedRevision: 'v1' }
  const plan = { ...address, resourceName: 'skill', category: 'skill' as const, targetName: 'Agent', revision: 'v1', key: 'k1', policy: { kind: 'remove-installation' as const } }
  const requests: any[] = [], confirmations: string[] = []
  const result = await runApplicationUnapply({
    plan: async () => plan,
    execute: async request => {
      requests.push(request)
      return requests.length === 1
        ? { status: 'plan-changed', plan: { ...plan, revision: 'v2', key: 'k2' }, effects: [], binding: 'retained' }
        : { status: 'confirmation-required', reason: 'local-modifications', target: '/install', effects: [{ kind: 'activation', state: 'disabled' }, { kind: 'installation', state: 'modified' }], binding: 'retained' }
    },
    confirm: async value => { confirmations.push(value.title); return confirmations.length < 3 },
  }, address)
  assert.equal(result, undefined)
  assert.deepEqual(confirmations, ['取消应用', '取消应用', '当前内容与安装时不一致。'])
  assert.equal(requests.length, 2)
  assert.equal(requests[1].expectedRevision, 'v2')
  assert.equal(requests[1].expectedPlanKey, 'k2')
  assert.equal(requests.some(request => request.confirmModified), false, 'declining never authorizes modified content deletion')
})

caseTest('unapply controller offers record-only cleanup only for a structured unavailable plan', { category: 'unit', reason: 'Target availability is a backend fact, independent of error wording and native-key shape. The user must explicitly approve record-only cleanup before allowUnreachable can be sent.' }, async () => {
  const { runApplicationUnapply } = await import('../../../domain/agent-resources/src/client/ui/application-unapply.js')
  const address = { resourceId: 'r', target: 't', nativeId: 'uninterpreted', expectedRevision: 'v1' }
  const plan = { ...address, resourceName: 'skill', category: 'skill' as const, targetName: 'Agent', revision: 'v1', key: 'rescue-key', policy: { kind: 'record-only' as const, reason: 'unreachable' as const }, unreachable: { reason: 'discovery-failed' as const, message: '任意本地化文案' } }
  const requests: any[] = []
  let approval = false
  const actions = {
    plan: async () => plan,
    execute: async (request: any) => { requests.push(request); return { status: 'completed' as const, resources: [], applications: [], revision: 'v2', effects: [{ kind: 'entry' as const, state: 'untouched' as const }], binding: 'removed' as const, rescued: true as const } },
    confirm: async (value: { title: string }) => { assert.equal(value.title, '目标不可达'); return approval },
  }
  assert.equal(await runApplicationUnapply(actions, address), undefined)
  assert.equal(requests.length, 0)
  approval = true
  const result = await runApplicationUnapply(actions, address)
  assert.equal(result?.rescued, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].allowUnreachable, true)
  assert.equal(requests[0].expectedPlanKey, plan.key)
})

caseTest('closing a submitted synchronization keeps the exact native operation running after target refresh', { category: 'unit', reason: 'Closing dismisses the view rather than canceling the explicitly requested synchronization, including while target discovery is pending. The eventual request must retain the original native address.' }, async () => {
  const built = await compileUi(`
resource.payload.env={};resource.revision='entry-new';
const target=JSON.stringify([owner.adapterId,owner.instanceId]);
const applications=[{resourceId:resource.id,target,category:'mcp',nativeId:'Code/mcp/test-mcp',appliedRevision:'entry-old'}];
let targetCalls=0;
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications,revision:'catalog-1'},acquired:[],derived:[]};
 if(body.action==='catalog.list'||body.action==='local.account')return [];
 if(body.action==='identity')return {account:{userId:'u',username:'User'},roster:{groups:[]}};
 if(body.action==='local.apply-targets'){
  targetCalls++;
  const result={targets:[{owner,name:'iCode',target,applicationTargets:[['Code','编程']],applied:true,appliedApplicationTargets:['Code'],requiresCredentials:[],requiresParameters:[]}]};
  if(targetCalls===2)return new Promise(resolve=>{window.releaseTargetRefresh=()=>resolve(result)});
  return result;
 }
 if(body.action==='local.apply')return {appliedRevision:'catalog-2',nativeId:'Code/mcp/test-mcp'};
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    const sync = page.getByRole('button', { name: '同步', exact: true })
    await page.waitForFunction(() => { const button = [...document.querySelectorAll('button')].find(button => button.textContent === '同步'); return button && !button.disabled })
    await sync.click()
    await page.waitForFunction(() => typeof (window as any).releaseTargetRefresh === 'function')
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.evaluate(() => { const w=window as any; w.setResourceIdentity({revision:2,status:'ready',value:{identity:{contractVersion:1,subject:'user-b',serviceBindingId:'sha256:'+'a'.repeat(64)},identityRevision:'user-b'}}); w.releaseTargetRefresh() })
    await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.apply'))
    const applied = await page.evaluate(() => (window as any).calls.find((call: any) => call.action === 'local.apply').body)
    assert.equal(applied.expectedNativeId, 'Code/mcp/test-mcp')
    assert.equal(applied.applicationTarget, 'Code')
    assert.equal(applied.expectedRevision, 'catalog-1')
  } finally { await browser.close() }
})

caseTest('同步时仅在窗口仍打开时追加覆盖确认，关窗或页面销毁后不覆盖', { category: 'unit', reason: '已发出的同步预检可以结束，但关闭进度不授予覆盖权。保持打开时仍验证确认的原地址和修订。' }, async () => {
  const built = await compileUi(`
resource.payload.env={};resource.revision='entry-new';
const target=JSON.stringify([owner.adapterId,owner.instanceId]);
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications:[{resourceId:resource.id,target,category:'mcp',nativeId:'Code/mcp/test-mcp',appliedRevision:'old'}],revision:'catalog-1'},acquired:[],derived:[]};
 if(body.action==='catalog.list'||body.action==='local.account')return [];
 if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',target,applicationTargets:[['Code','编程']],applied:true,appliedApplicationTargets:['Code'],requiresCredentials:[],requiresParameters:[]}]};
 if(body.action==='local.apply')return body.confirmedOverwrite?{appliedRevision:'catalog-2',nativeId:'Code/mcp/test-mcp'}:new Promise(resolve=>{window.releaseApply=()=>resolve({overwrite:true,nativeId:'Code/mcp/test-mcp',targetKey:'c'.repeat(64)})});
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    for (const mode of ['open', 'closed', 'teardown']) {
      const page = await browser.newPage()
      await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
      await page.waitForFunction(() => { const button = [...document.querySelectorAll('button')].find(button => button.textContent === '同步'); return button && !button.disabled })
      await page.getByRole('button', { name: '同步', exact: true }).click()
      await page.waitForFunction(() => typeof (window as any).releaseApply === 'function')
      const sync = page.getByRole('button', { name: '同步', exact: true })
      if (mode === 'closed') {
        await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
        await assertLocatorDisabled(sync)
      }
      await page.evaluate(() => {
        const w = window as any
        w.setResourceIdentity({ revision: 2, status: 'ready', value: { identity: { contractVersion: 1, subject: 'user-b', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, identityRevision: 'user-b' } })
        w.releaseApply()
      })
      const confirmation = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: '覆盖已有的 MCP？', exact: true }) })
      if (mode === 'closed') {
        await assertLocatorEnabled(sync)
        await assertLocatorCount(confirmation, 0)
        assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.apply').length), 1)
        await page.close()
        continue
      }
      await confirmation.waitFor()
      if (mode === 'teardown') {
        const oldConfirm = await confirmation.getByRole('button', { name: '确认覆盖', exact: true }).elementHandle()
        await page.evaluate(() => (window as any).pageLifetime.abort())
        await confirmation.waitFor({ state: 'detached' })
        await oldConfirm!.evaluate(button => (button as HTMLElement).click())
        assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.apply').length), 1)
      } else {
        await confirmation.getByRole('button', { name: '确认覆盖', exact: true }).click()
        await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.apply' && call.body.confirmedOverwrite))
        const writes = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.apply'))
        assert.equal(writes.length, 2)
        assert.equal(writes[1].body.expectedNativeId, 'Code/mcp/test-mcp')
        assert.equal(writes[1].body.expectedRevision, 'catalog-1')
      }
      await page.close()
    }
  } finally { await browser.close() }
})

caseTest('failed fresh target lookup never automatically synchronizes from cached rows', { category: 'unit', reason: 'A cached actionable row can be displayed, but a failed explicit refresh must stop automatic execution while preserving the failure reason.' }, async () => {
  const built = await compileUi(`
resource.payload.env={};resource.revision='entry-new';
const target=JSON.stringify([owner.adapterId,owner.instanceId]);let targetCalls=0;
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications:[{resourceId:resource.id,target,category:'mcp',nativeId:'Code/mcp/test-mcp',appliedRevision:'old'}],revision:'r1'},acquired:[],derived:[]};
 if(body.action==='catalog.list'||body.action==='local.account')return [];
 if(body.action==='identity')return {account:{userId:'u',username:'User'},roster:{groups:[]}};
 if(body.action==='local.apply-targets'){if(++targetCalls>1)throw new Error('fixture target refresh failed');return {targets:[{owner,name:'iCode',target,applicationTargets:[['Code','编程']],applied:true,appliedApplicationTargets:['Code'],requiresCredentials:[],requiresParameters:[]}]};}
 if(body.action==='local.apply')throw new Error('must not execute');
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.waitForFunction(() => { const button = [...document.querySelectorAll('button')].find(button => button.textContent === '同步'); return button && !button.disabled })
    await page.getByRole('button', { name: '同步', exact: true }).click()
    await page.getByRole('dialog').getByText('fixture target refresh failed', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.apply').length), 0)
    assert.equal(await page.getByRole('button', { name: '同步 编程', exact: true }).isDisabled(), true)
  } finally { await browser.close() }
})

caseTest('malformed application success is shown as failure and never records a source version', { category: 'unit', reason: 'An incomplete successful transport reply cannot advance the CAS chain, display native success or produce a version sidecar record.' }, async () => {
  const built = await compileUi(`
resource.payload.env={};
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[{localId:resource.id,publicationId:'p',version:'1.0.0'}],derived:[]};
 if(body.action==='catalog.list')return [];
 if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',requiresCredentials:[],requiresParameters:[]}]};
 if(body.action==='local.apply')return {};
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('button', { name: '应用 应用此目标', exact: true }).click()
    await page.getByText(/资源应用回复不完整/).waitFor()
    assert.equal(await page.getByText(/已保存 ·/).count(), 0)
    assert.equal(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'local.applied-record')), false)
  } finally { await browser.close() }
})

caseTest('bulk synchronization keeps adapter identity and exact native addresses for equal instance ids', { category: 'unit', reason: 'Selection and grouping must include the adapter-owned target. Every existing-application row in bulk must use the same exact-sync contract as a single row.' }, async () => {
  const built = await compileUi(`
resource.payload.env={};resource.revision='new';
const second={...owner,adapterId:'codex'};
const target=JSON.stringify([owner.adapterId,owner.instanceId]),other=JSON.stringify([second.adapterId,second.instanceId]);
const applications=[{resourceId:resource.id,target,category:'mcp',nativeId:'Code/mcp/test-mcp',appliedRevision:'old'},{resourceId:resource.id,target:other,category:'mcp',nativeId:'mcp:test-mcp',appliedRevision:'old'}];
let count=0;
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications,revision:'r1'},acquired:[],derived:[]};
 if(body.action==='catalog.list'||body.action==='local.account')return [];
 if(body.action==='identity')return {account:{userId:'u',username:'User'},roster:{groups:[]}};
 if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',target,applicationTargets:[['Code','编程']],requiresCredentials:[],requiresParameters:[]},{owner:second,name:'Codex',target:other,requiresCredentials:[],requiresParameters:[]}]};
 if(body.action==='local.apply')return {appliedRevision:'r'+(++count+1),nativeId:body.expectedNativeId};
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    const first = page.getByRole('checkbox', { name: '选择 编程', exact: true }), second = page.getByRole('checkbox', { name: '选择 应用此目标', exact: true })
    await first.check(); assert.equal(await second.isChecked(), false); await second.check()
    await page.getByRole('button', { name: '应用所选（2）', exact: true }).click()
    await page.waitForFunction(() => (window as any).calls.filter((call: any) => call.action === 'local.apply').length === 2)
    const calls = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.apply').map((call: any) => call.body))
    assert.deepEqual(calls.map((call: any) => [call.owner.adapterId, call.expectedNativeId]), [['chrys', 'Code/mcp/test-mcp'], ['codex', 'mcp:test-mcp']])
    assert.deepEqual(calls.map((call: any) => call.expectedRevision), ['r1', 'r2'])
  } finally { await browser.close() }
})

caseTest('ordinary application refuses a resource revision different from the displayed card', { category: 'unit', reason: 'Freshness belongs to the common execution path, not only auto-sync. A newer target view cannot silently authorize content different from the resource the user opened.' }, async () => {
  const built = await compileUi(`
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
 if(body.action==='catalog.list'||body.action==='local.account')return [];
 if(body.action==='identity')return {account:{userId:'u',username:'User'},roster:{groups:[]}};
 if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:'catalog-new',resourceRevision:'different-content',eligibility:{allowed:true},relations:[],targets:[{owner,name:'iCode',target:'target',requiresCredentials:[],requiresParameters:[],rows:[{rowId:'opaque-row',label:'目标',relationState:'unapplied',action:'apply',applicationKeys:[],requiresCredentials:[],requiresParameters:[]}]}]};
 if(body.action==='local.apply')throw new Error('must not execute');
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('dialog').getByText('资源内容已变化，请关闭弹窗后重新读取', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '应用 目标', exact: true }).isDisabled(), true)
    assert.equal(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'local.apply')), false)
  } finally { await browser.close() }
})

caseTest('a row sends only its backend-declared credential fields after a union form is filled', { category: 'unit', reason: 'The shared form may retain values for several selected rows, but each native request must receive only that row\'s declared names.' }, async () => {
  const built = await compileUi(`
const second={...owner,adapterId:'codex',instanceId:'other'};
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:'r1'},acquired:[],derived:[]};
 if(body.action==='catalog.list'||body.action==='local.account')return [];
 if(body.action==='identity')return {account:{userId:'u',username:'User'},roster:{groups:[]}};
 if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',requiresCredentials:['FIRST'],requiresParameters:[]},{owner:second,name:'Codex',requiresCredentials:['SECOND'],requiresParameters:['ROOT']}]};
 if(body.action==='local.apply')return {appliedRevision:'r2',nativeId:'native'};
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    const buttons = page.getByRole('button', { name: '应用 应用此目标', exact: true })
    await page.getByLabel('凭据 FIRST', { exact: true }).waitFor()
    await page.getByLabel('凭据 SECOND', { exact: true }).waitFor()
    await page.getByLabel('本机参数 ROOT', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('凭据 FIRST', { exact: true }).evaluate(el => (el as HTMLInputElement).required), true)
    assert.equal(await page.getByLabel('本机参数 ROOT', { exact: true }).evaluate(el => (el as HTMLInputElement).required), true)
    assert.equal(await page.locator('.arc-required-mark').count(), 3, '所有必填凭据和本机参数均有视觉必填标记')
    const bulk = page.getByRole('button', { name: /^应用所选/ })
    const dialog = page.getByRole('dialog')
    const icodeTargetCard = dialog.locator('div', { hasText: 'iCode' }).filter({ has: page.locator('input[type="checkbox"]') }).last()
    const icodeTargetCheckbox = icodeTargetCard.getByRole('checkbox', { name: '选择 应用此目标', exact: true })
    await icodeTargetCheckbox.check()
    assert.equal(await bulk.isDisabled(), true)
    assert.equal(await bulk.getAttribute('title'), '请先填写：FIRST')
    await icodeTargetCheckbox.uncheck()
    assert.equal(await buttons.nth(0).isDisabled(), true)
    assert.equal(await buttons.nth(1).isDisabled(), true)
    await page.getByLabel('凭据 FIRST', { exact: true }).fill('first-fixture')
    assert.equal(await buttons.nth(0).isDisabled(), false, 'another target missing credentials does not block this row')
    assert.equal(await buttons.nth(1).isDisabled(), true)
    await page.getByLabel('凭据 SECOND', { exact: true }).fill('second-fixture')
    assert.equal(await buttons.nth(1).isDisabled(), true, 'required local parameters also gate the row before execution')
    await page.getByLabel('本机参数 ROOT', { exact: true }).fill('fixture-root')
    await buttons.nth(0).click()
    await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.apply'))
    const call = await page.evaluate(() => (window as any).calls.find((call: any) => call.action === 'local.apply').body)
    assert.deepEqual(call.credentials, { FIRST: 'first-fixture' })
    assert.deepEqual(call.parameters, {}, 'another target local parameter must not leak into this request')
  } finally { await browser.close() }
})

caseTest('application receipt failure keeps the applied result and advances the UI revision chain', {
  category: 'unit', reason: 'The browser uses one owner operation, displays the explicit receipt failure and preserves the native applied revision for a subsequent row without issuing a second receipt write.',
}, async () => {
  const built = await compileUi(`
resource.payload.env={};let revision='r1';
const handle=(body)=>{
 if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision},acquired:[{localId:resource.id,publicationId:'p',version:'1.0.0'}],derived:[]};
 if(body.action==='catalog.list')return [];
 if(body.action==='local.apply-targets')return {targets:[{owner,name:'iCode',applicationTargets:[['Code','Code'],['QA','QA']],requiresCredentials:[],requiresParameters:[]}]};
 if(body.action==='local.apply'){revision='r2';return {nativeId:body.applicationTarget+'/mcp/test-mcp',appliedRevision:'r2',applicationRecord:{status:'failed',message:'receipt disk unavailable'}};}
 throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '应用到 Agent' }).click()
    await page.getByRole('button', { name: '应用 Code', exact: true }).click()
    await page.getByText('iCode · Code：已保存 · 生效未确认', { exact: true }).waitFor()
    await page.getByText(/应用版本登记失败.*receipt disk unavailable/).waitFor()
    await page.getByRole('button', { name: '应用 QA', exact: true }).click()
    await page.getByText('iCode · QA：已保存 · 生效未确认', { exact: true }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const applies = calls.filter(call => call.action === 'local.apply')
    assert.equal(applies.length, 2)
    assert.deepEqual(applies.map(call => call.body.expectedRevision), ['r1', 'r2'])
    assert.deepEqual(applies[0]!.body.applicationRecord, { target: JSON.stringify(['chrys', 'ins-1']), version: '1.0.0' })
    assert.equal(calls.some(call => call.action === 'local.applied-record'), false)
  } finally { await browser.close() }
})

caseTest('MCP sync preserves activation and refreshes the applied version before target reload finishes', {
  category: 'unit',
  reason: 'Synchronization preserves the existing switch and updates the applied version immediately after local readback, even when the target refresh is slow.',
}, async () => {
  const built = await compileUi(`
resource.payload.env={};
let revision='r1',appliedVersion='1.0.0',targetReloadCalls=0;
let releaseTargetReload=null;
window.__releaseTargetReload=()=>releaseTargetReload&&releaseTargetReload();
const targetKey=JSON.stringify(['chrys','ins-1']);
const handle=(body)=>{
  if(body.action==='local.list')return {
    catalog:{resources:[resource],applications:[{resourceId:resource.id,target:targetKey,category:'mcp',nativeId:'Code/mcp/test-mcp',appliedRevision:appliedVersion==='1.0.1'?resource.revision:'old-rev'}],revision},
    acquired:[{localId:resource.id,publicationId:'p',version:'1.0.1',localRevision:resource.revision}],
    applied:[{localId:resource.id,target:targetKey,nativeId:'Code/mcp/test-mcp',version:appliedVersion,appliedRevision:revision}],
    derived:[],
  };
  if(body.action==='catalog.list')return [];
  if(body.action==='local.apply-targets'){
    targetReloadCalls++;
    const reply={targets:[{owner,name:'iCode',target:targetKey,applicationTargets:[['Code','Code']],requiresCredentials:[],requiresParameters:[],applied:true,appliedApplicationTargets:['Code']}]};
    if(appliedVersion==='1.0.1'&&targetReloadCalls>=3)return new Promise(resolve=>{releaseTargetReload=()=>resolve(reply)});
    return reply;
  }
  if(body.action==='local.apply'){appliedVersion='1.0.1';revision='r2';return {nativeId:'Code/mcp/test-mcp',target:targetKey,appliedRevision:'r2',applicationRecord:{status:'recorded'}};}
  throw new Error('unexpected '+body.action);
}`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'test-mcp' }).waitFor()
    await page.getByRole('img', { name: 'MCP 启用状态说明' }).waitFor()
    await page.getByRole('button', { name: '同步', exact: true }).click()
    const dialog = page.locator('.resource-dialog').filter({ has: page.getByRole('heading', { name: '同步到 Agent：test-mcp' }) })
    await dialog.getByText('iCode · Code：已保存 · 生效未确认', { exact: true }).waitFor()
    await dialog.getByText(/已保留原启用状态.*Agent 管理/).waitFor()
    const href = await dialog.getByRole('link', { name: '在 Agent 管理中查看配置' }).getAttribute('href')
    const query = new URLSearchParams(href!.split('?')[1])
    assert.equal(query.get('target'), JSON.stringify(['chrys', 'ins-1']))
    assert.equal(query.get('category'), 'mcp')
    assert.equal(query.get('nativeId'), 'Code/mcp/test-mcp')
    await dialog.getByText('Code · v1.0.1', { exact: true }).waitFor()
    assert.equal(await dialog.getByText('Code · v1.0.0', { exact: true }).count(), 0)
    await dialog.getByText(/已同步至 v1\.0\.1/).waitFor()
    await page.evaluate(() => (window as unknown as { __releaseTargetReload?: () => void }).__releaseTargetReload?.())
  } finally { await browser.close() }
})

caseTest('closing the apply dialog without work never reads back the local page and keeps the entry ready', {
  category: 'unit', reason: 'Closing before any submitted write must not reconcile the page, whether target discovery is still pending or already completed; the card entry stays clickable without aria-busy.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const applyEntry = f.card.getByRole('button', { name: '应用到 Agent', exact: true })
    await f.page.waitForFunction(() => (window as any).calls.filter((call: any) => call.action === 'local.apply-targets').length >= 2)
    await f.waitForReads()
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length

    await f.page.evaluate(() => { (window as any).audit.holdTargets = true })
    const pendingDialog = await f.open()
    await pendingDialog.getByRole('heading', { name: '应用到 Agent：test-mcp', exact: true }).waitFor()
    await f.page.waitForFunction(() => typeof (window as any).releaseTargets === 'function')
    await pendingDialog.getByRole('button', { name: '关闭', exact: true }).click()
    assert.equal(await f.page.locator('.resource-dialog').count(), 0)
    assert.equal(await applyEntry.isEnabled(), true, 'closing a pending target lookup leaves the card entry clickable')
    assert.notEqual(await applyEntry.getAttribute('aria-busy'), 'true', 'closing without writes leaves no spinner on the card entry')
    assert.equal((await callsOf()).filter(call => call.action === 'local.page').length, baselinePage, 'closing a pending dialog triggers no local.page reconcile')
    await f.page.evaluate(() => { (window as any).releaseTargets() })
    await f.waitForReads()
    assert.equal((await callsOf()).filter(call => call.action === 'local.page').length, baselinePage, 'a late target reply after close triggers no local.page')

    const loadedDialog = await f.open()
    await loadedDialog.getByRole('button', { name: '应用 Code', exact: true }).waitFor()
    await f.page.waitForFunction(() => document.querySelectorAll('.resource-dialog .arc-warmup-note:not([hidden])').length === 0)
    await loadedDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await loadedDialog.waitFor({ state: 'detached' })
    await f.waitForReads()
    assert.equal((await callsOf()).filter(call => call.action === 'local.page').length, baselinePage, 'closing a loaded dialog without work triggers no local.page reconcile')
    assert.equal(await applyEntry.isEnabled(), true)
    assert.notEqual(await applyEntry.getAttribute('aria-busy'), 'true')
    await captureResourceUi(f.page, 'dialog-close-idle')
  } finally { await f.close() }
})

caseTest('closing after a completed apply and shared readback issues no extra local page or target requests', {
  category: 'unit', reason: 'Once the dialog observes its post-write shared local.page and local.apply-targets refresh completed, closing must not duplicate either read, and the main card already reflects the applied row.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    await f.page.waitForFunction(() => { const button = document.querySelector<HTMLButtonElement>('.resource-dialog [aria-label="应用 QA"]'); return button !== null && !button.disabled })
    await f.page.waitForFunction(() => document.querySelectorAll('.resource-dialog .arc-warmup-note:not([hidden])').length === 0)
    await f.waitForReads()
    const before = await callsOf()
    const pages = before.filter(call => call.action === 'local.page').length
    const targets = before.filter(call => call.action === 'local.apply-targets').length
    const details = before.filter(call => call.action === 'local.detail').length

    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await f.waitForReads()
    const after = await callsOf()
    assert.equal(after.filter(call => call.action === 'local.page').length, pages, 'closing after completed readback adds no local.page')
    assert.equal(after.filter(call => call.action === 'local.apply-targets').length, targets, 'closing after completed readback adds no local.apply-targets')
    assert.equal(after.filter(call => call.action === 'local.detail').length, details, 'no fallback detail read is needed')
    const applyEntry = f.card.getByRole('button', { name: '应用到 Agent', exact: true })
    assert.equal(await applyEntry.isEnabled(), true)
    assert.notEqual(await applyEntry.getAttribute('aria-busy'), 'true')
    assert.equal(await f.card.locator('table').getByText('iCode · Code', { exact: true }).isVisible(), true)
    await captureResourceUi(f.page, 'dialog-close-applied')
  } finally { await f.close() }
})

caseTest('closing while the shared post-write page read is in flight keeps page actions usable with row-level gating', {
  category: 'unit', reason: 'R3: after the write is saved but the shared local.page read is still pending, closing must not inert the list or lock the card entry/remove actions; only stale row-level actions are gated until the page arrives.',
}, async () => {
  const f = await statefulDialog('current')
  try {
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 QA', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.holdRefresh = true })
    await dialog.getByRole('button', { name: '应用 QA', exact: true }).click()
    await dialog.getByText('iCode · QA：已保存 · 生效未确认', { exact: true }).waitFor()
    await f.page.waitForFunction(() => typeof (window as any).releaseRefresh === 'function')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await f.card.getByText('正在更新状态…', { exact: true }).waitFor()
    await dialog.waitFor({ state: 'detached' })

    assert.equal(await f.page.locator('[inert]').count(), 0, 'closing during the shared read must not leave any inert container')
    const applyEntry = f.card.getByRole('button', { name: '应用到 Agent', exact: true })
    assert.equal(await applyEntry.isEnabled(), true, 'the card apply entry is not locked by the in-flight shared read')
    assert.notEqual(await applyEntry.getAttribute('aria-busy'), 'true')
    assert.equal(await f.card.getByRole('button', { name: '移除资源', exact: true }).isEnabled(), true, 'remove stays available while the shared read is pending')
    assert.equal(await f.card.getByText('正在更新状态…', { exact: true }).isVisible(), true)
    const rowUnapply = f.card.locator('table').getByRole('button', { name: '取消应用', exact: true })
    assert.equal(await rowUnapply.count(), 1)
    assert.equal(await rowUnapply.isDisabled(), true, 'stale row unapply is gated by the in-flight read')
    await captureResourceUi(f.page, 'dialog-close-reading')

    await f.page.evaluate(() => { const w = window as any; w.audit.holdRefresh = false; w.releaseRefresh() })
    await f.page.waitForFunction(() => !document.body.textContent?.includes('正在更新状态…'))
    await f.card.locator('table').getByText('iCode · QA', { exact: true }).waitFor()
    await f.page.waitForFunction(() => {
      const card = [...document.querySelectorAll('article.ui-section')].find(node => node.querySelector('h3')?.textContent === 'test-mcp')
      if (!card) return false
      const buttons = [...card.querySelectorAll<HTMLButtonElement>('table button')].filter(button => button.textContent === '取消应用')
      return buttons.length === 2 && buttons.every(button => !button.disabled)
    })
    assert.equal(await f.card.getByText('正在更新状态…', { exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('R2 cancelling unapply before execution skips readback', {
  category: 'unit', reason: 'Declining the first unapply confirmation produces no backend write, so no local.page verification may be issued.',
}, async () => {
  const f = await statefulDialog('current')
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).click()
    const confirm = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '取消应用', exact: true }) })
    await confirm.waitFor()
    await confirm.getByRole('button', { name: '取消', exact: true }).click()
    await confirm.waitFor({ state: 'detached' })
    await f.waitForReads()
    const calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.unapply').length, 0)
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage, 'cancelling before execute must not trigger local.page')
    assert.equal(await dialog.isVisible(), true)
  } finally { await f.close() }
})

caseTest('R2 declining a single overwrite preflight skips readback', {
  category: 'unit', reason: 'An overwrite preflight cancellation occurs before any side effect and must leave the local page unread and the result line explicit.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.mode = 'overwrite' })
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    const confirm = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '覆盖已有的 MCP？', exact: true }) })
    await confirm.waitFor()
    await confirm.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.getByText('iCode · Code：已取消本次应用', { exact: true }).waitFor()
    await confirm.waitFor({ state: 'detached' })
    await f.waitForReads()
    const calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.apply').length, 1)
    assert.equal(calls.some(call => call.action === 'local.apply' && call.body.confirmedOverwrite === true), false)
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage, 'declining an overwrite preflight must not trigger local.page')
  } finally { await f.close() }
})

for (const extra of [false, true]) caseTest('关闭批量进度后继续已授权项，跳过需额外确认的覆盖：' + extra, {
  category: 'unit', reason: '第一项发出后关闭进度，第二项按是否需要额外确认决定实际写入。关闭后不得新弹覆盖对话框。'
}, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行' }).check()
    const baseline = await f.page.evaluate(() => {
      const w = window as any
      w.audit.pause = true
      return w.calls.filter((row: any) => row.action === 'local.page').length
    })
    await dialog.getByRole('button', { name: '应用所选（2）', exact: true }).click()
    await f.page.waitForFunction(() => typeof (window as any).releaseApply === 'function')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await f.page.evaluate(extra => {
      const w = window as any
      w.audit.pause = false
      w.audit.mode = extra ? 'overwriteQA' : 'normal'
      w.releaseApply()
    }, extra)
    await f.page.waitForFunction(count => (window as any).calls.filter((row: any) => row.action === 'local.page').length > count, baseline)
    const calls = await f.page.evaluate(() => (window as any).calls.filter((row: any) => row.action === 'local.apply'))
    assert.deepEqual(calls.map((row: any) => row.body.applicationTarget), ['Code', 'QA'])
    assert.equal(calls.some((row: any) => row.body.confirmedOverwrite), false)
    assert.equal(await f.page.getByRole('heading', { name: '覆盖已有的 MCP？' }).count(), 0)
    assert.deepEqual(await f.page.evaluate(() => (window as any).audit.written), extra ? ['Code'] : ['Code', 'QA'])
  } finally { await f.close() }
})

caseTest('MCP 只处理匹配的物理绑定或 OpenCode 目标文件', {
  category: 'unit', reason: '同名连接换根后不允许结束旧绑定，首次应用尚无绑定时按文件键区分。'
}, () => {
  const item = { target: 'opencode', nativeId: 'config-a/mcp/example', previousBindingId: 'old', bindingId: 'next' }
  for (const id of ['old', 'next', 'other']) {
    assert.equal(matchesPendingMcp(item, { ...item, mcpBinding: { id } }), id !== 'other')
  }
  assert.equal(matchesPendingMcp(item, { target: item.target, applicationTarget: 'config-a' }), true)
  assert.equal(matchesPendingMcp(item, { target: item.target, applicationTarget: 'config-b' }), false)
})

caseTest('MCP 同卡 Code 有未决操作仍能独立应用 QA', {
  category: 'unit', reason: '打开应用入口和操作其他角色都不应要求用户先结束 Code 的未决操作。'
}, async () => {
  const f = await statefulDialog('empty', false, true)
  try {
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 QA', exact: true }).click()
    await dialog.getByRole('button', { name: '取消 iCode · QA', exact: true }).waitFor()
    const calls = await f.page.evaluate(() => (window as any).calls)
    assert.deepEqual(calls.filter((item: any) => item.action === 'local.apply').map((item: any) => item.body.applicationTarget), ['QA'])
    assert.equal(calls.some((item: any) => item.action.startsWith('local.mcp.')), false)
  } finally { await f.close() }
})

caseTest('MCP 替换确认区分其他资源与跨环境接管', {
  category: 'unit', reason: '同一实例分别显示要解除的旧资源、跨环境的接管范围，取消时不发起写入。',
}, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    for (const takeover of [{ name: '旧资源' }, { foreign: true }]) {
      await f.page.evaluate(takeover => Object.assign((window as any).audit, { mode: 'overwrite', takeover }), takeover)
      await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
      const prompt = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '替换已应用的 MCP？' }) })
      await prompt.waitFor({ timeout: 5000 })
      await assertLocatorInnerText(prompt.getByRole('note'), takeover.name ? /解除原资源「旧资源」.*保留原资源和程序文件/ : /当前 Teams 接管/)
      assert.doesNotMatch(await prompt.innerText(), /取消应用|Code\/mcp/)
      await prompt.getByRole('button', { name: '取消', exact: true }).click()
    }
    assert.equal(await f.page.evaluate(() => (window as any).calls.some((c: any) => c.body.confirmedOverwrite)), false)
  } finally { await f.close() }
})

caseTest('MCP 连续覆盖确认区分同一实例的角色与连接', {
  category: 'unit', reason: '用户拒绝前一项后，下一项必须展示实际要覆盖的角色和连接。'
}, async () => {
  const f = await statefulDialog()
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.mode = 'overwrite' })
    await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行', exact: true }).check()
    await dialog.getByRole('button', { name: '应用所选（2）', exact: true }).click()
    const confirm = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '覆盖已有的 MCP？', exact: true }) })
    for (const role of ['Code', 'QA']) {
      await confirm.waitFor()
      await assertLocatorInnerTextContains(confirm, 'iCode · ' + role + ' 中已存在同名连接「test-mcp」')
      await confirm.getByRole('button', { name: '取消', exact: true }).click()
    }
    assert.equal(await f.page.evaluate(() => (window as any).calls.some((c: any) => c.body.confirmedOverwrite)), false)
  } finally { await f.close() }
})

caseTest('拒绝覆盖只跳过当前行，同一实例的独立角色继续执行', {
  category: 'unit', reason: '用户拒绝第一项覆盖后，第二项仍应执行且只读回一次。',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const dialog = await f.open()
    await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.mode = 'overwriteCode' })
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length
    await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行', exact: true }).check()
    await dialog.getByRole('button', { name: '应用所选（2）', exact: true }).click()
    const confirm = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '覆盖已有的 MCP？', exact: true }) })
    await confirm.waitFor()
    await confirm.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.getByText('iCode · Code：已取消本次应用', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '取消 iCode · QA', exact: true }).waitFor()
    await confirm.waitFor({ state: 'detached' })
    await f.waitForReads()
    const calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage + 1)
    assert.deepEqual(calls.filter(call => call.action === 'local.apply').map(call => call.body.applicationTarget), ['Code','QA'])
    assert.equal(calls.some(call => call.action === 'local.apply' && call.body.confirmedOverwrite === true), false)
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 Code', exact: true }).isChecked(), true)
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 QA', exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('R2 failed apply still verifies once and keeps the result and selection', {
  category: 'unit', reason: 'Once local.apply was attempted, a normal failure requires exactly one read-only local.page verification while the dialog retains the failure line and the selected row.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const dialog = await f.open()
    await dialog.getByRole('checkbox', { name: '选择 QA', exact: true }).waitFor()
    await dialog.getByRole('checkbox', { name: '选择 QA', exact: true }).check()
    await f.page.evaluate(() => { (window as any).audit.mode = 'failed' })
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length
    const baselineApply = (await callsOf()).filter(call => call.action === 'local.apply').length
    await dialog.getByRole('button', { name: '应用 QA', exact: true }).click()
    await dialog.getByText('iCode · QA：目标拒绝写入', { exact: true }).waitFor()
    await f.page.waitForFunction(expected => (window as any).calls.filter((call: any) => call.action === 'local.page').length === expected, baselinePage + 1)
    await f.page.waitForFunction(() => { const button = document.querySelector<HTMLButtonElement>('.resource-dialog [aria-label="应用 QA"]'); return button !== null && !button.disabled })
    await f.waitForReads()
    const calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage + 1)
    assert.equal(calls.filter(call => call.action === 'local.apply').length, baselineApply + 1)
    assert.equal(await dialog.getByText('iCode · QA：目标拒绝写入', { exact: true }).isVisible(), true)
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 QA', exact: true }).isChecked(), true)
  } finally { await f.close() }
})

caseTest('已修改的受管 MCP 在同一弹窗提示，退出零写入，确认只取消一次', {
  category: 'unit', reason: '验证单独取消时无需勾选连接，Esc 和取消均保留原应用，确认才发送带修改提示确认的请求。'
}, async () => {
  const f = await statefulDialog('current')
  try {
    const dialog = await f.open()
    await f.page.evaluate(() => { (window as any).audit.unapplyMode = 'modified' })
    const cancel = dialog.getByRole('button', { name: '取消 iCode · Code', exact: true })
    const prompt = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '取消应用', exact: true }) })
    const executions = () => f.page.evaluate(() => (window as any).calls.filter((row: any) => row.action === 'local.unapply'))
    for (const action of ['Escape', '返回', '取消应用']) {
      await cancel.click()
      await prompt.getByRole('note').filter({ hasText: /与上次应用时不同.*删除当前连接及其修改/ }).waitFor()
      assert.doesNotMatch(await prompt.innerText(), /stdio|工具策略|Code\/mcp\//)
      assert.equal(await prompt.getByRole('checkbox').count(), 0)
      if (action === 'Escape') await f.page.keyboard.press('Escape')
      else await prompt.getByRole('button', { name: action, exact: true }).click()
      await prompt.waitFor({ state: 'hidden' })
      if (action !== '取消应用') assert.deepEqual(await executions(), [])
    }
    await cancel.waitFor({ state: 'hidden' })
    const calls = await executions()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.confirmModified, true)
    assert.equal(calls[0].body.expectedPlanKey, 'plan-1')
  } finally { await f.close() }
})

caseTest('R2 cancelling confirmation after unapply execution still verifies once and keeps the result', {
  category: 'unit', reason: 'A confirmation-required reply arrives after local.unapply executed, so declining the second confirmation must still issue one local.page verification and keep the cancellation line.',
}, async () => {
  const f = await statefulDialog('current')
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.unapplyMode = 'confirmation-required' })
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length
    const baselineUnapply = (await callsOf()).filter(call => call.action === 'local.unapply').length
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).click()
    const firstConfirm = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '取消应用', exact: true }) })
    await firstConfirm.waitFor()
    await firstConfirm.getByRole('button', { name: '确认', exact: true }).click()
    const secondConfirm = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: '当前内容与安装时不一致。', exact: true }) })
    await secondConfirm.waitFor()
    await secondConfirm.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.getByText('iCode · Code：已取消本次操作', { exact: true }).waitFor()
    await f.page.waitForFunction(expected => (window as any).calls.filter((call: any) => call.action === 'local.page').length === expected, baselinePage + 1)
    await f.page.waitForFunction(() => { const button = document.querySelector<HTMLButtonElement>('.resource-dialog [aria-label="取消 iCode · Code"]'); return button !== null && !button.disabled })
    await f.waitForReads()
    const calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.unapply').length, baselineUnapply + 1)
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage + 1)
    assert.equal(calls.filter(call => call.action === 'local.apply').length, 0)
    assert.equal(await dialog.getByText('iCode · Code：已取消本次操作', { exact: true }).isVisible(), true)
  } finally { await f.close() }
})

caseTest('R1 unconfirmed bulk keeps the dialog locked until close and then verifies once without replaying writes', {
  category: 'unit', reason: 'When a bulk run succeeds on the first row and ends unconfirmed on the second, the open dialog must not auto-read or re-enable stale rows; closing triggers one read-only local.page reconcile and reflects the first row without replaying local.apply.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const dialog = await f.open()
    await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.mode = 'partial-unknown' })
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length
    const baselineApply = (await callsOf()).filter(call => call.action === 'local.apply').length
    await dialog.getByRole('checkbox', { name: '全选 iCode 的可应用行', exact: true }).check()
    await dialog.getByRole('button', { name: '应用所选（2）', exact: true }).click()
    await dialog.getByText('iCode · Code：已保存 · 生效未确认', { exact: true }).waitFor()
    await dialog.getByText(/iCode · QA：请求未取得有效回复，结果尚未确认：连接中断/).waitFor()
    await dialog.getByText('iCode · QA：结果未确认，已跳过该实例剩余 0 行', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '重新读取', exact: true }).waitFor()
    await f.waitForReads()
    let calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage, 'open unconfirmed batch must not auto issue local.page')
    assert.equal(calls.filter(call => call.action === 'local.apply').length, baselineApply + 2)
    assert.equal(await dialog.getByRole('button', { name: '重新读取', exact: true }).isVisible(), true)
    const rowButtons = dialog.locator('button[data-apply]')
    const rowCount = await rowButtons.count()
    assert.ok(rowCount > 0)
    for (let index = 0; index < rowCount; index++) assert.equal(await rowButtons.nth(index).isDisabled(), true, 'stale row buttons stay disabled while result is unconfirmed')

    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await f.card.locator('table').getByText('iCode · Code', { exact: true }).waitFor()
    await f.waitForReads()
    calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage + 1, 'closing an unconfirmed batch triggers exactly one background local.page reconcile')
    assert.equal(calls.filter(call => call.action === 'local.apply').length, baselineApply + 2, 'background reconcile never replays local.apply')
    assert.equal(await f.page.locator('.resource-dialog').count(), 0)
  } finally { await f.close() }
})

for (const mode of ['failed', 'unknown'] as const) caseTest(`closing during a pending apply shows a page-level ${mode === 'failed' ? 'failure' : 'unconfirmed'} dialog and releases the write lock`, {
  category: 'unit', reason: 'A submitted write continues after close; its failure or unconfirmed outcome must surface as an explicit page-level dialog, and closing that dialog leaves the card controls usable after reconciliation.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    const baselinePage = (await callsOf()).filter(call => call.action === 'local.page').length
    await f.page.evaluate(value => { const w = window as any; w.audit.pause = true; w.audit.mode = value }, mode)
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    await f.page.waitForFunction(() => typeof (window as any).releaseApply === 'function')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    assert.equal(await f.page.locator('.resource-dialog').count(), 0)
    await f.page.evaluate(() => { (window as any).releaseApply() })

    const title = mode === 'failed' ? '应用失败' : '结果尚未确认'
    const prompt = f.page.getByRole('dialog').filter({ has: f.page.getByRole('heading', { name: title, exact: true }) })
    await prompt.waitFor()
    await assertLocatorInnerText(prompt, mode === 'failed' ? /iCode · Code：目标拒绝写入/ : /iCode · Code：请求未取得有效回复，结果尚未确认：连接中断/)
    await prompt.getByRole('button', { name: '知道了', exact: true }).click()
    await prompt.waitFor({ state: 'detached' })
    await f.page.waitForFunction(expected => (window as any).calls.filter((call: any) => call.action === 'local.page').length === expected, baselinePage + 1)
    await f.waitForReads()
    const applyEntry = f.card.getByRole('button', { name: '应用到 Agent', exact: true })
    await assertLocatorEnabled(applyEntry, 'the card apply entry is usable after dismissing the page-level prompt')
    assert.notEqual(await applyEntry.getAttribute('aria-busy'), 'true')
    await assertLocatorEnabled(f.card.getByRole('button', { name: '移除资源', exact: true }))
    const calls = await callsOf()
    assert.equal(calls.filter(call => call.action === 'local.page').length, baselinePage + 1)
    assert.equal(calls.filter(call => call.action === 'local.apply').length, 1)
  } finally { await f.close() }
})

caseTest('R4 post-write reconcile refreshes targets only for affected cards', {
  category: 'unit', reason: 'A write to one card must refresh local.apply-targets for that affected card while leaving an unchanged sibling card unrefreshed.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    await f.page.waitForFunction(() => (window as any).calls.filter((call: any) => call.action === 'local.apply-targets').length >= 2)
    await f.waitForReads()
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    await f.page.waitForFunction(() => document.querySelectorAll('.resource-dialog .arc-warmup-note:not([hidden])').length === 0)
    await f.waitForReads()
    const calls = await callsOf()
    const applyIndex = calls.findIndex(call => call.action === 'local.apply')
    assert.ok(applyIndex >= 0)
    const postWriteTargets = calls.slice(applyIndex + 1).filter(call => call.action === 'local.apply-targets')
    assert.ok(postWriteTargets.length >= 1, 'the affected card refreshes its targets after the write')
    assert.equal(postWriteTargets.every(call => call.body.localId === 'res-1'), true, 'only test-mcp may refresh its targets')
    assert.equal(postWriteTargets.some(call => call.body.localId === 'res-other'), false)
    assert.equal(calls.filter(call => call.action === 'local.apply-targets' && call.body.localId === 'res-other').length, 1, 'the unaffected card keeps only its initial warmup call')
  } finally { await f.close() }
})

caseTest('R4 cross-card application changes refresh both affected cards targets', {
  category: 'unit', reason: 'When the post-write local.page changes another card applications set, both the written card and that changed sibling must refresh local.apply-targets.',
}, async () => {
  const f = await statefulDialog()
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    await f.page.waitForFunction(() => (window as any).calls.filter((call: any) => call.action === 'local.apply-targets').length >= 2)
    await f.waitForReads()
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.crossChange = true })
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    await f.page.waitForFunction(() => {
      const calls = (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>
      const applyIndex = calls.findIndex(call => call.action === 'local.apply')
      return applyIndex >= 0 && calls.slice(applyIndex + 1).some(call => call.action === 'local.apply-targets' && call.body.localId === 'res-other')
    })
    await f.waitForReads()
    const calls = await callsOf()
    const applyIndex = calls.findIndex(call => call.action === 'local.apply')
    const postWriteTargets = calls.slice(applyIndex + 1).filter(call => call.action === 'local.apply-targets')
    assert.ok(postWriteTargets.some(call => call.body.localId === 'res-1'))
    assert.ok(postWriteTargets.some(call => call.body.localId === 'res-other'), 'the cross-card application change refreshes the sibling targets')
  } finally { await f.close() }
})

caseTest('R4 open dialog rereads local.detail when the write page omits its resource', {
  category: 'unit', reason: 'When the shared local.page after a write no longer contains the open dialog resource, the dialog must explicitly read local.detail once for that resource and keep refreshing without crashing.',
}, async () => {
  const f = await statefulDialog()
  const errors: string[] = []
  f.page.on('pageerror', error => errors.push(error.message))
  try {
    const callsOf = () => f.page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    await f.page.waitForFunction(() => (window as any).calls.filter((call: any) => call.action === 'local.apply-targets').length >= 2)
    await f.waitForReads()
    const dialog = await f.open()
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).audit.hideWritten = true })
    await dialog.getByRole('button', { name: '应用 Code', exact: true }).click()
    await dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }).waitFor()
    await f.page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.detail'))
    await f.page.waitForFunction(() => document.querySelectorAll('.resource-dialog .arc-warmup-note:not([hidden])').length === 0)
    await f.waitForReads()
    const calls = await callsOf()
    const details = calls.filter(call => call.action === 'local.detail')
    assert.equal(details.length, 1, 'the open dialog rereads local.detail exactly once when local.page omits its resource')
    assert.equal(details[0]!.body.localId, 'res-1')
    await assertLocatorVisible(dialog.getByRole('heading', { name: '应用到 Agent：test-mcp', exact: true }))
    await assertLocatorVisible(dialog.getByRole('button', { name: '取消 iCode · Code', exact: true }))
    assert.deepEqual(errors, [])
  } finally { await f.close() }
})
