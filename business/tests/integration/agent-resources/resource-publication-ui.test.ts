// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launchResourceUiBrowser as launchTestBrowser, applicationFixtureHandler } from './application-ui-fixtures.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { assertLocatorInnerText } from '../../../../engineering/testing/browser.js'

const release = (version: string, extra: Record<string, unknown> = {}) => ({ version, sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: `2026-01-0${version.length}`, note: `发布 ${version}`, ...extra })

async function compilePublishedUi(handleSource: string, prelude = '') {
  const { build } = await import('esbuild')
  return build({ stdin: { contents: `
import { mount } from './business/domain/agent-resources/src/client/ui/index.ts';
window.calls=[];
const fixtureRoster=()=>typeof publicationFixtureGroups==='undefined'?[]:publicationFixtureGroups;
${prelude}
const handle=(body)=>{
${handleSource}
};
${applicationFixtureHandler}
const originalFixtureHandle=fixtureHandle;
const publishedFixtureHandle=async body=>{
 const subject=resourceIdentitySnapshot.value?.identity.subject;
 const groups=['publication.list','publication.page','publication.detail'].includes(body.action) ? fixtureRoster() : [];
 return window.__resourcePublicationFixture(body,await originalFixtureHandle(body),{subject,groups});
};
const observation={observeBrowserOperation:(n,a,run)=>run({event(){},result(){}}),tracedJson:async(name,url,init)=>{const body=JSON.parse(init.body);const call={action:body.action,body};window.calls.push(call);try{return {response:{ok:true,status:200},value:{result:await publishedFixtureHandle(body)}}}catch(error){if(error instanceof TypeError||error instanceof SyntaxError)throw error;return {response:{ok:false,status:500},value:{error:error.message}}}finally{call.settled=true}}};
mount(document.getElementById('root'),{device:'local',preview:false,state:resourceState,contributionId:'agent-resource-published',signal:new AbortController().signal,setDirty(){},reportError(e){throw e},observation});
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' } })
}
const publicationPrelude = `
const publicationFixtureGroups=[{id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',name:'一组',myRole:'owner'}];
const base={id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',owner:{kind:'personal',subject:'user-a'},visibility:{kind:'public'},name:'pub-skill',category:'skill',toolType:null,createdAt:'2026-01-01T00:00:00.000Z'};
const mk=(v,e)=>({version:v,sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-05',note:'发布 '+v,...e});
const versions=[mk('1.0.0'),mk('1.1.0',{withdrawn:true,withdrawnAt:'2026-01-02T00:00:00.000Z'}),mk('1.2.0')];
if(window.__initial==='implicit')versions.forEach(v=>{v.withdrawn=true;v.withdrawnAt=v.version==='1.1.0'?'2026-01-04T00:00:00.000Z':'2026-01-03T00:00:00.000Z'});
window.state={status:(window.__initial==='implicit'||window.__initial==='manual')?'withdrawn':'published',implicit:window.__initial==='implicit',versions};
const item=()=>({...base,status:window.state.status,withdrawnImplicitly:window.state.implicit||undefined,versions:window.state.versions.map(v=>({...v}))});`
const publicationHandle = `if(body.action==='publication.list')return [item()];
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:0},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='version.withdraw'){const v=window.state.versions.find(x=>x.version===body.version);v.withdrawn=true;v.withdrawnAt='2026-01-03T00:00:00.000Z';if(window.state.versions.every(x=>x.withdrawn)){window.state.status='withdrawn';window.state.implicit=true}return item();}
if(body.action==='version.relist'){const v=window.state.versions.find(x=>x.version===body.version);delete v.withdrawn;delete v.withdrawnAt;return item();}
if(body.action==='resource.withdraw'){window.state.status='withdrawn';window.state.implicit=false;return item();}
if(body.action==='resource.relist'){if(window.state.implicit){const last=[...window.state.versions].filter(v=>v.withdrawn).sort((a,b)=>b.withdrawnAt.localeCompare(a.withdrawnAt))[0];if(last){delete last.withdrawn;delete last.withdrawnAt}window.state.implicit=false}window.state.status='published';return item();}
throw new Error('unexpected '+body.action);`

function compileRetryUi() {
  return compilePublishedUi(`
if(body.action==='publication.list' && window.failRefresh)throw new Error('list unavailable');
if(body.action==='publication.list')return [draft];
if(body.action==='local.list')return {catalog:{resources:[source],applications:[],revision:source.revision},acquired:[],published:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='version.publish'){
 if(window.confirmed){
   window.failRefresh=true;
   draft.status='published';
   draft.versions=[{version:body.version,sha256:body.reviewedPackageSha256,bytes:1,credentialRefs:[],createdAt:'2026-01-02T00:00:00.000Z'}];
   return {state:'published',publication:draft,version:body.version,localId:source.id,localLink:'recorded',accountHistory:'recorded',warnings:[]};
 }
 if(window.lostReply)throw new TypeError('reply lost after submit');
 throw new Error('发布包直传对象存储失败（网络错误）；发布异常后撤销上传令牌未完成：detail');
}
if(body.action==='publish.prepare'){
 if(body.stage==='content')return window.blocked?{guard:'resource-library-status-v1',state:'legacy',paths:['C:/fixture/resources.json']}:{state:'content',target:body.target,source,identity,review:{definition:{category:'model',name:source.name,toolType:'icode',payload:source.payload},files:[],dependencies:[]},packageSha256:'b'.repeat(64),sourceFingerprint:'c'.repeat(64),needsCopy:false,comparison:{state:'no-version'}};
 if(!body.localId)return {state:'choose-source',identity,publicationId:draft.id,sources:[source,{...source,id:'source-b'}]};
 return {state:'options',identity,source:{...source,id:body.localId},targets:[{publication:draft,allowed:true,needsCopy:false}],owners:[],groups:[],sourceNote:'',newNeedsCopy:false};
}
throw new Error('unexpected '+body.action);`, `
const identity={contractVersion:1,subject:'user-a',serviceBindingId:'sha256:'+'a'.repeat(64)};
const source={id:'source-a',revision:'a'.repeat(64),category:'model',name:'retry-model',toolType:'icode',payload:{kind:'native',format:'yaml',content:'id: retry-model\\nname: retry-model\\nprovider: openai\\nmodel_id: gpt-test\\n'}};
const draft={id:'draft-1',owner:{kind:'personal',subject:'user-a'},visibility:{kind:'private'},name:source.name,category:'model',toolType:'icode',status:'draft',versions:[],createdAt:'2026-01-01T00:00:00.000Z'};`)
}

caseTest('retry publishing selects a source, keeps the fixed target and cancels the shared wizard without writing', {
  category:'unit',reason:'真实我的发布入口验证 choose-source 与固定发布目标接入同一向导，返回修改保留输入，Esc 和旧库阻断关闭弹窗且不发布。',
}, async () => {
  const built = await compileRetryUi()
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({content:built.outputFiles![0].text})
    const open = async () => {
      await page.getByRole('button',{name:'重试发布',exact:true}).click()
      await page.getByRole('heading',{name:'选择本机发布来源'}).waitFor()
      await page.getByRole('dialog').getByRole('button',{name:'继续',exact:true}).click()
      await page.getByRole('heading',{name:'发布资源：retry-model'}).waitFor()
    }
    await open()
    const wizard = page.getByRole('dialog')
    assert.equal(await wizard.getByRole('tab',{name:'＋ 新发布'}).count(),0)
    await wizard.getByLabel('版本号').fill('4.0.0')
    await wizard.getByLabel('版本说明').fill('恢复草稿发布')
    await wizard.getByRole('button',{name:'下一步',exact:true}).click()
    await page.getByRole('heading',{name:'核对共享内容与差异'}).waitFor()
    await wizard.getByRole('button',{name:'返回修改'}).click()
    assert.equal(await wizard.getByLabel('版本号').inputValue(),'4.0.0')
    assert.equal(await wizard.getByLabel('版本说明').inputValue(),'恢复草稿发布')
    await wizard.press('Escape')
    await page.getByRole('heading',{name:'发布资源：retry-model'}).waitFor({state:'detached'})
    await open()
    await page.evaluate(()=>{(window as any).blocked=true})
    await wizard.getByRole('button',{name:'下一步',exact:true}).click()
    await page.getByText(/本机资源库需要升级/).first().waitFor()
    assert.equal(await page.getByRole('heading',{name:'发布资源：retry-model'}).count(),0)
    const calls = await page.evaluate(()=>(window as any).calls as Array<{action:string}>)
    assert.equal(calls.some(call=>call.action==='version.publish'||call.action==='local.copy'),false)
  } finally {await browser.close()}
})

caseTest('retrying a draft rechecks its content and viewing an unknown result only refreshes my publications', {
  category: 'unit', reason: '我的发布中无版本记录上传失败不声称有旧版本，重试后需重新确认。提交回复丢失时查看结果只刷新本页。',
}, async () => {
  const built = await compileRetryUi()
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({content: built.outputFiles[0]!.text})
    const dialog = page.getByRole('dialog')
    const count = (action: string) => page.evaluate(name => (window as any).calls.filter((call: {action: string}) => call.action === name).length, action)
    await page.getByRole('button', {name: '重试发布'}).click()
    await dialog.getByRole('button', {name: '继续', exact: true}).click()
    await dialog.getByRole('button', {name: '下一步'}).click()
    await dialog.getByRole('button', {name: '发布', exact: true}).click()
    await dialog.getByRole('heading', {name: '发布失败'}).waitFor()
    await assertLocatorInnerText(dialog, /发布记录已保留/)
    await assertLocatorInnerText(dialog, /本次上传凭证未能撤销/)
    assert.doesNotMatch(await dialog.innerText(), /已发布的版本|detail/)
    await dialog.getByRole('button', {name: '重试发布'}).click()
    await dialog.getByRole('heading', {name: '核对共享内容与差异'}).waitFor()
    assert.equal(await count('version.publish'), 1)
    await page.evaluate(() => { (window as any).lostReply = true })
    await dialog.getByRole('button', {name: '发布', exact: true}).click()
    await dialog.getByRole('heading', {name: '发布结果待确认'}).waitFor()
    assert.equal(await dialog.getByRole('button', {name: '重试发布'}).count(), 0)
    const before = await count('publication.page')
    await dialog.getByRole('button', {name: '查看发布结果'}).click()
    await page.waitForFunction(previous => (window as any).calls.filter((call: {action: string}) => call.action === 'publication.page').length > previous, before)
    assert.equal(await count('version.publish'), 2)
  } finally { await browser.close() }
})

caseTest('publication refresh can be deferred or retried on the current page without replay after success', {
  category:'unit', reason:'从我的发布进入，确认发布成功后的刷新仅重读当前发布列表，稍后再说与切换账号均关闭提示且不重发。',
}, async () => {
  const built = await compileRetryUi()
  const browser = await launchTestBrowser()
  try {
    for (const decision of ['refresh','defer','signout']) {
      const page = await browser.newPage()
      await page.setContent('<main id="root"></main>')
      await page.evaluate(() => { (window as any).confirmed = true })
      await page.addScriptTag({content: built.outputFiles[0]!.text})
      const dialog = page.getByRole('dialog')
      const count = (action: string) => page.evaluate(name => (window as any).calls.filter((call: {action:string}) => call.action === name).length, action)
      await page.getByRole('button',{name:'重试发布'}).click()
      await dialog.getByRole('button',{name:'继续', exact:true}).click()
      await dialog.getByRole('button',{name:'下一步'}).click()
      await dialog.getByRole('button',{name:'发布', exact:true}).click()
      await dialog.getByRole('heading',{name:'发布成功，页面刷新失败'}).waitFor()
      const reads = await count('publication.page'), localReads = await count('local.page')
      if (decision === 'refresh') {
        await page.evaluate(() => { (window as any).failRefresh = false })
        await dialog.getByRole('button',{name:'重新刷新'}).click()
      } else if (decision === 'defer') {
        await dialog.getByRole('button',{name:'稍后再说'}).click()
      } else {
        await page.evaluate(() => (window as any).setResourceIdentity({revision:2,status:'ready',value:{identity:null,identityRevision:'signed-out'}}))
      }
      await dialog.waitFor({state:'detached'})
      if (decision === 'refresh') await page.getByText('已发布', {exact:true}).waitFor()
      assert.equal(await count('publication.page'), reads + (decision === 'refresh' ? 1 : 0))
      assert.equal(await count('local.page'), localReads)
      assert.equal(await count('version.publish'), 1)
      await page.close()
    }
  } finally { await browser.close() }
})

caseTest('legacy refusal closes existing history overlays without blank errors and reloads after upgrade', {
  category: 'unit', reason: 'A real history action receives a legacy response while its overlay is mounted outside the page; it must close all dialogs, suppress stale refreshes and rebuild the list on recheck.', timeout: 30_000,
}, async () => {
  const legacy = { guard: 'resource-library-status-v1', state: 'legacy', paths: ['C:/fixture/Teams/configuration-resources.json'] }
  const built = await compilePublishedUi(`
    if(body.action==='version.withdraw')return ${JSON.stringify(legacy)};
    if(body.action==='local.legacy-status')return {guard:'resource-library-status-v1',state:'ready'};
    ${publicationHandle}`, publicationPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(5000)
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pub-skill', exact: true }).waitFor()
    await page.getByRole('button', { name: '版本历史', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '下架', exact: true }).first().click()
    await dialog.getByRole('button', { name: '确认', exact: true }).click()
    await page.locator('[data-legacy-library]').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.equal(await page.locator('[role=alertdialog]').count(), 0)
    const actions = await page.evaluate(() => (window as any).calls.map((call: any) => call.action))
    assert.equal(actions.filter((action: string) => action === 'version.withdraw').length, 1)
    assert.equal(actions.filter((action: string) => action === 'publication.page').length, 1, 'Blocked action must not refresh the old view')
    await page.locator('[data-legacy-library]').getByRole('button', { name: '重新检查', exact: true }).click()
    await page.locator('[data-legacy-library]').waitFor({ state: 'detached' })
    await page.getByRole('heading', { name: 'pub-skill', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'publication.page').length), 2)
    assert.equal(await page.getByRole('dialog').count(), 0)
  } finally { await browser.close() }
})

caseTest('publication page renders owner names, status badge and update time', { category: 'unit', reason: 'A real browser drives the production published mount: cards resolve the owning scope to names (username via directory, team via roster) instead of raw ids, show the status badge and the update time; per-version on-shelf state lives in the version history dialog.' }, async () => {
  const built = await compilePublishedUi(`
if(body.action==='publication.list')return [
  {...base,owner:{kind:'personal',subject:'user-a'},name:'mine-skill',status:'published',versions:[${JSON.stringify(release('1.0.0'))},${JSON.stringify(release('1.1.0', { withdrawn: true, withdrawnAt: '2026-01-02T00:00:00.000Z' }))},${JSON.stringify(release('1.2.0', { withdrawn: true, withdrawnAt: '2026-01-03T00:00:00.000Z' }))}]},
  {...base,id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',owner:{kind:'group',groupId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'},name:'team-skill',status:'published',versions:[${JSON.stringify(release('2.0.0'))}]},
  {...base,id:'cccccccc-cccc-cccc-cccc-cccccccccccc',owner:{kind:'personal',subject:'user-a'},name:'all-down-skill',status:'withdrawn',withdrawnImplicitly:true,versions:[${JSON.stringify(release('3.0.0', { withdrawn: true, withdrawnAt: '2026-01-04T00:00:00.000Z' }))}]}
];
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[{id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',name:'一组',myRole:'owner'}]}};
if(body.action==='directory.lookup')return body.userIds.map((id: string) => ({ id, username: 'Alice' }));
throw new Error('unexpected '+body.action);`, publicationPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'mine-skill' }).waitFor()
    assert.equal(await page.evaluate(() => (window as unknown as { calls: Array<{action:string}> }).calls.filter(call => call.action === 'publication.page').length), 1, '解析首次身份不应重新读取发布列表')
    const mineCard = page.locator('article', { hasText: 'mine-skill' })
    await assertLocatorInnerText(mineCard.locator('.ui-note'), /归属 Alice/)
    assert.doesNotMatch(await mineCard.locator('.ui-note').innerText(), /在架/, '版本在架状态由版本历史弹窗承担，Meta 不再展示')
    await assertLocatorInnerText(mineCard.locator('.arc-time-cell'), /2026-01-05/)
    await assertLocatorInnerText(mineCard, /已发布/)
    const teamCard = page.locator('article', { hasText: 'team-skill' })
    await assertLocatorInnerText(teamCard.locator('.ui-note'), /归属 一组/)
    const downCard = page.locator('article', { hasText: 'all-down-skill' })
    assert.doesNotMatch(await downCard.locator('.ui-note').innerText(), /全部版本已下架/)
    await assertLocatorInnerText(downCard, /已下架/)
    assert.equal(await downCard.getByRole('button', { name: '版本历史' }).count(), 1, '已下架卡片仍可查看版本历史')
  } finally { await browser.close() }
})

caseTest('version history dialog withdraws releases, warns on the last live release and freezes after the implicit flip', { category: 'unit', reason: 'A real browser drives the production published mount: the history modal lists releases in reverse order with notes and badges, a row withdrawal issues version.withdraw, withdrawing the last live release warns about the implicit flip and afterwards the modal turns read-only while the card shows the withdrawn state.' }, async () => {
  const built = await compilePublishedUi(publicationHandle, publicationPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pub-skill' }).waitFor()
    await page.getByRole('button', { name: '版本历史' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: '版本历史：pub-skill' }).waitFor()
    const text = await dialog.innerText()
    assert.match(text, /1\.2\.0 · 2026-01-05 · 发布 1\.2\.0 · 在架/)
    assert.match(text, /1\.1\.0 · 2026-01-05 · 发布 1\.1\.0 · 版本已下架/)
    assert.match(text, /1\.0\.0 · 2026-01-05 · 发布 1\.0\.0 · 在架/)
    await dialog.getByRole('button', { name: '下架', exact: true }).first().click()
    await dialog.getByRole('button', { name: '确认', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls.some(call => call.action === 'version.withdraw'))
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.find(call => call.action === 'version.withdraw')?.body, { action: 'version.withdraw', id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', version: '1.2.0', expectedManagementRevision: calls.find(call => call.action === 'version.withdraw')?.body.expectedManagementRevision }); assert.match(calls.find(call => call.action === 'version.withdraw')?.body.expectedManagementRevision as string, /^v1:[a-f0-9]{64}$/)
    await dialog.getByText('发布 1.2.0 · 版本已下架').waitFor()
    await dialog.getByRole('button', { name: '下架', exact: true }).last().click()
    await page.getByText('1.0.0 是最后一个在架版本，下架后整个资源将转为下架状态').waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.filter(call => call.action === 'version.withdraw').length === 2)
    await dialog.getByText('资源已整体下架，版本操作已冻结').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '下架' }).count(), 0)
    const card = page.locator('article', { hasText: 'pub-skill' })
    await assertLocatorInnerText(card, /已下架/)
    assert.equal(await card.getByRole('button', { name: '重新上架' }).count(), 1)
  } finally { await browser.close() }
})

caseTest('resource relist confirmation distinguishes implicit and manual withdrawal semantics', { category: 'unit', reason: 'A real browser drives the production published mount: relisting an implicitly withdrawn resource confirms restoring only the last withdrawn release with the remaining count, while a manually withdrawn resource confirms restoring the pre-withdrawal snapshot; both issue resource.relist.' }, async () => {
  const built = await compilePublishedUi(publicationHandle, publicationPrelude)
  const browser = await launchTestBrowser()
  try {
    const implicit = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await implicit.setContent('<html><body><main id="root"></main></body></html>')
    await implicit.evaluate(() => { (window as unknown as { __initial?: string }).__initial = 'implicit' })
    await implicit.addScriptTag({ content: built.outputFiles![0].text })
    await implicit.getByRole('heading', { name: 'pub-skill' }).waitFor()
    await implicit.getByRole('button', { name: '重新上架' }).click()
    await implicit.getByRole('dialog').getByText('重新上架将恢复最后一个下架的版本 1.1.0，其余 2 个版本保持下架').waitFor()
    await implicit.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
    await implicit.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'resource.relist'))

    const manual = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await manual.setContent('<html><body><main id="root"></main></body></html>')
    await manual.evaluate(() => { (window as unknown as { __initial?: string }).__initial = 'manual' })
    await manual.addScriptTag({ content: built.outputFiles![0].text })
    await manual.getByRole('heading', { name: 'pub-skill' }).waitFor()
    await manual.getByRole('button', { name: '版本历史' }).click()
    const history = manual.getByRole('dialog')
    await history.getByRole('heading', { name: '版本历史：pub-skill' }).waitFor()
    assert.equal(await history.getByText('随资源下架', { exact: true }).count(), 2)
    assert.equal(await history.getByText('版本已下架', { exact: true }).count(), 1)
    assert.deepEqual(await history.locator('strong').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).style.color)), Array(3).fill('var(--ui-color-text-secondary)'))
    assert.equal(await history.getByText('资源已整体下架，版本操作已冻结', { exact: false }).evaluate(node => (node as HTMLElement).style.color), 'var(--ui-color-text-secondary)')
    await history.getByRole('button', { name: '关闭', exact: true }).click()
    await manual.getByRole('button', { name: '重新上架' }).click()
    await manual.getByRole('dialog').getByText('重新上架将恢复到整体下架前的版本状态。').waitFor()
    await manual.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
    await manual.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'resource.relist'))
    await manual.locator('article').getByText('已发布', { exact: true }).waitFor()
    await manual.getByRole('button', { name: '版本历史' }).click()
    await history.getByRole('heading', { name: '版本历史：pub-skill' }).waitFor()
    assert.equal(await history.getByText('在架', { exact: true }).count(), 2)
    assert.equal(await history.getByText('版本已下架', { exact: true }).count(), 1)
    assert.equal(await history.getByText('在架', { exact: true }).first().evaluate(node => (node as HTMLElement).style.color), 'var(--ui-color-success)')
    assert.deepEqual(await manual.evaluate(() => (window as any).state.versions.map((version: any) => !!version.withdrawn)), [false, true, false], '展示调整不改写版本自身的下架记录')
  } finally { await browser.close() }
})

caseTest('inconsistent publication states show red diagnostics instead of green availability', { category: 'unit', reason: '生产页面消费服务端状态异常原因，卡片与历史都明确告警，不把有版本的异常草稿涂成在架。' }, async () => {
  const built = await compilePublishedUi(`if(body.action==='publication.list')return [{...item(),status:'draft'}];${publicationHandle}`, publicationPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    const card = page.locator('article').filter({ has: page.getByRole('heading', { name: 'pub-skill', exact: true }) })
    await card.getByText('状态异常', { exact: true }).waitFor()
    assert.equal(await card.getByText('状态异常', { exact: true }).evaluate(node => (node as HTMLElement).style.color), 'var(--ui-color-danger)')
    await card.getByRole('button', { name: '版本历史' }).click()
    const history = page.getByRole('dialog')
    await history.getByRole('heading', { name: '版本历史：pub-skill' }).waitFor()
    assert.equal(await history.getByText('状态异常', { exact: true }).count(), 3)
    assert.equal(await history.getByText('在架', { exact: true }).count(), 0)
    assert.deepEqual(await history.locator('strong').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).style.color)), Array(3).fill('var(--ui-color-danger)'))
  } finally { await browser.close() }
})

caseTest('version history modal sorts by version number regardless of publication order', { category: 'unit', reason: 'A real browser drives the production published mount: the history modal must always list the highest version first even when lower versions were published later (stored order [1.0.1, 1.0.0]), so the order never flips with publication sequence.' }, async () => {
  const prelude = `
const flipped={id:'pub-2',owner:{kind:'personal',subject:'user-a'},visibility:{kind:'public'},name:'flipped-skill',category:'skill',toolType:null,status:'published',createdAt:'2026-01-01T00:00:00.000Z',versions:[
  {version:'1.0.1',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-01',note:'发布 1.0.1'},
  {version:'1.0.0',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-02',note:'发布 1.0.0'}]};`
  const built = await compilePublishedUi(`if(body.action==='publication.list')return [flipped];
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:0},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
throw new Error('unexpected '+body.action);`, prelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'flipped-skill' }).waitFor()
    await page.getByRole('button', { name: '版本历史' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: '版本历史：flipped-skill' }).waitFor()
    const text = await dialog.innerText()
    const newer = text.indexOf('1.0.1 · 2026-01-01 · 发布 1.0.1')
    const older = text.indexOf('1.0.0 · 2026-01-02 · 发布 1.0.0')
    assert.ok(newer >= 0, '1.0.1 行存在')
    assert.ok(older > newer, '1.0.1 固定排在 1.0.0 之上，与发布先后无关')
  } finally { await browser.close() }
})

caseTest('version history annotates the publisher of each release and resolves names through one batched directory lookup', { category: 'unit', reason: 'A real browser drives the production published mount: releases carrying publishedBy show the publisher label, the viewer resolves to their own username without a directory call, other subjects resolve through one batched lookup, and legacy releases without publishedBy show no label.' }, async () => {
  const prelude = `
const item={id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',owner:{kind:'personal',subject:'user-a'},visibility:{kind:'public'},name:'pub-skill',category:'skill',toolType:null,status:'published',createdAt:'2026-01-01T00:00:00.000Z',versions:[
  {version:'1.0.0',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-01',publishedBy:'user-a'},
  {version:'1.1.0',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-02',publishedBy:'user-b'},
  {version:'1.2.0',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-03'}]};`
  const built = await compilePublishedUi(`if(body.action==='publication.list')return [item];
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:0},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='directory.lookup')return body.userIds.map(id=>({id,username:'Bob'}));
throw new Error('unexpected '+body.action);`, prelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '版本历史' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('发布人：Alice').waitFor()
    await dialog.getByText('发布人：Bob').waitFor()
    assert.equal(await dialog.getByText(/发布人：/).count(), 2)
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: { userIds?: string[] } }> }).calls)
    assert.deepEqual(calls.find(call => call.action === 'directory.lookup')?.body.userIds, ['user-b'])
  } finally { await browser.close() }
})

caseTest('ownership dialog merges owner and scope in one modal with duplicate warning and a single confirm', { category: 'unit', reason: 'A real browser drives the production published mount: the 归属与共享范围 dialog edits owner and visibility in one modal (visibility choices follow the chosen owner), blocks submission with a duplicate warning when the target ownership already has a same-name publication, and issues one atomic resource.ownership command carrying both fields.' }, async () => {
  const owned = { id: '99999999-9999-9999-9999-999999999999', owner: { kind: 'group', groupId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' }, visibility: { kind: 'group', groupId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' }, name: 'move-me', category: 'skill', toolType: null, status: 'published', createdAt: '2026-01-01T00:00:00.000Z', versions: [{ version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01' }] }
  const personalClash = { ...owned, id: '10101010-1010-1010-1010-101010101010', owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'private' } }
  const compileWith = async (initial: string) => compilePublishedUi(`
if(body.action==='publication.list')return window.__pubs;
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:0},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[{id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',name:'一组',myRole:'owner'},{id:'cccccccc-cccc-cccc-cccc-cccccccccccc',name:'二组',myRole:'owner'}]}};
if(body.action==='directory.lookup')return body.userIds.map((id: string) => ({ id, username: 'Alice' }));
if(body.action==='resource.ownership'){window.__pubs=window.__pubs.map((item: Record<string, unknown>) => item.id===body.id?{...item,owner:body.owner,visibility:body.visibility}:item);return window.__pubs.find(item=>item.id===body.id);}
throw new Error('unexpected '+body.action);`, `const publicationFixtureGroups=[{id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',name:'一组',myRole:'owner'},{id:'cccccccc-cccc-cccc-cccc-cccccccccccc',name:'二组',myRole:'owner'}];window.__pubs=${initial};`)
  const browser = await launchTestBrowser()
  try {
    const built = await compileWith(JSON.stringify([owned]))
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '归属与共享范围' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: '归属与共享范围：move-me' }).waitFor()
    await dialog.getByRole('combobox', { name: '归属' }).selectOption({label:'个人'})
    await dialog.getByRole('combobox', { name: '共享范围' }).selectOption({label:'仅自己'})
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'resource.ownership'))
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const ownership = calls.find(call => call.action === 'resource.ownership')!
    assert.deepEqual(ownership.body.owner, { kind: 'personal', subject: 'user-a' })
    assert.deepEqual(ownership.body.visibility, { kind: 'private' })
    assert.equal(calls.filter(call => call.action === 'resource.owner' || call.action === 'resource.visibility').length, 0, 'the dialog no longer orchestrates two separate commands')
    await page.waitForFunction(() => {
      const article = [...document.querySelectorAll('article')].find(item => item.textContent?.includes('move-me'))
      return !!article && !article.querySelector('.ui-note')?.textContent?.includes('归属 一组')
    })
    await assertLocatorInnerText(page.locator('article', { hasText: 'move-me' }).locator('.ui-note'), /归属 Alice/)

    const clashBuilt = await compileWith(JSON.stringify([owned, personalClash]))
    const clashPage = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await clashPage.setContent('<html><body><main id="root"></main></body></html>')
    await clashPage.addScriptTag({ content: clashBuilt.outputFiles![0].text })
    await clashPage.locator('article', { hasText: '归属 一组' }).getByRole('button', { name: '归属与共享范围' }).click()
    const clashDialog = clashPage.getByRole('dialog')
    await clashDialog.getByRole('combobox', { name: '归属' }).selectOption({label:'个人'})
    await clashDialog.getByText('个人名下已有同名资源',{exact:true}).waitFor()
    assert.equal(await clashDialog.getByRole('button', { name: '确定', exact: true }).isDisabled(), true)
  } finally { await browser.close() }
})


caseTest('account identity transitions fence late publication replies and stable notifications do not refetch', { category: 'unit', reason: 'Controlled browser promises exercise the production API8 subscription, A/B/service/recovery epochs and request counts; no extra status request or timer is introduced.' }, async () => {
  const built = await compilePublishedUi(`
if(body.action==='publication.list'){
 const subject=window.actor;
 if(window.hold){window.hold=false;return new Promise(resolve=>window.releaseOld=()=>resolve([{...base,owner:{kind:'personal',subject},name:'old-'+subject,status:'draft',versions:[]}]))}
 return [{...base,owner:{kind:'personal',subject},name:'current-'+subject,status:'draft',versions:[]}];
}
if(body.action==='identity')return {account:{userId:window.actor,username:window.actor},roster:{groups:[]}};
throw new Error('unexpected '+body.action);`, publicationPrelude+`window.actor='user-a';window.hold=true;`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.waitForFunction(() => typeof (window as any).releaseOld === 'function')
    const publish = async (subject: string, binding: string, revision: string) => page.evaluate(({subject,binding,revision}) => {
      const w=window as any;w.actor=subject;w.setResourceIdentity({revision:100,status:'ready',value:{identity:{contractVersion:1,subject,serviceBindingId:'sha256:'+binding.repeat(64)},identityRevision:revision}})
    }, {subject,binding,revision})
    await publish('user-b','a','b1')
    await page.getByRole('heading', {name:'current-user-b',exact:true}).waitFor()
    await page.evaluate(() => (window as any).releaseOld())
    await page.waitForFunction(() => (window as any).calls.find((call: any) => call.action === 'publication.page')?.settled)
    assert.equal(await page.getByRole('heading', {name:'old-user-a'}).count(),0)
    const count=async()=>page.evaluate(()=>(window as any).calls.filter((x:any)=>x.action==='publication.page').length)
    const before=await count()
    await publish('user-b','a','b1')
    assert.equal(await count(),before,'same ready identity publishes no new HTTP request')
    await publish('user-b','b','b2')
    await page.waitForFunction(n=>(window as any).calls.filter((x:any)=>x.action==='publication.page').length===n,before+1)
    await page.getByRole('heading', {name:'current-user-b'}).waitFor()
    await page.evaluate(()=>(window as any).setResourceIdentity({revision:101,status:'failed',error:'account temporarily unavailable'}))
    await page.getByText('account temporarily unavailable',{exact:true}).waitFor()
    assert.equal(await page.locator('article').count(),0)
    await publish('user-b','b','b2')
    await page.getByRole('heading', {name:'current-user-b'}).waitFor()
    assert.equal(await count(),before+2,'recovery automatically reads once even with the same identityRevision')
    const actions=await page.evaluate(()=>(window as any).calls.map((x:any)=>x.action))
    assert.equal(actions.includes('local.account'),false,'canonical state replaces per-page account status reads')
  } finally {await browser.close()}
})

caseTest('confirmed withdrawal survives refresh failure and its retry cannot replay the mutation', { category:'unit', reason:'The real mutation receipt precedes an injected list failure; UI must preserve the terminal fact and not classify the refresh error as a failed withdrawal.' }, async()=>{
  const built=await compilePublishedUi(`
if(body.action==='publication.list'){if(window.written)throw new Error('refresh offline');return [item()]}
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='resource.withdraw'){window.written=true;window.state.status='withdrawn';return item()}
throw new Error('unexpected '+body.action);`,publicationPrelude)
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main id="root"></main>');await page.addScriptTag({content:built.outputFiles![0].text})
    await page.getByRole('button',{name:'下架',exact:true}).click()
    await page.getByRole('dialog').getByRole('button',{name:'确认',exact:true}).click()
    const dialog=page.getByRole('dialog');await dialog.getByRole('heading',{name:'操作已完成，刷新失败'}).waitFor()
    await assertLocatorInnerText(dialog, /「pub-skill」已下架/)
    await assertLocatorInnerText(dialog, /refresh offline/)
    await dialog.getByRole('button',{name:'重试刷新',exact:true}).click()
    await page.getByRole('heading',{name:'操作已完成，刷新失败'}).waitFor()
    const writes=await page.evaluate(()=>(window as any).calls.filter((x:any)=>x.action==='resource.withdraw').length)
    assert.equal(writes,1)
    assert.equal(await page.getByRole('heading',{name:'操作失败',exact:true}).count(),0)
  }finally{await browser.close()}
})

caseTest('account change closes an obsolete confirmation without sending the action as the new subject', {category:'unit',reason:'An A confirmation is invalidated by the public identity state before submit; no withdrawal is sent under A or B.'},async()=>{
  const built=await compilePublishedUi(`
if(body.action==='publication.list')return [item()];
if(body.action==='identity')return {account:{userId:window.actor,username:window.actor},roster:{groups:[]}};
throw new Error('unexpected '+body.action);`,publicationPrelude+`base.owner={kind:'group',groupId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'};window.actor='user-a';`)
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main id="root"></main>');await page.addScriptTag({content:built.outputFiles![0].text})
    await page.getByRole('button',{name:'下架',exact:true}).click();await page.getByRole('heading',{name:'下架资源'}).waitFor()
    await page.evaluate(()=>{const w=window as any;w.actor='user-b';w.setResourceIdentity({revision:2,status:'ready',value:{identity:{contractVersion:1,subject:'user-b',serviceBindingId:'sha256:'+'a'.repeat(64)},identityRevision:'b'}})})
    await page.getByRole('heading',{name:'下架资源'}).waitFor({state:'detached'})
    assert.equal(await page.evaluate(()=>(window as any).calls.some((x:any)=>x.action==='resource.withdraw')),false)
  }finally{await browser.close()}
})


caseTest('pending publication actions survive list redraw and account changes for the same target', {category:'unit',reason:'A deferred accepted write stays pending across a filter redraw and a same-service account transition; the new button cannot bypass the page action registry.'},async()=>{
 const built=await compilePublishedUi(`
if(body.action==='publication.list')return [item()];
if(body.action==='identity')return {account:{userId:window.actor,username:window.actor},roster:{groups:[]}};
if(body.action==='resource.withdraw')return new Promise(resolve=>window.releaseMutation=()=>{window.state.status='withdrawn';resolve(item())});
throw new Error('unexpected '+body.action);`,publicationPrelude+`base.owner={kind:'group',groupId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'};window.actor='user-a';`)
 const browser=await launchTestBrowser()
 try{
  const page=await browser.newPage();await page.setContent('<main id="root"></main>');await page.addScriptTag({content:built.outputFiles![0].text})
  await page.getByRole('button',{name:'下架',exact:true}).click();await page.getByRole('dialog').getByRole('button',{name:'确认',exact:true}).click()
  await page.waitForFunction(()=>typeof (window as any).releaseMutation==='function')
  await page.getByRole('searchbox',{name:'搜索资源'}).fill('pub')
  assert.equal(await page.getByRole('button',{name:'下架',exact:true}).isDisabled(),true)
  await page.evaluate(()=>{const w=window as any;w.actor='user-b';w.setResourceIdentity({revision:2,status:'ready',value:{identity:{contractVersion:1,subject:'user-b',serviceBindingId:'sha256:'+'a'.repeat(64)},identityRevision:'b'}})})
  await page.getByRole('button',{name:'下架',exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'下架',exact:true}).isDisabled(),true)
  await page.evaluate(() => (window as any).releaseMutation())
  await page.waitForFunction(() => (window as any).calls.find((call: any) => call.action === 'resource.withdraw')?.settled)
  assert.equal(await page.evaluate(()=>(window as any).calls.filter((x:any)=>x.action==='resource.withdraw').length),1)
  assert.equal(await page.getByRole('dialog').count(),0,'old-subject completion does not open a dialog on the new page')
 }finally{await browser.close()}
})


caseTest('a lost mutation response is unconfirmed and never automatically submitted again', {category:'unit',reason:'An accepted withdrawal loses its transport reply; the production UI must distinguish unknown completion from a proven rejection and must not replay it.'},async()=>{
 const built=await compilePublishedUi(`
if(body.action==='publication.list')return [item()];
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='resource.withdraw'){window.state.status='withdrawn';throw new TypeError('socket closed after send')}
throw new Error('unexpected '+body.action);`,publicationPrelude)
 const browser=await launchTestBrowser()
 try{
  const page=await browser.newPage();await page.setContent('<main id="root"></main>');await page.addScriptTag({content:built.outputFiles![0].text})
  await page.getByRole('button',{name:'下架',exact:true}).click();await page.getByRole('dialog').getByRole('button',{name:'确认',exact:true}).click()
  await page.getByRole('heading',{name:'结果尚未确认',exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>(window as any).state.status),'withdrawn')
  assert.equal(await page.evaluate(()=>(window as any).calls.filter((x:any)=>x.action==='resource.withdraw').length),1)
  assert.equal(await page.getByRole('heading',{name:'操作失败',exact:true}).count(),0)
 }finally{await browser.close()}
})

caseTest('publication confirmation uses the displayed backend effect and revision, then refreshes a rejection once', { category: 'unit', reason: 'The backend deliberately declares a last-live consequence that differs from raw release counts; a changed target at confirmation rejects the captured digest, refreshes once, and never replays the write.' }, async () => {
  const built = await compilePublishedUi(`
if(body.action==='publication.list')return [item()];
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:0},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='version.withdraw'){if(body.expectedManagementRevision!==window.currentRevision)throw new Error('发布信息已变化，请重新核对');throw new Error('test expected stale revision')}
throw new Error('unexpected '+body.action);`, publicationPrelude+`
window.currentRevision='v1:'+'a'.repeat(64);
const project=window.__resourcePublicationFixture;
window.__resourcePublicationFixture=async(...args)=>{const page=await project(...args);if(['publication.page','publication.detail'].includes(args[0].action)){page.cards[0].managementRevision=window.currentRevision;page.cards[0].versions['1.2.0'].withdraw.effect.resourceWillWithdraw=true}return page};`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '版本历史' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '下架', exact: true }).first().click()
    await page.getByText('1.2.0 是最后一个在架版本，下架后整个资源将转为下架状态', { exact: false }).waitFor()
    assert.equal(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'publication.page').length), 1, 'opening actions does not perform a button-specific preflight')
    await page.evaluate(() => { (window as any).currentRevision = 'v1:'+'b'.repeat(64) })
    await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
    await page.getByRole('heading', { name: '操作失败', exact: true }).waitFor()
    const calls = await page.evaluate(() => (window as any).calls)
    assert.equal(calls.filter((c: any) => c.action === 'version.withdraw').length, 1)
    assert.equal(calls.find((c: any) => c.action === 'version.withdraw').body.expectedManagementRevision, 'v1:'+'a'.repeat(64))
    assert.equal(calls.filter((c: any) => c.action === 'publication.page').length, 2, 'a rejection refreshes the visible page once')
    assert.equal(calls.filter((c: any) => c.action === 'publication.detail').length, 1, 'the history overlay reads its selected publication independently of the visible page')
    assert.equal(await page.evaluate(() => (window as any).state.versions.filter((v: any) => !v.withdrawn).length), 2)
  } finally { await browser.close() }
})

caseTest('inconsistent publication cards render disabled beside healthy cards and legacy page shapes fail explicitly', { category: 'unit', reason: 'The production read checker accepts structurally valid damaged metadata per card, while refusing a missing versioned management contract rather than silently using the old array.' }, async () => {
  const built = await compilePublishedUi(`
if(body.action==='publication.list')return [item(),{...item(),id:'damaged',name:'damaged-publication',status:'withdrawn',versions:window.state.versions.map(v=>({...v,withdrawn:true}))}];
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
throw new Error('unexpected '+body.action);`, publicationPrelude)
  const invalid = await compilePublishedUi(`if(body.action==='publication.list')return [item()];throw new Error('unexpected '+body.action);`, publicationPrelude+`window.__resourcePublicationFixture=async(body,reply)=>reply;`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    const damaged = page.locator('article', { hasText: 'damaged-publication' })
    await damaged.getByRole('heading', { name: 'damaged-publication', exact: true }).waitFor()
    assert.equal(await damaged.getByRole('button', { name: '重新上架', exact: true }).isDisabled(), true)
    await assertLocatorInnerText(damaged, /缺少自动下架状态/)
    assert.equal(await page.locator('article', { hasText: 'pub-skill' }).getByRole('button', { name: '下架', exact: true }).isEnabled(), true)
    const oldPage = await browser.newPage(); await oldPage.setContent('<main id="root"></main>'); await oldPage.addScriptTag({ content: invalid.outputFiles![0].text })
    await oldPage.getByText('发布管理视图合同不支持，请升级服务端后重新读取', { exact: true }).waitFor()
    assert.equal(await oldPage.locator('article').count(), 0)
  } finally { await browser.close() }
})
